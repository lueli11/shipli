#!/usr/bin/env bash
# k3s spielt /var/lib/rancher/k3s/server/manifests auf der ersten Node bei jedem Neustart ein; ein kubectl apply an
# diesen Dateien vorbei geht dabei verloren. Die Dateien in infra/manifests sind Vorlagen (infra/render.sh).
# Ohne Argument nur vergleichen (Exit 1 bei Abweichung), mit --apply dorthin kopieren, k3s übernimmt sie dann sofort.
# Aufruf: infra/manifests-sync.sh [--apply] [node-ip]
set -euo pipefail
cd "$(dirname "$0")"
. ./env.sh
apply=0; [ "${1:-}" = --apply ] && { apply=1; shift; }
host=ubuntu@${1:-$first}
dir=/var/lib/rancher/k3s/server/manifests
tmp=$(mktemp -d)
trap 'rm -rf "$tmp"' EXIT
for f in manifests/*.yaml; do render "$f" > "$tmp/${f#manifests/}"; done
# mit einer VM entfallen die mit „# HA“ markierten Objekte (zweite zot-Instanz, ihr Volume fände auch keinen Platz).
# Nicht in eine eigene Datei auslagern: k3s löscht, was aus einer Datei verschwindet, samt Volume
[ "$SHIPLI_COPIES" = 1 ] && perl -0777 -i -pe 's/^---\n# HA\b.*?(?=^---\n|\z)//gms' "$tmp"/*.yaml
[ -n "$SHIPLI_BACKUP_TARGET" ] && render backup.yaml > "$tmp/backup.yaml"

if [ $apply = 1 ]; then
  # zot lief bis Dezember 2026 als Helm-Chart. Erst ganz abbauen lassen: kämen die neuen Objekte gleichzeitig, löschte
  # das Helm-Uninstall den neuen Service zot mit (gleicher Name). Das Volume zot-pvc-zot-0 bleibt und wird zu zot-0
  if k -n kube-system get helmchart zot >/dev/null 2>&1; then
    echo "zot: removing the Helm chart, the registry is gone for about 1 min (running apps do not notice)"
    ssh -o BatchMode=yes "$host" "echo '# zot: Umbau auf zwei Instanzen' | sudo tee $dir/zot.yaml >/dev/null"
    k -n kube-system delete helmchart zot --wait=true --timeout=300s
    for _ in $(seq 1 60); do [ -z "$(k -n zot get statefulset,service -l app.kubernetes.io/instance=zot -o name 2>/dev/null)" ] && break; sleep 5; done
  fi
  tar -C "$tmp" -c . | ssh -o BatchMode=yes "$host" "sudo install -d $dir && sudo tar -C $dir -x --no-same-owner"
  echo "Copied to $host:$dir: $(cd "$tmp" && echo *.yaml)"
  exit 0
fi

# Schlüssel des Backups nie ausgeben; der kurze Hash zeigt trotzdem, ob sie sich unterscheiden
mask() { perl -MDigest::SHA=sha256_hex -pe 's/^(\s*AWS_(?:ACCESS_KEY_ID|SECRET_ACCESS_KEY):\s*)(.+)$/"$1<sha256 " . substr(sha256_hex($2), 0, 8) . ">"/e'; }
same=0
for f in "$tmp"/*.yaml; do
  n=$(basename "$f")
  ssh -o BatchMode=yes "$host" "sudo cat $dir/$n" 2>/dev/null | mask | diff -u --label "$host:$n" --label "repo:$n" - <(mask < "$f") || same=1
done
[ $same = 0 ] && echo "$host matches infra/manifests"
exit $same
