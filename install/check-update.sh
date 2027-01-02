#!/usr/bin/env bash
# Führt Updates aus, die ein Admin in der Oberfläche bestellt oder auf automatisch gestellt hat. Läuft jede Minute per Cron
# auf dem Rechner mit dem Installer, als `shipli check-update` (install/proxmox.sh, update_cron). Der Zugang zu den VMs bleibt
# so hier, und Shipli bekommt im Cluster keine neuen Rechte.
# Der Datenbank wird nicht vertraut: daraus kommt nur, dass ein Update gewünscht ist. Welches, sagt GitHub, und nur ein
# neueres, offizielles Release zählt. Wer Shipli übernimmt, kann also höchstens ein Update auslösen.
set -euo pipefail
cd "$(dirname "$0")/.."
. infra/env.sh
. infra/cluster.sh
repo=${SHIPLI_REPO:-lueli11/shipli}
log=$state/update.log
# Meldung, dass es diesen Rechner gibt (src/update.ts, ready)
seen="INSERT INTO settings (key, value) VALUES ('updater', to_jsonb(now())) ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value"

# Text für SQL: base64, damit nichts aus dem Log als SQL gilt. Ohne halbe Zeichen und Steuerzeichen, die Postgres ablehnt
text() { printf "convert_from(decode('%s', 'base64'), 'UTF8')" "$(iconv -c -f UTF-8 -t UTF-8 | tr -d '\000\033' | base64 | tr -d '\n')"; }
# Stand in die Datenbank, zugleich die Meldung, denn während eines langen Updates kommt sonst keine. Beim Ausrollen antwortet
# die Datenbank manchmal kurz nicht, dann zählt das nächste Mal
report() {
  sqlq "WITH seen AS ($seen) UPDATE updates SET status = '$1', alive_at = now(), finished_at = CASE WHEN '$1' <> 'running' THEN now() END, log = $(tail -n 80 "$log" | tail -c 8000 | text) WHERE id = $id" >/dev/null 2>&1
}
finish() {
  for _ in $(seq 1 24); do report "$1" && exit 0; sleep 5; done
  exit 1
}
# Neuestes Release, setzt tag und number. Testversionen zählt GitHub dort nicht mit
latest() {
  tag=$(curl -fsS -m 20 "https://api.github.com/repos/$repo/releases/latest" | sed -n 's/.*"tag_name": *"\([^"]*\)".*/\1/p' | head -1) || return 1
  [[ $tag =~ ^v([0-9]{1,5})\.([0-9]{1,5})\.([0-9]{1,5})$ ]] || return 1
  series=${BASH_REMATCH[1]}.${BASH_REMATCH[2]} number=$(printf '%05d%05d%05d' "$((10#${BASH_REMATCH[1]}))" "$((10#${BASH_REMATCH[2]}))" "$((10#${BASH_REMATCH[3]}))")
}
# Ist tag neuer als die laufende Version? Eine Testversion ist älter als ihr Release, main vergleicht niemand
newer() {
  [[ $SHIPLI_VERSION =~ ^v([0-9]{1,5})\.([0-9]{1,5})\.([0-9]{1,5})(-.+)?$ ]] || return 1
  local now
  now=$(printf '%05d%05d%05d' "$((10#${BASH_REMATCH[1]}))" "$((10#${BASH_REMATCH[2]}))" "$((10#${BASH_REMATCH[3]}))")
  same_series=$([ "$series" = "${BASH_REMATCH[1]}.${BASH_REMATCH[2]}" ] && echo 1 || true)
  [[ $number > $now ]] || { [ "$number" = "$now" ] && [ -n "${BASH_REMATCH[4]}" ]; }
}
has_image() { (pin "ghcr.io/$repo:$tag") >/dev/null 2>&1; }

# Melden, dass es diesen Rechner gibt, und den Auftrag holen. Die Sperre hält install/proxmox.sh: läuft laut Datenbank noch
# ein Update, ist es also abgebrochen. Ein alter Auftrag verfällt, er soll nicht Tage später überraschen
row=$(sqlq "WITH seen AS ($seen),
  old AS (UPDATE updates SET status = 'failed', finished_at = now(), log = log || CASE status WHEN 'running' THEN E'\nInterrupted, for example by a restart of this machine. Run shipli update to finish it.'
    ELSE 'Nobody picked this up within 15 minutes, nothing was changed.' END WHERE status = 'running' OR status = 'waiting' AND created_at < now() - interval '15 minutes'),
  next AS (UPDATE updates SET status = 'running', alive_at = now() WHERE status = 'waiting' AND created_at >= now() - interval '15 minutes' RETURNING id)
  SELECT coalesce((SELECT id FROM next), 0) || ' ' || coalesce((SELECT value FROM settings WHERE key = 'auto-update'), 'false')")
[[ $row =~ ^([0-9]+)\ (true|false)$ ]] || { echo "unexpected answer from the database: $row" >&2; exit 1; }
id=${BASH_REMATCH[1]} auto=${BASH_REMATCH[2]}

if [ "$id" = 0 ]; then
  # von selbst: einmal pro Stunde nachsehen, nur kleine Releases (0.5.1 -> 0.5.2), und jedes nur einmal versuchen
  [ "$auto" = true ] && [ -z "$(find "$state/update-checked" -mmin -60 2>/dev/null)" ] || exit 0
  touch "$state/update-checked"
  latest && newer && [ -n "$same_series" ] && has_image || exit 0
  id=$(sqlq "WITH new AS (INSERT INTO updates (status, automatic) SELECT 'running', true WHERE NOT EXISTS (SELECT 1 FROM updates WHERE version = '$tag') ON CONFLICT DO NOTHING RETURNING id) SELECT id FROM new")
  [[ $id =~ ^[0-9]+$ ]] || exit 0
fi

(umask 077; : > "$log")
latest || { echo "GitHub did not say which release is the newest, nothing was changed. Try again later." > "$log"; finish failed; }
newer || { echo "$SHIPLI_VERSION is installed, $tag is not newer. Nothing was changed." > "$log"; finish failed; }
# das Image kommt erst einige Minuten nach dem Release
has_image || { echo "The image of $tag is not there yet, nothing was changed. Try again in a few minutes." > "$log"; finish failed; }
sqlq "UPDATE updates SET version = '$tag' WHERE id = $id" >/dev/null

SHIPLI_YES=1 bash install/proxmox.sh update "$tag" > "$log" 2>&1 < /dev/null &
pid=$!
while kill -0 $pid 2>/dev/null; do report running || true; sleep 5; done
if wait $pid; then finish done; else finish failed; fi
