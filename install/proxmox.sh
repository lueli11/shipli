#!/usr/bin/env bash
# Shipli auf Proxmox. In der Shell eines Proxmox-Hosts als root:
#   bash -c "$(curl -fsSL https://raw.githubusercontent.com/lueli11/shipli/main/install/proxmox.sh)"
# Fragt ein paar Werte ab, legt 1 VM oder 3 VMs (HA, je eine pro Proxmox-Host) an und installiert k3s, Longhorn,
# cert-manager, zot und Shipli. Der Rechner, auf dem das Skript läuft, muss die VMs per SSH erreichen. Geht das vom
# Proxmox-Host nicht (getrennte Netze), läuft es auf einem anderen Linux-Rechner mit root-SSH zu den Hosts:
# SHIPLI_PVE_HOSTS="<host1> <host2> <host3>" setzen. Danach gibt es den Befehl `shipli`:
#   shipli update [version]   neue Version ausrollen (Standard: neuestes Release)
#   shipli add-node           von 1 auf 3 Nodes (HA)
#   shipli add-disk <GB>      jeder Node eine Disk dieser Grösse für Longhorn anhängen
# Alles ist erneut aufrufbar: fertige Schritte werden übersprungen. Ohne Fragen: Werte als SHIPLI_* setzen und SHIPLI_YES=1.
set -euo pipefail
# ein Fork bleibt beim update ein Fork
[ -n "${SHIPLI_REPO:-}" ] || SHIPLI_REPO=$(sed -n 's/^SHIPLI_REPO=//p' "${SHIPLI_ENV:-$HOME/.config/shipli/shipli.env}" 2>/dev/null || true)
REPO=${SHIPLI_REPO:-lueli11/shipli}
cmd=${1:-install}
die() { echo "Error: $*" >&2; exit 1; }
command -v qm >/dev/null && { [ "$(id -u)" = 0 ] || die "run this as root on the Proxmox host"; }
for c in curl perl openssl ssh base64; do command -v $c >/dev/null || die "$c is missing"; done

# Per curl gestartet (kein Pfad) oder update: Repo in der gewünschten Version holen und das Skript von dort starten
if [ -z "${BASH_SOURCE[0]:-}" ] || { [ "$cmd" = update ] && [ -z "${SHIPLI_FETCHED:-}" ]; }; then
  version=${2:-${SHIPLI_VERSION:-}}
  [ -n "$version" ] || version=$(curl -fsSL "https://api.github.com/repos/$REPO/releases/latest" | sed -n 's/.*"tag_name": *"\([^"]*\)".*/\1/p')
  [ -n "$version" ] || die "no version found (set SHIPLI_VERSION, e.g. main)"
  dir=$HOME/shipli/$version
  rm -rf "$dir.part" && mkdir -p "$dir.part"
  curl -fsSL "https://codeload.github.com/$REPO/tar.gz/$version" | tar -xz -C "$dir.part" --strip-components=1
  rm -rf "$dir" && mv "$dir.part" "$dir"
  SHIPLI_FETCHED=1 SHIPLI_VERSION=$version exec bash "$dir/install/proxmox.sh" "$@"
fi
src=$(cd "$(dirname "$(readlink -f "${BASH_SOURCE[0]}")")/.." && pwd)   # über den Link shipli aufgerufen
export SHIPLI_VERSION=${SHIPLI_VERSION:-main}
export SHIPLI_ENV=${SHIPLI_ENV:-$HOME/.config/shipli/shipli.env}
state=$(dirname "$SHIPLI_ENV")
mkdir -p "$state" && chmod 700 "$state"

# --- Fragen ----------------------------------------------------------------------------------------------------------

# ask VAR "Frage" [Vorgabe]: bleibt, wenn VAR schon gesetzt ist (Umgebung oder bestehende Konfiguration)
ask() {
  local var=$1 q=$2 def=${3:-} v
  [ -n "${!var:-}" ] && return 0
  if [ -n "${SHIPLI_YES:-}" ]; then v=$def
  elif command -v whiptail >/dev/null; then v=$(whiptail --title Shipli --inputbox "$q" 14 76 "$def" 3>&1 1>&2 2>&3) || die "cancelled"
  else read -rp "$q [$def]: " v; v=${v:-$def}; fi
  [ -n "$v" ] || [ "${4:-}" = optional ] || die "$var is missing"
  printf -v "$var" %s "$v"
}
yesno() {
  [ -n "${SHIPLI_YES:-}" ] && return "${2:-0}"
  if command -v whiptail >/dev/null; then whiptail --title Shipli --yesno "$1" 14 76
  else local a; read -rp "$1 [y/n]: " a; [[ $a = [jJyY]* ]]; fi
}
pve_local() { command -v qm >/dev/null; }
# Proxmox-Hosts im Cluster, die laufen, dieser zuerst (ohne Cluster nur dieser; nicht auf einem Proxmox-Host: keine)
pve_hosts() {
  pve_local || return 0
  hostname
  pvesh get /nodes --output-format json | perl -MJSON::PP -0777 -ne 'print "$_\n" for sort map { $_->{node} } grep { $_->{status} eq "online" } @{decode_json($_)}' | grep -vx "$(hostname)" || true
}
pve_ip() { pvesh get /cluster/status --output-format json | perl -MJSON::PP -0777 -ne 'for (@{decode_json($_)}) { print $_->{ip} if ($_->{name} // "") eq "'"$1"'" && $_->{type} eq "node" }'; }
# Ziel für Befehle auf einem Proxmox-Host: local, die IP eines Cluster-Nodes oder der Name selbst (SSH als root)
target() {
  if pve_local && [ "$1" = "$(hostname)" ]; then echo local; return; fi
  local ip=""; pve_local && ip=$(pve_ip "$1"); echo "${ip:-$1}"
}
# on_host <host> [args] <<<'skript': bash-Skript auf einem Proxmox-Host (ssh setzt argv zusammen, darum %q)
on_host() {
  local t; t=$(target "$1"); shift
  if [ "$t" = local ]; then bash -s -- "$@"; else ssh -o BatchMode=yes -o ConnectTimeout=10 "root@$t" "bash -s -- $(printf '%q ' "$@")"; fi
}
vm_name() { on_host "$1" "$2" <<<'qm config "$1" 2>/dev/null | sed -n "s/^name: //p"'; }
# freie VM-ID auf dem Host (im Cluster clusterweit), ohne die schon gewählten
free_vmid() { local h=$1; shift; on_host "$h" "$@" <<<'id=$(pvesh get /cluster/nextid); while printf "%s\n" "$@" | grep -qx "$id" || ! pvesh get /cluster/nextid --vmid "$id" >/dev/null 2>&1; do id=$((id + 1)); done; echo "$id"'; }
# nächste IP im selben /24: next_ip 10.0.0.11 2 -> 10.0.0.13
next_ip() { echo "${1%.*}.$(( ${1##*.} + $2 ))"; }
# nächste IP nach der ersten Node, die noch keine Node, API-VIP oder Eingangs-IP ist
free_ip() {
  local n=1 ip
  while ip=$(next_ip "${nodes[0]}" $n); [[ " ${nodes[*]} ${SHIPLI_API_VIP:-} ${SHIPLI_INGRESS_IP:-} " == *" $ip "* ]]; do n=$((n + 1)); done
  echo "$ip"
}
is_ip() { [[ $1 =~ ^([0-9]{1,3})\.([0-9]{1,3})\.([0-9]{1,3})\.([0-9]{1,3})$ ]] && (( BASH_REMATCH[1] < 256 && BASH_REMATCH[2] < 256 && BASH_REMATCH[3] < 256 && BASH_REMATCH[4] < 256 )); }
# Die Policies sperren Apps und Builds nur von privaten Netzen aus: Nodes mit öffentlicher IP könnten sie erreichen
check_ips() {
  local ip
  for ip in "$@"; do
    is_ip "$ip" || die "$ip is not an IPv4 address"
    [[ $ip =~ ^(10\.|192\.168\.|172\.(1[6-9]|2[0-9]|3[01])\.) ]] || die "$ip is not a private address. Apps are only kept away from private networks (10/8, 172.16/12, 192.168/16)"
    [ "$(printf '%s\n' "${nodes[@]}" "$SHIPLI_API_VIP" "$SHIPLI_INGRESS_IP" | grep -cxF "$ip")" = 1 ] || die "$ip is used twice"
    ! ping -c 1 -W 1 "$ip" >/dev/null 2>&1 || die "$ip already answers, choose an unused address"
  done
}

# fragt die Nodes ab Nummer $1 bis $2 ab (IP, Proxmox-Host, VM-ID) und hängt sie an
ask_nodes() {
  local from=$1 to=$2 hosts add ip host i
  mapfile -t hosts < <(pve_hosts)
  # ohne Fragen: Proxmox-Hosts der neuen VMs, z. B. SHIPLI_ADD_PVE_HOSTS="pve2 pve3"
  read -ra add <<<"${SHIPLI_ADD_PVE_HOSTS:-}"
  for ((i = from; i <= to; i++)); do
    ip="" host=""
    ask ip "IP of VM $SHIPLI_NAME-$i (unused, static)" "$( [ "$i" -gt 1 ] && free_ip )"
    ask host "Proxmox host for $SHIPLI_NAME-$i${hosts[*]:+ (in the cluster: ${hosts[*]})}" "${add[i - from]:-${hosts[$(( (i - 1) % (${#hosts[@]} > 0 ? ${#hosts[@]} : 1) ))]:-}}"
    on_host "$host" <<<'command -v qm >/dev/null' || die "$host is not a reachable Proxmox host (root SSH?)"
    nodes+=("$ip") pve+=("$host") vmids+=("$(free_vmid "$host" "${vmids[@]}")")
  done
}

configure() {
  nodes=() pve=() vmids=()
  local mode=${SHIPLI_MODE:-}
  if [ -z "$mode" ]; then
    if [ -n "${SHIPLI_YES:-}" ]; then mode=1
    else mode=$(whiptail --title Shipli --menu "How many VMs?" 14 76 2 1 "One VM (simple, no failover)" 3 "Three VMs, HA (one per Proxmox host)" 3>&1 1>&2 2>&3) || die "cancelled"; fi
  fi
  ask SHIPLI_NAME "Name of the VMs (becomes <name>-1, -2, -3)" shipli
  if [ -n "${SHIPLI_NODES:-}" ]; then
    # ohne Fragen: SHIPLI_NODES, dazu optional SHIPLI_PVE_HOSTS (sonst alle hier) und SHIPLI_VMIDS (sonst frei)
    read -ra nodes <<<"$SHIPLI_NODES"; read -ra pve <<<"${SHIPLI_PVE_HOSTS:-}"; read -ra vmids <<<"${SHIPLI_VMIDS:-}"
    mode=${#nodes[@]}
    for i in "${!nodes[@]}"; do
      pve[i]=${pve[i]:-$(pve_local && hostname)}; [ -n "${pve[i]}" ] || die "SHIPLI_PVE_HOSTS is missing"
      vmids[i]=${vmids[i]:-$(free_vmid "${pve[i]}" "${vmids[@]}")}
    done
  else
    ask_nodes 1 "$mode"
  fi
  [ "$mode" = 3 ] && [ "$(printf '%s\n' "${pve[@]}" | sort -u | wc -l)" -lt 3 ] && \
    { yesno "The 3 VMs are not on 3 different Proxmox hosts. If one host fails, Shipli can still go down. Continue?" || die "cancelled"; }
  ask SHIPLI_PREFIX "Netmask of the VMs (prefix length)" 24
  ask SHIPLI_GATEWAY "Gateway of the VMs" "${nodes[0]%.*}.1"
  ask SHIPLI_API_VIP "Unused IP for the Kubernetes API (stays reachable if a VM fails)" "$(next_ip "${nodes[-1]}" 1)"
  ask SHIPLI_INGRESS_IP "Unused IP for ingress (ports 80/443 arrive here)" "$(next_ip "${nodes[-1]}" 2)"
  ask SHIPLI_BRIDGE "Network bridge" vmbr0
  ask SHIPLI_VLAN "VLAN tag (empty = none)" "" optional
  ask SHIPLI_STORAGE "Proxmox storage for the disks (on every chosen host)" local-lvm
  ask SHIPLI_HOST "Address of the web interface, e.g. shipli.example.com" ""
  ask SHIPLI_ADMIN_EMAIL "Email of the admin (login)" ""
  ask SHIPLI_PUBLIC_IP "Public IPv4 (the DNS records point to it)" "$(curl -fsS -m 5 https://api.ipify.org || true)"
  ask SHIPLI_DOMAIN "Base of the app addresses (<project>--<user>.<base>)" "${SHIPLI_PUBLIC_IP//./-}.sslip.io"
  local parent=$SHIPLI_HOST; [ "$(tr -cd . <<<"$SHIPLI_HOST" | wc -c)" -ge 2 ] && parent=${SHIPLI_HOST#*.}
  ask SHIPLI_BLOCKED_DOMAINS "Your own domains that users must not claim (comma separated)" "$parent"
  if [ -z "${SHIPLI_TRUSTED_IPS:-}" ]; then
    if yesno "Is there already a reverse proxy on port 80/443 in front of Shipli (SNI passthrough, see examples/)?" 1; then
      local ips=""; ask ips "IPs of the proxy (space separated), Traefik trusts the client IP only from them" ""
      SHIPLI_TRUSTED_IPS="[$(for i in $ips; do printf '"%s", ' "$i"; done | sed 's/, $//')]"
    else SHIPLI_TRUSTED_IPS="[]"; fi
  fi
  ask SHIPLI_SSH_KEY "Your SSH public key for the VMs (empty = only this machine)" "" optional
  check_ips "${nodes[@]}" "$SHIPLI_API_VIP" "$SHIPLI_INGRESS_IP"
  # diese Werte landen unverändert in den Manifesten
  is_ip "$SHIPLI_GATEWAY" && is_ip "$SHIPLI_PUBLIC_IP" || die "SHIPLI_GATEWAY and SHIPLI_PUBLIC_IP have to be IPv4 addresses"
  [[ "$SHIPLI_HOST $SHIPLI_DOMAIN" =~ ^[A-Za-z0-9.-]+\ [A-Za-z0-9.-]+$ ]] || die "SHIPLI_HOST and SHIPLI_DOMAIN have to be host names"
  SHIPLI_IMAGE=${SHIPLI_IMAGE:-ghcr.io/$REPO:$SHIPLI_VERSION}
  SHIPLI_NODES=${nodes[*]} SHIPLI_PVE_HOSTS=${pve[*]} SHIPLI_VMIDS=${vmids[*]}

  yesno "Install Shipli $SHIPLI_VERSION?

VMs:        $(for i in "${!nodes[@]}"; do printf '%s-%s (%s) on %s, ' "$SHIPLI_NAME" $((i + 1)) "${nodes[i]}" "${pve[i]}"; done | sed 's/, $//')
Per VM:     ${SHIPLI_VM_CORES:-4} cores, ${SHIPLI_VM_MEMORY:-8192} MB RAM, ${SHIPLI_VM_DISK:-60G} disk
API / ingress: $SHIPLI_API_VIP / $SHIPLI_INGRESS_IP
Interface:  https://$SHIPLI_HOST (admin $SHIPLI_ADMIN_EMAIL)" || die "cancelled"
  save
}

save() {
  local v
  # umask vor der Umleitung, sonst wäre die Datei für alle lesbar
  (umask 077; {
   echo "# Shipli installation, written by install/proxmox.sh. Template and explanation: install/shipli.env.example"
   for v in SHIPLI_VERSION SHIPLI_IMAGE SHIPLI_NAME SHIPLI_NODES SHIPLI_PVE_HOSTS SHIPLI_VMIDS SHIPLI_PREFIX SHIPLI_GATEWAY SHIPLI_DNS SHIPLI_REPO \
     SHIPLI_API_VIP SHIPLI_INGRESS_IP SHIPLI_BRIDGE SHIPLI_VLAN SHIPLI_STORAGE SHIPLI_HOST SHIPLI_ADMIN_EMAIL SHIPLI_PUBLIC_IP \
     SHIPLI_DOMAIN SHIPLI_DOMAIN_SCHEME SHIPLI_HIDE_APP_URL SHIPLI_CONCURRENT_BUILDS SHIPLI_BLOCKED_DOMAINS SHIPLI_TRUSTED_IPS SHIPLI_SSH_KEY SHIPLI_VM_CORES SHIPLI_VM_MEMORY SHIPLI_VM_DISK \
     SHIPLI_BACKUP_TARGET SHIPLI_BACKUP_ENDPOINT SHIPLI_ALERT_URL; do
     [ -n "${!v:-}" ] && printf '%s=%q\n' "$v" "${!v}"
   done
   true; } > "$SHIPLI_ENV.part") && mv "$SHIPLI_ENV.part" "$SHIPLI_ENV"
}

load() {
  # shellcheck disable=SC1090
  . "$src/infra/env.sh"
  read -ra pve <<<"$SHIPLI_PVE_HOSTS"
  read -ra vmids <<<"$SHIPLI_VMIDS"
}

# --- Schritte (jeder überspringt, was schon fertig ist) -------------------------------------------------------------

# auf langsamen Platten startet k3s während der Installation neu, dann ist die API kurz weg
again() { local i; for i in 1 2 3 4 5; do "$@" && return; echo "No answer, trying again in 20 s …" >&2; sleep 20; done; "$@"; }
vssh() { local ip=$1; shift; ssh -o BatchMode=yes -o ConnectTimeout=5 -o StrictHostKeyChecking=accept-new "ubuntu@$ip" "$@"; }

create_vms() {
  [ -f ~/.ssh/id_ed25519 ] || ssh-keygen -q -t ed25519 -N '' -f ~/.ssh/id_ed25519 -C "shipli@$(hostname)"
  { cat ~/.ssh/id_ed25519.pub; [ -n "${SHIPLI_SSH_KEY:-}" ] && echo "$SHIPLI_SSH_KEY"; true; } > "$state/ssh-keys"
  local i name have
  for i in "${!nodes[@]}"; do
    name=$SHIPLI_NAME-$((i + 1)) have=$(vm_name "${pve[i]}" "${vmids[i]}")
    if [ "$have" = "$name" ]; then echo "VM ${vmids[i]} $name already exists"; continue; fi
    [ -z "$have" ] || die "VM ID ${vmids[i]} already belongs to $have"
    ssh-keygen -q -R "${nodes[i]}" >/dev/null 2>&1 || true
    "$src/infra/proxmox-vm.sh" "$(target "${pve[i]}")" "${vmids[i]}" "$name" "${nodes[i]}" "$state/ssh-keys"
  done
  for i in "${!nodes[@]}"; do
    echo "Waiting for ${nodes[i]} (SSH, cloud-init, system updates; up to 10 min) …"
    for _ in $(seq 1 100); do vssh "${nodes[i]}" 'cloud-init status --wait >/dev/null 2>&1; true' 2>/dev/null && continue 2; sleep 6; done
    die "VM ${nodes[i]} is not reachable over SSH after 10 min (check network, VLAN, gateway)"
  done
}

install_k3s() {
  local i
  vssh "$first" systemctl is-active -q k3s || "$src/infra/k3s-node.sh" "$first" init
  echo "Waiting for the API address $SHIPLI_API_VIP …"
  for _ in $(seq 1 60); do [ "$(curl -sk -o /dev/null -w '%{http_code}' -m 3 "https://$SHIPLI_API_VIP:6443/" || true)" != 000 ] && break; sleep 5; done
  for i in "${!nodes[@]}"; do
    [ "$i" = 0 ] && continue
    vssh "${nodes[i]}" systemctl is-active -q k3s || "$src/infra/k3s-node.sh" "${nodes[i]}" join
  done
  again k wait --for=condition=Ready node --all --timeout=600s >/dev/null
  "$src/infra/manifests-sync.sh" --apply >/dev/null
  echo "Waiting for Longhorn, cert-manager, zot and Traefik (5 to 10 min the first time) …"
  for _ in $(seq 1 120); do
    k get crd clusterissuers.cert-manager.io ingressroutes.traefik.io >/dev/null 2>&1 && k get ns zot >/dev/null 2>&1 \
      && k get storageclass longhorn >/dev/null 2>&1 && break
    sleep 10
  done
  again k -n cert-manager rollout status deploy/cert-manager-webhook --timeout=600s >/dev/null
}

finish() {
  ln -sfn "$src" "$HOME/shipli/current"
  if [ -w /usr/local/bin ]; then ln -sf "$HOME/shipli/current/install/proxmox.sh" /usr/local/bin/shipli
  else mkdir -p ~/.local/bin && ln -sf "$HOME/shipli/current/install/proxmox.sh" ~/.local/bin/shipli; fi
  cat <<EOF

Shipli $SHIPLI_VERSION is running.

  Interface:    https://$SHIPLI_HOST
  Login:        $SHIPLI_ADMIN_EMAIL
  Password:     $(cat "$state/admin-password")   (initial password, change it under “Account”)

Left to do so it works from outside:
  1. DNS: A record $SHIPLI_HOST -> $SHIPLI_PUBLIC_IP
  2. $( [ "$SHIPLI_TRUSTED_IPS" = "[]" ] && echo "Router: forward TCP 80 and 443 to $SHIPLI_INGRESS_IP" || echo "Proxy: SNI passthrough to $SHIPLI_INGRESS_IP (examples in $src/examples/)")
  The certificate follows by itself once both are correct. Then create the GitHub App under “New project”
  and invite friends under “Users”.

Manage with: shipli update | shipli add-node | shipli add-disk <GB>
Configuration and secrets are in $state/, back that folder up.
Backups of apps and databases are off until you set a target: see SHIPLI_BACKUP_TARGET in install/shipli.env.example.
EOF
}

case $cmd in
  install)
    if [ -f "$SHIPLI_ENV" ]; then
      # eine von Hand geschriebene Konfiguration (eigener Cluster) soll der Installer nicht als seine nehmen
      grep -q '^SHIPLI_VMIDS=' "$SHIPLI_ENV" || die "$SHIPLI_ENV was not written by the installer (point SHIPLI_ENV to a new file)"
      echo "Found configuration $SHIPLI_ENV, continuing the installation"
    else configure; fi
    load
    create_vms
    install_k3s
    SHIPLI_ROLLOUT_TIMEOUT=900s "$src/infra/rollout.sh" "$SHIPLI_IMAGE"
    finish
    ;;
  update)
    # die Konfiguration nennt noch die alte Version
    new=$SHIPLI_VERSION
    load
    SHIPLI_VERSION=$new SHIPLI_IMAGE=ghcr.io/$REPO:$new
    # zuerst das Image: gibt es das noch nicht, bleibt alles, wie es ist
    image=$(pin "$SHIPLI_IMAGE")
    for ip in "${nodes[@]}"; do "$src/infra/node-firewall.sh" "$ip"; done
    "$src/infra/manifests-sync.sh" --apply >/dev/null
    "$src/infra/rollout.sh" "$image"
    save
    ln -sfn "$src" "$HOME/shipli/current"
    ;;
  add-node)
    load
    case ${#nodes[@]} in
      1)
        ask_nodes 2 3
        check_ips "${nodes[@]:1}"
        SHIPLI_NODES=${nodes[*]} SHIPLI_PVE_HOSTS=${pve[*]} SHIPLI_VMIDS=${vmids[*]}
        save
        load ;;
      3) echo "The configuration already lists 3 nodes, continuing where it stopped" ;;
      *) die "only works from 1 to 3 nodes (now ${#nodes[@]})" ;;
    esac
    create_vms
    install_k3s
    # Longhorn legt die StorageClass mit 3 Kopien erst nach einer Weile neu an. Vorher angelegte Volumes hätten nur eine
    # (Ausfalltest 11.12.2026: zweite Datenbank-Instanz weg), also erst danach zweite Instanz und Registry ausrollen
    for _ in $(seq 1 60); do [ "$(k get storageclass longhorn -o 'jsonpath={.parameters.numberOfReplicas}' 2>/dev/null)" = 3 ] && break; sleep 10; done
    "$src/infra/rollout.sh" "$SHIPLI_IMAGE"
    echo "Waiting for the second database instance …"
    again k -n shipli-system wait clusters.postgresql.cnpg.io/shipli-db --for='jsonpath={.status.readyInstances}=2' --timeout=900s >/dev/null
    for v in $(k -n longhorn-system get volumes.longhorn.io -o name); do
      k -n longhorn-system patch "$v" --type merge -p '{"spec":{"numberOfReplicas":3}}' >/dev/null
    done
    echo "Copying all volumes to the new nodes (safe against a node failure only after this) …"
    for i in $(seq 1 180); do
      sleep 10   # zuerst: gleich nach dem Patch meldet Longhorn noch den alten Zustand
      # nur eingehängte: ein abgelöstes Volume hat keinen Zustand
      vols=$(k -n longhorn-system get volumes.longhorn.io -o 'jsonpath={range .items[*]}{.status.state}={.status.robustness}{"\n"}{end}' 2>/dev/null | grep '^attached=' || true)
      all=$(grep -c . <<<"$vols" || true) ok=$(grep -c '=healthy$' <<<"$vols" || true)
      [ "$all" -gt 0 ] && [ "$all" = "$ok" ] && break
      [ "$i" = 180 ] && die "after 30 min only $ok of $all volumes have three copies (kubectl -n longhorn-system get volumes.longhorn.io)"
    done
    echo "Shipli now runs on 3 nodes: $SHIPLI_NODES"
    ;;
  add-disk)
    load
    size=${2:-}; [[ $size =~ ^[0-9]+$ ]] || die "usage: shipli add-disk <GB>"
    for i in "${!nodes[@]}"; do
      # freien scsi-Platz suchen, Disk mit Seriennummer anhängen (darüber findet die VM sie)
      n=$(on_host "${pve[i]}" "${vmids[i]}" <<<'qm config "$1" | sed -n "s/^scsi\([0-9]*\):.*/\1/p" | sort -n | tail -1')
      n=$((n + 1))
      on_host "${pve[i]}" "${vmids[i]}" "$n" "$SHIPLI_STORAGE" "$size" <<<'qm set "$1" --scsi"$2" "$3:$4,serial=shipli$2,discard=on,ssd=1,iothread=1" >/dev/null'
      vssh "${nodes[i]}" bash -s -- "$n" <<'REMOTE'
set -euo pipefail
n=$1 dir=/var/lib/longhorn-disk$1
for _ in $(seq 1 30); do dev=$(lsblk -dno PATH,SERIAL | awk -v s="shipli$n" '$2==s{print $1}'); [ -n "$dev" ] && break; sleep 2; done
[ -n "$dev" ] || { echo "Disk shipli$n does not show up in the VM" >&2; exit 1; }
sudo mkfs.ext4 -q "$dev"
sudo mkdir -p "$dir"
echo "UUID=$(sudo blkid -s UUID -o value "$dev") $dir ext4 defaults,nofail 0 2" | sudo tee -a /etc/fstab >/dev/null
sudo mount "$dir"
REMOTE
      node=$(vssh "${nodes[i]}" hostname)
      k -n longhorn-system patch nodes.longhorn.io "$node" --type merge \
        -p "{\"spec\":{\"disks\":{\"disk$n\":{\"path\":\"/var/lib/longhorn-disk$n\",\"allowScheduling\":true,\"diskType\":\"filesystem\",\"storageReserved\":0,\"tags\":[]}}}}" >/dev/null
      echo "$node: ${size} GB as disk$n in Longhorn"
    done
    ;;
  *) die "unknown command $cmd (install, update, add-node, add-disk)" ;;
esac
