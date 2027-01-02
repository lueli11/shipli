#!/usr/bin/env bash
# Startet ein fertiges Image so, wie es ein `shipli update` täte: erst das alte Release mit ein paar Daten, dann das neue
# auf derselben Datenbank. Aufruf: scripts/image-test.sh <image> [altes image]
set -euo pipefail
image=$1 old=${2:-ghcr.io/lueli11/shipli:latest}
id=shipli-image-test-$$
db=postgres:18-alpine@sha256:8b91ad9fee480dd9c050dd82285299bd6922db2a7cf19afb00fdb936ec561ce5
trap 'docker rm -fv $id-app $id-db >/dev/null 2>&1; docker network rm $id >/dev/null 2>&1' EXIT
sql() { docker exec $id-db psql -h 127.0.0.1 -U shipli -v ON_ERROR_STOP=1 -tAqc "$1"; }
env=(--network "$id" -e "DATABASE_URL=postgres://shipli:shipli@$id-db:5432/shipli" -e SHIPLI_METRICS=off)

docker network create "$id" >/dev/null
docker run -d --name "$id-db" --network "$id" -e POSTGRES_USER=shipli -e POSTGRES_PASSWORD=shipli -e POSTGRES_DB=shipli \
  --tmpfs /var/lib/postgresql "$db" -c fsync=off >/dev/null
# über TCP fragen: beim Einrichten läuft Postgres kurz nur auf dem Socket und startet dann neu
for _ in $(seq 30); do sql 'SELECT 1' >/dev/null 2>&1 && break; sleep 1; done

# /login liest aus der Datenbank, 200 heisst also: Schema eingespielt, Server läuft, Verbindung steht
start() {
  docker rm -f "$id-app" >/dev/null 2>&1 || true
  docker run -d --name "$id-app" "${env[@]}" "$1" >/dev/null
  for _ in $(seq 30); do
    docker exec "$id-app" wget -q -O /dev/null http://127.0.0.1:3000/login 2>/dev/null && { echo "ok    $1 startet"; return; }
    sleep 1
  done
  echo "FEHLER $1: /login antwortet nach 30 s nicht mit 200" >&2
  docker logs --tail 40 "$id-app" >&2
  exit 1
}

start "$old"
sql "INSERT INTO users (email, name, password_hash) VALUES ('a@example.com', 'anna', 'x');
     INSERT INTO projects (user_id, name, repo) SELECT id, 'app', 'https://github.com/a/b' FROM users;
     INSERT INTO deployments (project_id, status) SELECT id, 'done' FROM projects"
start "$image"
rows=$(sql "SELECT count(*) FROM deployments d JOIN projects p ON p.id = d.project_id JOIN users u ON u.id = p.user_id WHERE u.name = 'anna'")
[ "$rows" = 1 ] || { echo "FEHLER: Daten vom alten Release sind nach dem Update weg" >&2; exit 1; }
echo "ok    Daten vom alten Release sind noch da"

# laufen als eigene Pods aus demselben Image. Das Dockerfile kopiert jede Datei einzeln, eine vergessene fiele sonst erst
# im Cluster auf. Ohne Cluster brechen sie ab, aber erst nach dem Laden
for s in zot-sync backup-check seal remove-second-factor; do
  log=$(timeout 20 docker run --rm "${env[@]}" "$image" node "scripts/$s.ts" 2>&1) || true
  if grep -qE 'ERR_MODULE_NOT_FOUND|MODULE_NOT_FOUND|SyntaxError' <<<"$log"; then echo "FEHLER scripts/$s.ts lädt nicht:" >&2; echo "$log" >&2; exit 1; fi
  echo "ok    scripts/$s.ts lädt"
done
