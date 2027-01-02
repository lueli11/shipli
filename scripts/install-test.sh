#!/usr/bin/env bash
# Installiert Shipli wie auf Proxmox: der echte Installer, eine echte VM mit k3s, Longhorn und CloudNativePG. Danach Update,
# Deploy, Datenbank, Backup, Zurückholen und update-nodes. Nur Proxmox selbst fehlt: die VM startet hier QEMU, und ein kleines qm nennt dem
# Installer ihren Namen, worauf er das Anlegen überspringt.
# Aufruf als root: scripts/install-test.sh <neue version> <alte version>   z. B. main v0.4.4
# Nur auf einem Wegwerf-Rechner (GitHub Actions): Ubuntu mit /dev/kvm, 15 GB RAM und 45 GB Platte. Ändert Netz, NFS und /root
set -euo pipefail
new=$1 old=$2
repo=${SHIPLI_REPO:-lueli11/shipli}
work=${SHIPLI_TEST_DIR:-/var/lib/shipli-install-test}
net=10.99.88 vm=$net.11 ingress=$net.20
host=shipli.${ingress//./-}.sslip.io
export HOME=/root PATH=$work/bin:$PATH
[ "$(id -u)" = 0 ] || { echo "nur als root" >&2; exit 1; }
[ -w /dev/kvm ] || { echo "/dev/kvm fehlt" >&2; exit 1; }
[ ! -e /root/.config/shipli ] || { echo "hier ist Shipli schon eingerichtet, nur auf einem Wegwerf-Rechner starten" >&2; exit 1; }

start=$SECONDS
title() { printf '\n##### %s min  %s\n' "$(((SECONDS - start) / 60))" "$*"; }
ok() { echo "ok    $*"; }
fail() { echo "FEHLER: $*" >&2; exit 1; }
k() { ssh -o BatchMode=yes -o ConnectTimeout=10 "ubuntu@$vm" "sudo k3s kubectl $(printf '%q ' "$@")"; }
primary() { k -n "$1" get pod -l "cnpg.io/cluster=$2,cnpg.io/instanceRole=primary" -o name </dev/null | head -1; }
# SQL <Namespace> <Cluster> <Datenbank> <Befehl>
psql_in() { k -n "$1" exec "$(primary "$1" "$2")" -c postgres -- psql -d "$3" -v ON_ERROR_STOP=1 -tAqc "$4" </dev/null; }
# Werkzeug der API <name> <argumente>: gibt den Text der Antwort aus, scheitert bei einem Fehler
mcp() {
  local r
  r=$(curl -sk -m 90 "https://$host/api/mcp" -H @"$work/auth" -H 'Content-Type: application/json' -H 'Accept: application/json, text/event-stream' \
    -d "$(jq -nc --arg n "$1" --argjson a "$2" '{jsonrpc: "2.0", id: 1, method: "tools/call", params: {name: $n, arguments: $a}}')" | sed -n 's/^data: //; /^{/p')
  jq -e '.result and (.result.isError | not)' <<<"$r" >/dev/null || { echo "$1: $r" >&2; return 1; }
  jq -r '.result.content[].text' <<<"$r"
}
code() { curl -sk -o /dev/null -m 10 -w '%{http_code}' "$1" || true; }
answers() { local i c; for i in $(seq 30); do c=$(code "$1"); [ "$c" = 200 ] && { ok "$1 antwortet"; return; }; sleep 2; done; fail "$1 antwortet mit $c"; }
deploy() {
  local id s
  id=$(mcp deploy "{\"project_id\":$1}" | jq .deployment_id)
  for _ in $(seq 40); do s=$(mcp get_deploy_status "{\"deployment_id\":$id}"); [ "$(head -1 <<<"$s" | jq -r .status)" = building ] || break; done
  [ "$(head -1 <<<"$s" | jq -r .status)" = done ] || { echo "$s" >&2; fail "Deploy $id"; }
  url=$(head -1 <<<"$s" | jq -r .url)
}
finish() {
  local rc=$?
  trap - EXIT
  if [ $rc != 0 ]; then
    title "Gescheitert, Zustand des Clusters"
    df -h "$work"; free -m
    tail -n 15 "$work/console.log" || true
    k get pods -A </dev/null || true
    k get events -A --field-selector type=Warning --sort-by=.lastTimestamp </dev/null | tail -n 30 || true
  fi
  [ ! -s "$work/pid" ] || kill "$(cat "$work/pid")" || true
  exit $rc
}
trap finish EXIT

title "VM starten"
mkdir -p "$work/bin" /srv/shipli-nas /etc/exports.d
export DEBIAN_FRONTEND=noninteractive
apt-get update -qq
apt-get install -y -qq qemu-system-x86 qemu-utils cloud-image-utils nfs-kernel-server jq >/dev/null
[ -f ~/.ssh/id_ed25519 ] || { mkdir -p -m 700 ~/.ssh; ssh-keygen -q -t ed25519 -N '' -f ~/.ssh/id_ed25519; }

ip link add shiplitest type bridge
ip addr add $net.1/24 dev shiplitest
ip tuntap add shiplitest0 mode tap
ip link set shiplitest0 master shiplitest
ip link set shiplitest up; ip link set shiplitest0 up
sysctl -qw net.ipv4.ip_forward=1
iptables -t nat -A POSTROUTING -s $net.0/24 ! -d $net.0/24 -j MASQUERADE
# vor den Regeln von Docker, das alles andere verwirft
iptables -I FORWARD -i shiplitest -j ACCEPT; iptables -I FORWARD -o shiplitest -j ACCEPT
echo "/srv/shipli-nas $net.0/24(rw,sync,no_subtree_check,no_root_squash)" > /etc/exports.d/shipli.exports
systemctl restart nfs-kernel-server

img=noble-server-cloudimg-amd64.img base=https://cloud-images.ubuntu.com/noble/current
curl -fsSL -o "$work/base.img" $base/$img
want=$(curl -fsSL $base/SHA256SUMS | awk -v f="*$img" '$2 == f {print $1}')
echo "$want  $work/base.img" | sha256sum -c --quiet
qemu-img create -q -f qcow2 -b base.img -F qcow2 "$work/disk.qcow2" 60G
printf '#cloud-config\nhostname: shipli-1\nssh_authorized_keys: ["%s"]\n' "$(cat ~/.ssh/id_ed25519.pub)" > "$work/user"
printf 'instance-id: shipli-1\nlocal-hostname: shipli-1\n' > "$work/meta"
cat > "$work/net" <<YAML
version: 2
ethernets:
  eth0:
    match: { macaddress: "52:54:00:99:88:11" }
    set-name: eth0
    addresses: [$vm/24]
    routes: [{ to: default, via: $net.1 }]
    nameservers: { addresses: [1.1.1.1] }
YAML
cloud-localds -N "$work/net" "$work/seed.img" "$work/user" "$work/meta"
# wie auf Proxmox: CPU des Rechners, Platte als sda. cache=unsafe schont die Platte, die Daten braucht danach niemand
qemu-system-x86_64 -name shipli-1 -enable-kvm -cpu host -smp "$(nproc)" -m "${SHIPLI_TEST_MEMORY:-11G}" -display none -daemonize -pidfile "$work/pid" \
  -serial "file:$work/console.log" -device virtio-scsi-pci -device virtio-rng-pci \
  -drive "file=$work/disk.qcow2,if=none,id=d0,cache=unsafe,discard=unmap" -device scsi-hd,drive=d0 \
  -drive "file=$work/seed.img,if=virtio,format=raw,readonly=on" \
  -netdev tap,id=n0,ifname=shiplitest0,script=no,downscript=no -device virtio-net-pci,netdev=n0,mac=52:54:00:99:88:11

title "$old installieren"
printf '#!/bin/sh\n# Ersatz für Proxmox, siehe scripts/install-test.sh\n[ "$1" != config ] || echo "name: shipli-1"\n' > "$work/bin/qm"
chmod +x "$work/bin/qm"
(umask 077; mkdir -p ~/.config/shipli; cat > ~/.config/shipli/shipli.env <<ENV
SHIPLI_VERSION=$old
SHIPLI_IMAGE=ghcr.io/$repo:$old
SHIPLI_REPO=$repo
SHIPLI_NAME=shipli
SHIPLI_NODES=$vm
SHIPLI_PVE_HOSTS=$(hostname)
SHIPLI_VMIDS=100
SHIPLI_GATEWAY=$net.1
SHIPLI_DNS=1.1.1.1
SHIPLI_API_VIP=$net.10
SHIPLI_INGRESS_IP=$ingress
SHIPLI_HOST=$host
SHIPLI_ADMIN_EMAIL=admin@example.com
SHIPLI_PUBLIC_IP=$ingress
SHIPLI_DOMAIN=${ingress//./-}.sslip.io
SHIPLI_CONCURRENT_BUILDS=1
SHIPLI_BLOCKED_DOMAINS=example.com
SHIPLI_TRUSTED_IPS=[]
SHIPLI_BACKUP_TARGET=nfs://$net.1:/srv/shipli-nas
ENV
)
export SHIPLI_YES=1
SHIPLI_VERSION=$old bash -c "$(curl -fsSL "https://raw.githubusercontent.com/$repo/$old/install/proxmox.sh")" 2>&1 | grep -v 'Password:'
answers "https://$host/login"

title "App und Datenbank"
token=shipli_$(openssl rand -base64 33 | tr '+/' '-_' | head -c 43)
(umask 077; echo "Authorization: Bearer $token" > "$work/auth")
psql_in shipli-system shipli-db shipli "INSERT INTO api_tokens (user_id, name, token_hash, prefix, expires_at)
  SELECT id, 'test', '$(printf %s "$token" | sha256sum | cut -d' ' -f1)', 'shipli_test', now() + interval '1 day' FROM users WHERE is_admin LIMIT 1"
user=$(psql_in shipli-system shipli-db shipli "SELECT name FROM users WHERE is_admin LIMIT 1")
project=$(mcp create_project '{"name":"web","repo":"https://github.com/heroku/node-js-getting-started"}' | jq .project_id)
# gleich nach der Installation kennt die Registry das Konto des Admins noch nicht (scripts/zot-sync.ts, bis etwa 1 min)
login() {
  local a
  a=$(k -n shipli-builds get secret "zot-push-$user" -o 'jsonpath={.data.\.dockerconfigjson}' </dev/null 2>/dev/null | base64 -d | jq -r '[.auths[].auth][0]') || return
  curl -s -o /dev/null -m 10 -w '%{http_code}' -H @- "http://$vm:30500/v2/" <<<"Authorization: Basic $a"
}
for _ in {1..36}; do c=$(login) || true; [ "$c" = 200 ] && break; sleep 5; done
[ "$c" = 200 ] || fail "die Registry nimmt das Konto von $user nach 3 min nicht an (${c:-kein Secret})"
deploy "$project"
app=$url
answers "$app"
mcp create_database "{\"project_id\":$project,\"size_gb\":0.5,\"env_name\":\"DATABASE_URL\"}" >/dev/null
for i in $(seq 60); do
  s=$(mcp get_database_status "{\"project_id\":$project}")
  [ "$(jq .ready <<<"$s")" = true ] && break
  [ "$i" -lt 60 ] || fail "Datenbank nicht bereit: $s"
  sleep 5
done
db=$(k -n "shipli-u-$user" get clusters.postgresql.cnpg.io -o 'jsonpath={.items[0].metadata.name}' </dev/null)
mark() { psql_in "shipli-u-$user" "$db" app "$1"; }
mark "CREATE TABLE marke (text text); INSERT INTO marke VALUES ('vor dem Backup')"
ok "Datenbank $db ist bereit"

title "Update auf $new"
(while [ ! -e "$work/stop" ]; do echo "$(code "https://$host/login") $(code "$app")"; sleep 1; done > "$work/reachable") &
shipli update "$new" 2>&1 | grep -v 'Password:'
touch "$work/stop"; wait $! || true
echo "Antworten während des Updates (Oberfläche, App):"; sort "$work/reachable" | uniq -c
grep -qx "SHIPLI_VERSION=$new" ~/.config/shipli/shipli.env || fail "die Konfiguration nennt nicht $new"
answers "https://$host/login"
answers "$app"
[ "$(mark 'SELECT text FROM marke')" = 'vor dem Backup' ] || fail "die Daten sind nach dem Update weg"
ok "Daten sind noch da"
deploy "$project"
answers "$app"

title "Update aus der Oberfläche"
# Läuft Cron hier, nimmt vielleicht er den Auftrag, sonst der Aufruf von Hand. Ausgerollt wird dabei nichts: geprüft wird main, das niemand vergleicht,
# oder eine Testversion, und die ist neuer als das letzte Release
crontab -l | grep -q 'install/proxmox.sh check-update' || fail "der Eintrag in der Crontab fehlt"
ours() { psql_in shipli-system shipli-db shipli "$1"; }
ours "INSERT INTO updates DEFAULT VALUES"
shipli check-update || true
for _ in {1..24}; do [ "$(ours "SELECT count(*) FROM updates WHERE finished_at IS NULL")" = 0 ] && break; sleep 5; done
[ "$(ours "SELECT (value #>> '{}')::timestamptz > now() - interval '5 minutes' FROM settings WHERE key = 'updater'")" = t ] || fail "der Rechner hat sich nicht gemeldet"
case $(ours "SELECT status || ' ' || log FROM updates ORDER BY id DESC LIMIT 1") in
  failed*"not newer"*) ok "der Auftrag kam an, und $new ist schon das Neueste" ;;
  *) fail "Auftrag: $(ours "SELECT status, version, log FROM updates ORDER BY id DESC LIMIT 1")" ;;
esac

title "Backup und Zurückholen"
k -n longhorn-system create job --from=cronjob/stuendlich installtest </dev/null
k -n longhorn-system wait job/installtest --for=condition=Complete --timeout=900s </dev/null
# Shipli liest die Liste der Backups einmal pro Minute ein: vorher kennt "latest" dieses noch nicht
since=$(k -n longhorn-system get job installtest -o 'jsonpath={.metadata.creationTimestamp}' </dev/null | cut -c1-16)
newest=
for _ in {1..36}; do
  # ohne Zeit zeigt restore die Liste, das neuste zuerst; ist sie leer, scheitert es
  newest=$(shipli restore "$user/web" database 2>/dev/null | sed -n 1p) || true
  [[ $newest < $since ]] || break
  sleep 5
done
[[ ! $newest < $since ]] || fail "das Backup von $since fehlt in der Liste, das neuste dort: ${newest:-keines}"
ok "Shipli kennt das Backup von $newest"
mark "UPDATE marke SET text = 'nach dem Backup'"
shipli restore "$user/web" database latest
[ "$(mark 'SELECT text FROM marke')" = 'vor dem Backup' ] || fail "nach dem Zurückholen steht dort: $(mark 'SELECT text FROM marke')"
ok "der Stand aus dem Backup ist zurück"
answers "$app"

title "Longhorn räumt alte Kopien weg"
setting() { k -n longhorn-system get settings.longhorn.io "$1" -o 'jsonpath={.value}' </dev/null; }
[ "$(setting orphan-resource-auto-deletion)" = replica-data ] || fail "die Einstellung ist nach dem Update nicht da"
[ "$(setting orphan-resource-auto-deletion-grace-period)" = 1800 ] || fail "die Frist ist $(setting orphan-resource-auto-deletion-grace-period) statt 1800"
# eine Kopie unter fremdem Namen ist für Longhorn ein Rest; die Frist nur hier auf 0
k -n longhorn-system patch settings.longhorn.io orphan-resource-auto-deletion-grace-period --type merge -p '{"value":"0"}' </dev/null
rest=$(ssh -o BatchMode=yes "ubuntu@$vm" 'sudo bash -s' <<'REMOTE'
cd /var/lib/longhorn/replicas
d=$(du -s -- */ | sort -n | head -n 1 | cut -f 2); d=${d%/}
cp -a --sparse=always "$d" "${d%-*}-0123abcd"
ls | wc -l >&2
echo "${d%-*}-0123abcd"
REMOTE
)
for _ in {1..60}; do ssh -o BatchMode=yes "ubuntu@$vm" "sudo test -e /var/lib/longhorn/replicas/$rest" </dev/null || break; sleep 5; done
ssh -o BatchMode=yes "ubuntu@$vm" "sudo test ! -e /var/lib/longhorn/replicas/$rest" </dev/null || fail "$rest liegt nach 5 min noch da"
for r in $(k -n longhorn-system get replicas.longhorn.io -o 'jsonpath={.items[*].spec.dataDirectoryName}' </dev/null); do
  ssh -o BatchMode=yes "ubuntu@$vm" "sudo test -e /var/lib/longhorn/replicas/$r/volume.meta" </dev/null || fail "auch die benutzte Kopie $r ist weg"
done
ok "$rest ist weg, die benutzten Kopien sind noch da"
k -n longhorn-system patch settings.longhorn.io orphan-resource-auto-deletion-grace-period --type merge -p '{"value":"1800"}' </dev/null
[ "$(mark 'SELECT text FROM marke')" = 'vor dem Backup' ] || fail "die Daten sind nach dem Aufräumen weg"

title "Ubuntu und k3s der VM aktualisieren"
shipli update-nodes
out=$(shipli update-nodes)
grep -q 'All nodes are up to date' <<<"$out" || fail "nach update-nodes ist noch etwas veraltet"
answers "https://$host/login"
answers "$app"
[ "$(mark 'SELECT text FROM marke')" = 'vor dem Backup' ] || fail "die Daten sind nach update-nodes weg"
shipli status | grep -v 'Password:'
title "Alles gut"
