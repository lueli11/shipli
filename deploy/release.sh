#!/usr/bin/env bash
# Für Entwickler: baut Shipli aus dem Arbeitsbaum, schiebt das Image nach zot im eigenen Cluster und rollt es aus.
# Installationen ohne eigenen Build nehmen install/update.sh (Image von ghcr.io).
# Aufruf (mit kubectl auf den Cluster): deploy/release.sh
set -euo pipefail
cd "$(dirname "$0")/.."
export KUBECONFIG=${KUBECONFIG:-$HOME/.kube/shipli.yaml}
. infra/env.sh
ZOT=$first:30500
# Konto "release" (scripts/zot-sync.ts), darf als einziges nach shipli/**
ZOT_AUTH="release:$(secret zot-release)"
tag=$(git rev-parse --short HEAD)$(git diff --quiet HEAD || echo -dirty)

docker build -q -t "shipli-app:$tag" . >/dev/null
# skopeo statt docker push: zot spricht nur HTTP, und der Docker-Daemon soll dafür nicht umkonfiguriert werden
tmp=$(mktemp -d)
trap 'rm -rf "$tmp"' EXIT
docker save -o "$tmp/image.tar" "shipli-app:$tag"
# zot doppelt (infra/manifests/zot.yaml): an jede Instanz einzeln über einen Port-Forward, der NodePort träfe nur eine
targets=("$ZOT")
if k -n zot get deploy zot-0 zot-1 >/dev/null 2>&1; then
  targets=()
  for i in 0 1; do
    k -n zot port-forward "deploy/zot-$i" "1550$i:5000" >/dev/null 2>&1 &
    trap 'rm -rf "$tmp"; kill $(jobs -p) 2>/dev/null || true' EXIT
    sleep 2
    if [ "$(curl -s -o /dev/null -w '%{http_code}' -m 5 "http://127.0.0.1:1550$i/v2/")" = 401 ]; then targets+=("127.0.0.1:1550$i")
    else echo "zot-$i nicht erreichbar, holt das Image beim Abgleich nach" >&2; fi
  done
  [ ${#targets[@]} -gt 0 ] || { echo "Keine zot-Instanz erreichbar" >&2; exit 1; }
fi
for t in "${targets[@]}"; do
  # als Datei statt in den Argumenten: die sieht jeder Prozess auf dem Rechner
  (umask 077; printf '{"auths":{"%s":{"auth":"%s"}}}' "$t" "$(printf %s "$ZOT_AUTH" | base64 | tr -d '\n')" > "$tmp/auth.json")
  docker run --rm --network host -v "$tmp:/work:ro" quay.io/skopeo/stable:v1.20.0@sha256:47853bb9fb24202af9110531ebd6e43c5f97701254ca290596640290d17942f4 \
    copy --dest-tls-verify=false --dest-authfile /work/auth.json docker-archive:/work/image.tar "docker://$t/shipli/app:$tag" >/dev/null
done
digest=$(printf 'user = "%s"\n' "$ZOT_AUTH" | curl -K - -fsSI -H 'Accept: application/vnd.oci.image.manifest.v1+json' -H 'Accept: application/vnd.docker.distribution.manifest.v2+json' \
  "http://${targets[0]}/v2/shipli/app/manifests/$tag" | awk -F': ' 'tolower($1)=="docker-content-digest"{print $2}' | tr -d '\r')

infra/rollout.sh "localhost:30500/shipli/app@$digest"
