#!/usr/bin/env bash
# Rollt Shipli mit einem Image aus: Secrets, deploy/shipli.yaml, warten, bis Oberfläche und zot antworten.
# Aufruf: infra/rollout.sh <image>   (von deploy/release.sh, install/proxmox.sh install und update)
set -euo pipefail
cd "$(dirname "$0")/.."
. infra/env.sh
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
image=$(pin "$1")
manifest=$(SHIPLI_IMAGE=$image infra/render.sh deploy/shipli.yaml)
infra/secrets.sh

# SQL auf dem Primary; postgres-0 ist das alte Postgres vor dem Umzug auf CloudNativePG
sqlq() {
  local pod
  pod=$(k -n shipli-system get pod -l cnpg.io/cluster=shipli-db,cnpg.io/instanceRole=primary -o name 2>/dev/null | head -1)
  if [ -n "$pod" ]; then k -n shipli-system exec "$pod" -c postgres -- psql -d shipli -tAc "$1"
  else k -n shipli-system exec postgres-0 -- psql -U shipli -d shipli -tAc "$1"; fi
}
# Ein Neustart von Shipli bricht laufende Deploys ab (sie laufen im Prozess von Next.js), also erst warten
running() {
  sqlq "SELECT count(*) FROM deployments WHERE status = 'building' AND alive_at > now() - interval '2 minutes'" 2>/dev/null || echo 0
}
for i in $(seq 1 120); do
  n=$(running)
  [ "$n" = 0 ] && break
  [ "$i" = 1 ] && echo "Waiting for $n running deploy(s), at most 20 min …"
  [ "$i" = 120 ] && { echo "Aborted: $n deploy(s) still running after 20 min, nothing rolled out" >&2; exit 1; }
  sleep 10
done

# Datenbank: CloudNativePG-Cluster beim ersten Mal anlegen. Läuft noch das alte Postgres (bis Dezember 2026), Shipli
# anhalten (sonst fehlen Schreibzugriffe nach dem Import) und die Daten beim Anlegen importieren
migrate=0
if ! k -n shipli-system get clusters.postgresql.cnpg.io shipli-db >/dev/null 2>&1; then
  # der Operator kommt aus infra/manifests/cnpg.yaml; vor ihm gibt es weder die CRD noch den Webhook
  for i in $(seq 1 60); do k get crd clusters.postgresql.cnpg.io >/dev/null 2>&1 && break; [ "$i" = 60 ] && { echo "CloudNativePG is missing (infra/manifests/cnpg.yaml)" >&2; exit 1; }; sleep 5; done
  k -n cnpg-system rollout status deploy/cloudnative-pg --timeout=300s
  db=$(infra/render.sh deploy/db.yaml)
  if k -n shipli-system get statefulset postgres >/dev/null 2>&1; then
    migrate=1
    echo "Moving the database to CloudNativePG, the interface is offline for a few minutes (apps keep running)"
    k -n shipli-system scale deploy/shipli deploy/zot-sync --replicas=0
    k -n shipli-system wait pod -l 'app in (shipli, zot-sync)' --for=delete --timeout=120s 2>/dev/null || true
    db+="
      import:
        type: microservice
        databases: [shipli]
        source: { externalCluster: alt }
  externalClusters:
    - name: alt
      connectionParameters: { host: postgres, user: shipli, dbname: shipli, sslmode: disable }
      password: { name: shipli-db, key: password }"
  fi
  k apply -f - <<<"$db"
  k -n shipli-system wait clusters.postgresql.cnpg.io/shipli-db --for=condition=Ready --timeout=900s
fi
# db.yaml gilt nur beim Anlegen: von einer auf drei VMs kommt hier die zweite Instanz dazu
k -n shipli-system patch clusters.postgresql.cnpg.io shipli-db --type merge -p "{\"spec\":{\"instances\":$SHIPLI_COPIES}}" >/dev/null
k apply -f - <<<"$manifest" | grep -v unchanged || true
# beim ersten Mal kommen Longhorn-Volume und Image dazu, das dauert länger
k -n shipli-system rollout status deploy/shipli --timeout="${SHIPLI_ROLLOUT_TIMEOUT:-300s}"
k -n shipli-system rollout status deploy/zot-sync --timeout=120s
# zot startet erst, wenn zot-sync sein Secret zot-zugang angelegt hat (zwei Instanzen, vor Dezember 2026 ein StatefulSet)
for z in $(k -n zot get deploy,statefulset -o name); do k -n zot rollout status "$z" --timeout="${SHIPLI_ROLLOUT_TIMEOUT:-300s}"; done
if [ $migrate = 1 ]; then
  users=$(sqlq "SELECT count(*) FROM users")
  [ "${users:-0}" -gt 0 ] || { echo "No users in shipli-db after the move, the old Postgres stays" >&2; exit 1; }
  # Daten bleiben im Volume data-postgres-0, bis jemand es löscht
  k -n shipli-system delete statefulset/postgres service/postgres
  echo "Database moved ($users users). Old volume: kubectl -n shipli-system delete pvc data-postgres-0 once everything works"
fi
# -k: das Zertifikat gibt es erst, wenn DNS und Portweiterleitung stehen. Traefik lädt den neuen Pod erst nach ein
# paar Sekunden (davor 503), darum bis 60 s warten
for _ in $(seq 1 12); do
  ui=$(curl -sk -o /dev/null -w '%{http_code}' -m 10 --resolve "$SHIPLI_HOST:443:$SHIPLI_INGRESS_IP" "https://$SHIPLI_HOST/login" || true)
  [ "$ui" = 200 ] && break; sleep 5
done
zot=$(curl -s -o /dev/null -w '%{http_code}' -m 5 "http://$first:30500/v2/" || true)
[ "$ui" = 200 ] && [ "$zot" = 401 ] || { echo "After the rollout: interface $ui (expected 200), zot without login $zot (expected 401)" >&2; exit 1; }
# Variablen und GitHub-Schlüssel verschlüsseln, die noch im Klartext in der Datenbank stehen (vor Dezember 2026): erst
# wenn der alte Pod ganz weg ist (zwei Replikas), er könnte sie nicht mehr lesen. Ältere Images kennen das Skript nicht
pods() { k -n shipli-system get pod -l app=shipli --sort-by=.metadata.creationTimestamp -o name; }
for _ in $(seq 1 12); do [ "$(pods | wc -l)" -le 2 ] && break; sleep 5; done
k -n shipli-system exec "$(pods | tail -1)" -- sh -c '[ ! -f scripts/seal.ts ] || node scripts/seal.ts'
echo "Shipli is running with $image"
