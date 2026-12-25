# shellcheck shell=bash
# Wird von den Skripten in infra/ und install/ eingebunden: lädt die Konfiguration und leitet Werte daraus ab.
# Konfiguration: $SHIPLI_ENV, sonst ~/.config/shipli/shipli.env (Vorlage install/shipli.env.example).
# Im selben Ordner liegen die Geheimnisse (k3s-token, zot-release, zot-puller), nur dort und nie im Repo.
SHIPLI_ENV=${SHIPLI_ENV:-$HOME/.config/shipli/shipli.env}
[ -f "$SHIPLI_ENV" ] || { echo "Configuration $SHIPLI_ENV is missing (template: install/shipli.env.example)" >&2; exit 1; }
set -a
# shellcheck disable=SC1090
. "$SHIPLI_ENV"
set +a
state=$(dirname "$SHIPLI_ENV")
read -ra nodes <<<"$SHIPLI_NODES"
first=${nodes[0]}
export SHIPLI_DOMAIN_SCHEME=${SHIPLI_DOMAIN_SCHEME:-http} SHIPLI_HIDE_APP_URL=${SHIPLI_HIDE_APP_URL:-}
export SHIPLI_CONCURRENT_BUILDS=${SHIPLI_CONCURRENT_BUILDS:-} SHIPLI_ALERT_URL=${SHIPLI_ALERT_URL:-}
# Longhorn: eine Kopie pro Node, höchstens 3
export SHIPLI_REPLICAS=$(( ${#nodes[@]} < 3 ? ${#nodes[@]} : 3 ))
# CNPG-Operator, Shipli-Datenbank und zot laufen doppelt, aber nie zweimal auf demselben Node: mit einer VM nur einmal
export SHIPLI_COPIES=$(( ${#nodes[@]} < 2 ? 1 : 2 ))
SHIPLI_ZOT_INSTANCES="zot-0.zot.svc.cluster.local:5000"
[ "$SHIPLI_COPIES" = 1 ] || SHIPLI_ZOT_INSTANCES+=" zot-1.zot.svc.cluster.local:5000"
export SHIPLI_ZOT_INSTANCES
# Backup (infra/backup.yaml): nur mit Ziel; die Schlüssel liegen in backup-s3 im Konfig-Ordner, nicht in der Konfiguration
export SHIPLI_BACKUP_TARGET=${SHIPLI_BACKUP_TARGET:-} SHIPLI_BACKUP_ENDPOINT=${SHIPLI_BACKUP_ENDPOINT:-}
export SHIPLI_BACKUP_SECRET=${SHIPLI_BACKUP_TARGET:+shipli-backup}
if [ -n "$SHIPLI_BACKUP_TARGET" ]; then
  [ -s "$state/backup-s3" ] || { echo "$state/backup-s3 is missing (lines AWS_ACCESS_KEY_ID=… and AWS_SECRET_ACCESS_KEY=…)" >&2; exit 1; }
  SHIPLI_BACKUP_KEY_ID=$(sed -n 's/^AWS_ACCESS_KEY_ID=//p' "$state/backup-s3")
  SHIPLI_BACKUP_KEY=$(sed -n 's/^AWS_SECRET_ACCESS_KEY=//p' "$state/backup-s3")
  export SHIPLI_BACKUP_KEY_ID SHIPLI_BACKUP_KEY
fi
render() { "$(dirname "${BASH_SOURCE[0]}")/render.sh" "$1"; }
# Geheimnis aus dem Konfig-Ordner, beim ersten Mal zufällig erzeugt
secret() { [ -s "$state/$1" ] || (umask 077; openssl rand -hex 24 > "$state/$1"); cat "$state/$1"; }
# kubectl: lokal, wenn KUBECONFIG gesetzt ist (Entwickler), sonst per SSH auf der ersten Node (Proxmox-Host)
k() {
  if [ -n "${KUBECONFIG:-}" ]; then kubectl "$@"
  else ssh -o BatchMode=yes -o StrictHostKeyChecking=accept-new "ubuntu@$first" "sudo k3s kubectl $(printf '%q ' "$@")"; fi
}
# Tag -> Digest für Images von ghcr.io: k3s holt ein vorhandenes Tag (main, latest) sonst nie neu
pin() {
  case $1 in *@*) echo "$1"; return ;; ghcr.io/*:*) ;; *) echo "$1"; return ;; esac
  local repo=${1%:*} path tag=${1##*:} tok digest
  path=${repo#ghcr.io/}
  tok=$(curl -fsS "https://ghcr.io/token?scope=repository:$path:pull" | sed -n 's/.*"token":"\([^"]*\)".*/\1/p')
  digest=$(curl -fsSI -H "Authorization: Bearer $tok" -H 'Accept: application/vnd.oci.image.index.v1+json' \
    -H 'Accept: application/vnd.oci.image.manifest.v1+json' "https://ghcr.io/v2/$path/manifests/$tag" \
    | awk -F': ' 'tolower($1)=="docker-content-digest"{print $2}' | tr -d '\r')
  [ -n "$digest" ] || { echo "Image $1 not found" >&2; exit 1; }
  echo "$repo@$digest"
}
