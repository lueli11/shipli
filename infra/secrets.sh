#!/usr/bin/env bash
# Legt die Secrets an, die deploy/shipli.yaml braucht. Wiederholbar: shipli-db, shipli-admin und shipli-daten nur, wenn sie
# fehlen (Postgres behält sein erstes Passwort), zot-konten und zot-read immer aus dem Konfig-Ordner (infra/env.sh).
# Werte nur per stdin an kubectl, nie in argv.
set -euo pipefail
. "$(dirname "$0")/env.sh"
# sec <name> <namespace> key=wert...
sec() {
  printf 'apiVersion: v1\nkind: Secret\nmetadata: { name: %s, namespace: %s }\ndata:\n' "$1" "$2"; shift 2
  for kv in "$@"; do printf '  %s: %s\n' "${kv%%=*}" "$(printf %s "${kv#*=}" | base64 -w0)"; done
}
# nur „NotFound“ heisst, dass es fehlt: nach einem kurzen Ausfall der API entstünde sonst ein neues Datenbank-Passwort
missing() {
  local err
  err=$(k -n "$2" get secret "$1" 2>&1 >/dev/null) && return 1
  grep -q NotFound <<<"$err" || { echo "Secret $2/$1 cannot be read: $err" >&2; exit 1; }
}

for ns in shipli-system shipli-builds; do k get ns "$ns" >/dev/null 2>&1 || k create ns "$ns" >/dev/null; done
{
  if missing shipli-db shipli-system; then db_pw=$(openssl rand -hex 24); sec shipli-db shipli-system "password=$db_pw"; echo ---
  else db_pw=$(k -n shipli-system get secret shipli-db -o jsonpath='{.data.password}' | base64 -d); fi
  # CloudNativePG will Benutzer und Passwort als basic-auth; dasselbe Passwort, damit der Umzug nichts ändert
  printf 'type: kubernetes.io/basic-auth\n'; sec shipli-db-app shipli-system "username=shipli" "password=$db_pw"; echo ---
  if [ -n "${SHIPLI_ADMIN_EMAIL:-}" ] && missing shipli-admin shipli-system; then
    sec shipli-admin shipli-system "email=$SHIPLI_ADMIN_EMAIL" "password=$(secret admin-password)"; echo ---
  fi
  sec zot-konten shipli-system "release=$(secret zot-release)" "puller=$(secret zot-puller)"; echo ---
  # Shipli liest damit die Imagegrösse für „Nutzung“
  sec zot-read shipli-system "auth=puller:$(secret zot-puller)"
} | k apply -f - >/dev/null
# Schlüssel für die Werte in der Datenbank (src/crypt.ts): nur anlegen, nie ersetzen. Mit einem neuen wäre alles unlesbar,
# was der alte verschlüsselt hat. Fehlt er im Konfig-Ordner, kommt er aus dem Cluster dorthin zurück
if missing shipli-daten shipli-system; then sec shipli-daten shipli-system "key=$(secret data-key)" | k create -f - >/dev/null
elif [ ! -s "$state/data-key" ]; then (umask 077; k -n shipli-system get secret shipli-daten -o jsonpath='{.data.key}' | base64 -d > "$state/data-key"); fi
echo "Secrets in shipli-system are up to date"
