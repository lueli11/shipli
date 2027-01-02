#!/usr/bin/env bash
# Shipli auf Proxmox. In der Shell eines Proxmox-Hosts als root:
#   bash -c "$(curl -fsSL https://raw.githubusercontent.com/lueli11/shipli/main/install/proxmox.sh)"
# Findet das Netz, den Speicher und freie IPs selbst oder fragt Schritt für Schritt, legt 1 VM oder 3 VMs (HA, je eine pro Proxmox-Host) an und installiert k3s, Longhorn,
# cert-manager, zot und Shipli. Der Rechner, auf dem das Skript läuft, muss die VMs per SSH erreichen. Geht das vom
# Proxmox-Host nicht (getrennte Netze), läuft es auf einem anderen Linux-Rechner:
# SHIPLI_PVE_HOSTS="<host1> <host2> <host3>" setzen. Einen Proxmox-Cluster braucht es nicht, das Skript fragt einmal nach
# dem root-Passwort der anderen Hosts. Danach gibt es den Befehl `shipli`:
#   shipli status             wie weit der Install ist, danach Adresse, Login und was noch fehlt (auch ohne Argument)
#   shipli log                dem laufenden Install zuschauen
#   shipli update [version]   neue Version ausrollen (Standard: neuestes Release)
#   shipli update-nodes       k3s und Ubuntu auf allen Nodes aktualisieren, eine nach der anderen
#   shipli add-node           von 1 auf 3 Nodes (HA)
#   shipli add-disk <GB>      jeder Node eine Disk dieser Grösse für Longhorn anhängen
#   shipli restore …          Backups zurückholen (install/restore.sh)
#   shipli check-update       für Cron: Updates aus der Oberfläche (install/check-update.sh)
# Alles ist erneut aufrufbar: fertige Schritte werden übersprungen. Ohne Fragen: Werte als SHIPLI_* setzen und SHIPLI_YES=1.
set -euo pipefail
# ein Fork bleibt beim update ein Fork
[ -n "${SHIPLI_REPO:-}" ] || SHIPLI_REPO=$(sed -n 's/^SHIPLI_REPO=//p' "${SHIPLI_ENV:-$HOME/.config/shipli/shipli.env}" 2>/dev/null || true)
REPO=${SHIPLI_REPO:-lueli11/shipli}
cmd=${1:-install}
[ $# = 0 ] && [ "$(basename "$0")" = shipli ] && cmd=status
die() { echo "Error: $*" >&2; exit 1; }   # bis install/lib.sh da ist
command -v qm >/dev/null && { [ "$(id -u)" = 0 ] || die "run this as root on the Proxmox host"; }
for c in curl perl openssl ssh base64 flock setsid; do command -v $c >/dev/null || die "$c is missing"; done

# Nur einer aufs Mal ändert den Cluster, auch ein Update aus der Oberfläche. exec und gestartete Skripte erben die Sperre
# über fd 8 und nehmen sie dann nicht nochmals. $1: so viele Sekunden warten, denn check-update hält sie jede Minute kurz
state=$(dirname "${SHIPLI_ENV:-$HOME/.config/shipli/shipli.env}")
alone() {
  [ ! /dev/fd/8 -ef "$state/busy.lock" ] || return 0
  mkdir -p "$state" && chmod 700 "$state"
  exec 8> "$state/busy.lock"
  flock -w "${1:-30}" 8
}
busy="shipli is already changing this installation (an update, update-nodes, add-node, add-disk or restore). Try again when that is done"
# vor dem Herunterladen: es ersetzt den Ordner, aus dem ein laufendes Update dieser Version arbeitet
[ "$cmd" != update ] || alone || die "$busy"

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
mkdir -p "$state" && chmod 700 "$state"
# shellcheck source=install/lib.sh
. "$src/install/lib.sh"

# --- Proxmox-Hosts ---------------------------------------------------------------------------------------------------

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

own_key() {
  [ -f ~/.ssh/id_ed25519 ] || { mkdir -p -m 700 ~/.ssh; ssh-keygen -q -t ed25519 -N '' -f ~/.ssh/id_ed25519 -C "shipli@$(hostname)"; }
  ssh-keygen -y -P '' -f ~/.ssh/id_ed25519 >/dev/null 2>&1 || ssh-add -l >/dev/null 2>&1 \
    || die "the key ~/.ssh/id_ed25519 has a passphrase. Load it with ssh-add first"
}
# root-SSH zu einem Host, der es noch nicht zulässt (nicht im selben Proxmox-Cluster): einmal das Passwort eingeben,
# danach gilt der Schlüssel dieses Rechners. 1: geht nicht, dann einen anderen Host nehmen
connect_host() {
  local h=$1 t err a line
  t=$(target "$h")
  if [ "$t" != local ] && ! on_host "$h" <<<true 2>/dev/null; then
    own_key
    line="echo '$(cat ~/.ssh/id_ed25519.pub)' >> /root/.ssh/authorized_keys"
    [ -z "${SHIPLI_YES:-}" ] || die "no SSH access to root@$t. Run this on $h: $line"
    cat <<TEXT

Connecting to the Proxmox host $h. Enter its root password once, after that the installer uses a key.
If ssh asks about the fingerprint, it has to match the output of this command on $h:
  ssh-keygen -lf /etc/ssh/ssh_host_ed25519_key.pub

TEXT
    while :; do
      ssh-copy-id -i ~/.ssh/id_ed25519.pub -o ConnectTimeout=10 "root@$t" || true
      err=$(on_host "$h" <<<true 2>&1) && break
      cat <<TEXT

That did not work: ${err:-no answer}

If $h does not allow a login with a password, run this line there in the shell as root:

  $line

TEXT
      read -rp "Enter = try again, n = use another host: " a || return 1
      [[ $a != [nN]* ]] || return 1
    done
  fi
  on_host "$h" <<<'command -v qm >/dev/null' || { notice "$h is not a Proxmox host (the command qm is missing there)."; return 1; }
}
# Kennung der Maschine: Hosts ohne gemeinsamen Cluster heissen oft alle „pve“
machine_id() { on_host "$1" <<<'cat /etc/machine-id'; }
# Netz eines Hosts: Bridge, VLAN, Gateway, Prefix, DNS-Server; - heisst unbekannt
host_net() {
  on_host "$1" <<'REMOTE'
read -r _ _ gw _ dev _ < <(ip -4 route show default 2>/dev/null | head -1) || true
vlan=-; [[ ${dev:-} =~ ^(.+)\.([0-9]+)$ ]] && dev=${BASH_REMATCH[1]} vlan=${BASH_REMATCH[2]}
prefix=$(ip -4 route get "${gw:-0.0.0.0}" 2>/dev/null | sed -n 's/.* src \([0-9.]*\).*/\1/p' | head -1)
prefix=$(ip -4 -o addr show 2>/dev/null | awk -v ip="${prefix:-x}" '{split($4, a, "/"); if (a[1] == ip) {print a[2]; exit}}')
dns=$(awk '$1 == "nameserver" && $2 ~ /^[0-9.]+$/ && $2 !~ /^127\./ {print $2; exit}' /etc/resolv.conf 2>/dev/null)
echo "${dev:--} $vlan ${gw:--} ${prefix:--} ${dns:--}"
REMOTE
}

# Speicher für Disks, den es auf allen Hosts gibt: local-lvm oder local-zfs, wenn eine VM darin Platz hat, sonst der mit
# dem meisten Platz
common_storage() {
  local h
  for h in $(printf '%s\n' "${pve[@]}" | sort -u); do
    on_host "$h" <<<'pvesm status --content images 2>/dev/null | awk '"'"'NR > 1 && $3 == "active" {print $1, $6}'"'" || true
  done | awk -v hosts="$(printf '%s\n' "${pve[@]}" | sort -u | wc -l)" '
    { n[$1]++; if (!($1 in free) || $2 < free[$1]) free[$1] = $2 }
    END {
      split("local-lvm local-zfs", first, " ")
      for (i = 1; i <= 2; i++) if (n[first[i]] == hosts && free[first[i]] >= 60 * 1024 * 1024) { print first[i]; exit }
      for (s in n) if (n[s] == hosts && free[s] > most) { best = s; most = free[s] }
      print best
    }'
}

# --- Fragen ----------------------------------------------------------------------------------------------------------

# Proxmox-Hosts der VMs ab Nummer $1 bis $2, verbunden und geprüft, hängt sie an pve an
ask_hosts() {
  local from=$1 to=$2 hosts=() ids=() add h host i id hint
  while read -r h; do hosts+=("$h"); done < <(pve_hosts)
  read -ra add <<<"${SHIPLI_ADD_PVE_HOSTS:-}"
  hint=""; [ ${#hosts[@]} -lt 2 ] || hint=" (in this cluster: ${hosts[*]})"
  for h in ${pve[@]+"${pve[@]}"}; do ids+=("$(machine_id "$h")"); done
  for ((i = from; i <= to; i++)); do
    while :; do
      host=""
      ask host "Proxmox host for the VM $SHIPLI_NAME-$i: IP or name$hint.

For failover every VM needs its own Proxmox host. They do not have to be in one Proxmox cluster, the installer asks for the root password once." \
        "${add[i - from]:-${hosts[i - 1]:-}}"
      if connect_host "$host"; then
        id=$(machine_id "$host")
        [[ " ${ids[*]-} " == *" $id "* ]] || break
        yesno "$SHIPLI_NAME-$i would share a Proxmox host with another VM. If that host fails, Shipli can go down with it. Use it anyway?" && break
      fi
      [ -z "${SHIPLI_YES:-}" ] || die "$host cannot be used"
      add[i - from]=""
    done
    pve+=("$host") ids+=("$id")
  done
}
# IPs der VMs ab Nummer $1 bis $2, dazu freie VM-IDs
ask_ips() {
  local ip i
  for ((i = $1; i <= $2; i++)); do
    ip=""
    ask ip "IP of the VM $SHIPLI_NAME-$i: unused, and outside the range your router hands out by DHCP" \
      "${old_nodes[i - 1]:-$(if [ "$i" = 1 ]; then free_run "$SHIPLI_GATEWAY" "$SHIPLI_PREFIX" $(($2 + 2)); else free_ip; fi)}" "" new_address_ok
    nodes+=("$ip") vmids+=("$(free_vmid "${pve[i - 1]}" ${vmids[@]+"${vmids[@]}"})")
  done
}

# Prüft die Hosts der VMs ab Nummer $1, bevor dort etwas angelegt wird; Zeilen wie in install/check-host.sh
check_hosts() {
  local h
  for h in $(printf '%s\n' "${pve[@]:$1 - 1}" | sort -u); do
    on_host "$h" "${SHIPLI_STORAGE:-local-lvm}" "${SHIPLI_BRIDGE:-vmbr0}" "${SHIPLI_VM_CORES:-4}" "${SHIPLI_VM_MEMORY:-8192}" "${SHIPLI_VM_DISK:-60G}" \
      "$(printf '%s\n' "${pve[@]:$1 - 1}" | grep -cxF "$h")" < "$src/install/check-host.sh" | sed "s|^\([A-Z]*\) |\1 $h: |" \
      || echo "ERROR $h: the check did not run, no SSH connection"
  done
}
# preflight <ab VM-Nummer>: zeigt alles auf einmal. 0: weiter, 1: Werte ändern
preflight() {
  local found choice
  notes=""   # für die letzte Frage in configure: deren Fenster verdeckt, was hier steht
  [ -z "${SHIPLI_SKIP_CHECKS:-}" ] || return 0
  while :; do
    echo "Checking the Proxmox hosts, the network and DNS …"
    found=$(check_hosts "$1"; [ "$1" != 1 ] || check_dns "$SHIPLI_HOST" "$SHIPLI_PUBLIC_IP")
    notes=$(show_problems "$found")
    [ -n "$found" ] || return 0
    echo "$notes"
    if [ "$(problems ERROR "$found")" -gt 0 ]; then
      [ -z "${SHIPLI_YES:-}" ] || die "the checks above failed, nothing was created (SHIPLI_SKIP_CHECKS=1 skips them)"
      choice=$(menu "Some checks failed, nothing was created yet:

$(show_problems "$found")" retry "Check again" change "Change the values") || choice=quit
    elif [ "$(problems WARN "$found")" -gt 0 ] && [ -z "${SHIPLI_YES:-}" ]; then
      choice=$(menu "Please have a look at this first:

$(show_problems "$found")" go "Continue anyway" retry "Check again" change "Change the values") || choice=quit
    else return 0; fi
    case $choice in go) return 0 ;; change) return 1 ;; quit) die "cancelled, nothing was created" ;; esac
  done
}

# alles, wonach configure fragt
ASKED="SHIPLI_NAME SHIPLI_NODES SHIPLI_PVE_HOSTS SHIPLI_VMIDS SHIPLI_PREFIX SHIPLI_GATEWAY SHIPLI_DNS SHIPLI_API_VIP SHIPLI_INGRESS_IP SHIPLI_BRIDGE
  SHIPLI_VLAN SHIPLI_STORAGE SHIPLI_HOST SHIPLI_ADMIN_EMAIL SHIPLI_PUBLIC_IP SHIPLI_DOMAIN SHIPLI_BLOCKED_DOMAINS SHIPLI_TRUSTED_IPS SHIPLI_SSH_KEY"
old_nodes=()
# Nochmals fragen, mit den bisherigen Antworten als Vorgabe
forget() {
  local v
  read -ra old_nodes <<<"${SHIPLI_NODES:-${nodes[*]-}}"
  SHIPLI_ADD_PVE_HOSTS=${SHIPLI_PVE_HOSTS:-${pve[*]-}}
  for v in $ASKED; do printf -v "old_$v" %s "${!v:-}"; unset "$v"; done
  unset SHIPLI_IMAGE
}

questions() {
  local mode=${SHIPLI_MODE:-} i bridge=- vlan=- gw=- prefix=- dns=- parent ips storage auto=""
  nodes=() pve=() vmids=()
  if [ -z "$how" ]; then
    how=$(menu "This sets up Shipli on your Proxmox. Nothing is created before you confirm.

You need the address for Shipli (e.g. shipli.example.com) and, for three VMs, the IPs and root passwords of the other two Proxmox hosts." \
      auto "Automatic: finds network, storage and free IPs itself" guided "Step by step: asks for every value") || die "cancelled"
  fi
  [ "$how" != auto ] || auto=1
  if [ -n "${SHIPLI_NODES:-}" ]; then
    # ohne Fragen: SHIPLI_NODES, dazu optional SHIPLI_PVE_HOSTS (sonst alle hier) und SHIPLI_VMIDS (sonst frei)
    read -ra nodes <<<"$SHIPLI_NODES"; read -ra pve <<<"${SHIPLI_PVE_HOSTS:-}"; read -ra vmids <<<"${SHIPLI_VMIDS:-}"
    mode=${#nodes[@]}
  elif [ -z "$mode" ]; then
    if [ -n "${SHIPLI_YES:-}" ]; then mode=1
    else mode=$(menu "How many VMs?" 1 "One VM (simple, no failover)" 3 "Three VMs, HA (one per Proxmox host)") || die "cancelled"; fi
  fi
  [[ $mode = [13] ]] || die "Shipli runs on 1 or 3 VMs, not on $mode"
  ask SHIPLI_NAME "Name of the VMs (becomes <name>-1, -2, -3)" shipli "" name_ok
  if [ -n "${SHIPLI_NODES:-}" ]; then
    for i in "${!nodes[@]}"; do
      pve[i]=${pve[i]:-$(pve_local && hostname)}; [ -n "${pve[i]}" ] || die "SHIPLI_PVE_HOSTS is missing"
      connect_host "${pve[i]}" || die "${pve[i]} cannot be used"
      vmids[i]=${vmids[i]:-$(free_vmid "${pve[i]}" ${vmids[@]+"${vmids[@]}"})}
    done
  else
    SHIPLI_ADD_PVE_HOSTS=${SHIPLI_ADD_PVE_HOSTS:-${SHIPLI_PVE_HOSTS:-}} ask_hosts 1 "$mode"
  fi

  echo "Looking at network and storage …"
  read -r bridge vlan gw prefix dns < <(host_net "${pve[0]}") || true
  # die VMs in einem anderen Netz als der Host: dessen Werte helfen nicht
  if [ ${#nodes[@]} -gt 0 ] && ! { is_ip "$gw" && [ "$prefix" != - ] && same_net "${nodes[0]}" "$gw" "$prefix"; }; then
    vlan=- prefix=24 gw=${nodes[0]%.*}.1 dns=-
  fi
  is_private "$gw" || gw=-
  ask SHIPLI_BRIDGE "Network bridge of the VMs" "$([[ $bridge = - ]] && echo vmbr0 || echo "$bridge")" "" word_ok
  ask SHIPLI_VLAN "VLAN tag of the VMs (empty = none)" "${vlan#-}" optional vlan_ok
  ask SHIPLI_GATEWAY "Gateway of the VMs, usually the IP of your router in this network" "${gw#-}" "" ip_ok
  ask SHIPLI_PREFIX "Netmask of the VMs as prefix length (255.255.255.0 is 24)" "$([[ $prefix = - ]] && echo 24 || echo "$prefix")" "" prefix_ok
  ask SHIPLI_DNS "DNS server of the VMs" "$([[ $dns = - ]] && echo "$SHIPLI_GATEWAY" || echo "$dns")" "" ip_ok
  [ ${#nodes[@]} -gt 0 ] || ask_ips 1 "$mode"
  ask SHIPLI_API_VIP "One more unused IP, for the Kubernetes API (stays reachable if a VM fails)" "$(free_ip)" "" new_address_ok
  ask SHIPLI_INGRESS_IP "One more unused IP, for ingress. Ports 80 and 443 of your router go here" "$(free_ip)" "" new_address_ok
  storage=$(common_storage)
  ask SHIPLI_STORAGE "Proxmox storage for the disks (the same name on every chosen host)" "${storage:-local-lvm}" "" word_ok
  ask SHIPLI_HOST "Address of the web interface, e.g. shipli.example.com" "" "" host_ok
  ask SHIPLI_ADMIN_EMAIL "Email of the admin (login)" "" "" email_ok
  ask SHIPLI_PUBLIC_IP "Public IPv4 (the DNS records point to it)" "$(curl -fsS -m 5 https://api.ipify.org || true)" "" ip_ok
  ask SHIPLI_DOMAIN "Base of the app addresses (<project>--<user>.<base>)" "${SHIPLI_PUBLIC_IP//./-}.sslip.io" "" host_ok
  parent=$SHIPLI_HOST; [ "$(tr -cd . <<<"$SHIPLI_HOST" | wc -c)" -ge 2 ] && parent=${SHIPLI_HOST#*.}
  ask SHIPLI_BLOCKED_DOMAINS "Your own domains that users must not claim (comma separated)" "$parent"
  if [ -z "${SHIPLI_TRUSTED_IPS:-}" ]; then
    # automatisch nur fragen, wenn auf der öffentlichen IP schon etwas antwortet; das kann auch der Router selbst sein
    if { [ -z "$auto" ] || curl -sk -o /dev/null -m 5 "https://$SHIPLI_PUBLIC_IP/"; } \
      && yesno "${auto:+Something already answers on port 443 of your public IP, maybe only your router.

}Is there already a reverse proxy on port 80/443 in front of Shipli (SNI passthrough, see examples/)?" 1; then
      ips=""; ask ips "IPs of the proxy (space separated), Traefik trusts the client IP only from them" "" "" proxies_ok
      SHIPLI_TRUSTED_IPS="[$(for i in $ips; do printf '"%s", ' "$i"; done | sed 's/, $//')]"
    else SHIPLI_TRUSTED_IPS="[]"; fi
  fi
  ask SHIPLI_SSH_KEY "Your SSH public key for the VMs (empty = only this machine)" "" optional key_ok
  check_ips "${nodes[@]}" "$SHIPLI_API_VIP" "$SHIPLI_INGRESS_IP"
}

configure() {
  # wer Werte mitgibt (Umgebung) oder ändert, bekommt die Fragen einzeln
  local choice i how=${1:-}
  [ -z "${SHIPLI_YES:-}${SHIPLI_NODES:-}" ] || how=guided
  while :; do
    questions
    SHIPLI_IMAGE=${SHIPLI_IMAGE:-ghcr.io/$REPO:$SHIPLI_VERSION}
    SHIPLI_NODES=${nodes[*]} SHIPLI_PVE_HOSTS=${pve[*]} SHIPLI_VMIDS=${vmids[*]}
    if preflight 1; then
      [ -z "${SHIPLI_YES:-}" ] || break
      choice=$(menu "Install Shipli $SHIPLI_VERSION?

VMs:        $(for i in "${!nodes[@]}"; do printf '%s-%s (%s) on %s, ' "$SHIPLI_NAME" $((i + 1)) "${nodes[i]}" "${pve[i]}"; done | sed 's/, $//')
Per VM:     ${SHIPLI_VM_CORES:-4} cores, ${SHIPLI_VM_MEMORY:-8192} MB RAM, ${SHIPLI_VM_DISK:-60G} disk on $SHIPLI_STORAGE
Network:    $SHIPLI_BRIDGE${SHIPLI_VLAN:+, VLAN $SHIPLI_VLAN}, gateway $SHIPLI_GATEWAY/$SHIPLI_PREFIX, DNS $SHIPLI_DNS
API / ingress: $SHIPLI_API_VIP / $SHIPLI_INGRESS_IP
Interface:  https://$SHIPLI_HOST (admin $SHIPLI_ADMIN_EMAIL)
${notes:+$notes
}
Nothing answers on these IPs right now. Make sure that your router does not hand them out by DHCP." go "Install" change "Change the values") || choice=quit
      case $choice in go) break ;; quit) die "cancelled, nothing was created" ;; esac
    fi
    unset SHIPLI_MODE
    how=guided
    forget
  done
  save
}

# VMs eines abgebrochenen Installs löschen, um mit anderen Werten neu anzufangen. Nur was die Konfiguration nennt und
# auch so heisst
remove_vms() {
  local i list=() text=""
  for i in "${!nodes[@]}"; do
    [ "$(vm_name "${pve[i]}" "${vmids[i]}")" = "$SHIPLI_NAME-$((i + 1))" ] || continue
    list+=("$i"); text+="VM ${vmids[i]} $SHIPLI_NAME-$((i + 1)) on ${pve[i]}
"
  done
  [ ${#list[@]} -gt 0 ] || return 0
  yesno "To change the values, the VMs of the unfinished installation have to be deleted, with everything on them:

$text
Delete them?" 1 || die "cancelled, nothing was changed"
  for i in "${list[@]}"; do
    on_host "${pve[i]}" "${vmids[i]}" <<<'qm stop "$1" >/dev/null 2>&1; qm destroy "$1" --purge >/dev/null' || die "VM ${vmids[i]} on ${pve[i]} could not be deleted"
  done
}

save() {
  local v
  # umask vor der Umleitung, sonst wäre die Datei für alle lesbar
  (umask 077; {
   echo "# Shipli installation, written by install/proxmox.sh. Template and explanation: install/shipli.env.example"
   for v in SHIPLI_VERSION SHIPLI_IMAGE SHIPLI_NAME SHIPLI_NODES SHIPLI_PVE_HOSTS SHIPLI_VMIDS SHIPLI_PREFIX SHIPLI_GATEWAY SHIPLI_DNS SHIPLI_REPO \
     SHIPLI_API_VIP SHIPLI_INGRESS_IP SHIPLI_BRIDGE SHIPLI_VLAN SHIPLI_STORAGE SHIPLI_HOST SHIPLI_ADMIN_EMAIL SHIPLI_PUBLIC_IP \
     SHIPLI_DOMAIN SHIPLI_DOMAIN_SCHEME SHIPLI_HIDE_APP_URL SHIPLI_CONCURRENT_BUILDS SHIPLI_BLOCKED_DOMAINS SHIPLI_TRUSTED_IPS SHIPLI_SSH_KEY SHIPLI_VM_CORES SHIPLI_VM_MEMORY SHIPLI_VM_DISK \
     SHIPLI_BACKUP_TARGET SHIPLI_BACKUP_ENDPOINT SHIPLI_ALERT_URL SHIPLI_ISOLATION_EXTRA; do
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
  own_key
  { cat ~/.ssh/id_ed25519.pub; [ -n "${SHIPLI_SSH_KEY:-}" ] && echo "$SHIPLI_SSH_KEY"; true; } > "$state/ssh-keys"
  local i name have
  for i in "${!nodes[@]}"; do
    name=$SHIPLI_NAME-$((i + 1)) have=$(vm_name "${pve[i]}" "${vmids[i]}")
    if [ "$have" = "$name" ]; then echo "VM ${vmids[i]} $name already exists"; continue; fi
    [ -z "$have" ] || die "VM ID ${vmids[i]} already belongs to $have"
    ssh-keygen -q -R "${nodes[i]}" >/dev/null 2>&1 || true
    # 8>&- 9>&-: sonst erbt die gestartete VM die Sperren von alone und detached und hält sie, solange sie läuft
    "$src/infra/proxmox-vm.sh" "$(target "${pve[i]}")" "${vmids[i]}" "$name" "${nodes[i]}" "$state/ssh-keys" 8>&- 9>&-
  done
  [ -e "$HOME/shipli/current" ] || vm_notes "Shipli is being installed. Run \`shipli status\` on $(hostname) to see how far it is."
  for i in "${!nodes[@]}"; do
    echo "Waiting for ${nodes[i]} (SSH, cloud-init, system updates; up to 10 min) …"
    for _ in $(seq 1 100); do vssh "${nodes[i]}" 'cloud-init status --wait >/dev/null 2>&1; true' 2>/dev/null && continue 2; sleep 6; done
    die "VM ${nodes[i]} is not reachable over SSH after 10 min. Check bridge, VLAN and firewall. To enter other values, run the installer again and choose “Change the values”"
  done
  check_vms
}

# In den neuen VMs, bevor k3s hineinkommt: DNS, Internet, Verbindung untereinander, Platte
check_vms() {
  local i ip others found=""
  [ -z "${SHIPLI_SKIP_CHECKS:-}" ] || return 0
  echo "Checking network and disk of the VMs …"
  for i in "${!nodes[@]}"; do
    ip=${nodes[i]}
    ! vssh "$ip" systemctl is-active -q k3s || continue
    others=$(printf '%s\n' "${nodes[@]}" | grep -vxF "$ip" | paste -sd' ' - || true)
    # shellcheck disable=SC2086
    found+=$(vssh "$ip" bash -s -- $others < "$src/install/check-vm.sh" | sed "s|^\([A-Z]*\) |\1 $SHIPLI_NAME-$((i + 1)): |" \
      || echo "ERROR $SHIPLI_NAME-$((i + 1)): the check did not run, no SSH connection")$'\n'
  done
  show_problems "$found"
  [ "$(problems ERROR "$found")" = 0 ] || die "the VMs cannot work like this. Fix it and run the installer again; it continues here, or choose “Change the values” there (SHIPLI_SKIP_CHECKS=1 skips the checks)"
}

# etcd wartet auf jeden Schreibvorgang der Platte. Ist sie langsam, hilft nur noch weniger Last: ein Build aufs Mal
check_disks() {
  local ip rc slow=""
  for ip in "${nodes[@]}"; do
    vssh "$ip" systemctl is-active -q k3s && continue
    rc=0; "$src/infra/disk-check.sh" "$ip" || rc=$?
    [ $rc != 1 ] || slow+=" $ip"
  done
  [ -n "$slow" ] && [ -z "${SHIPLI_CONCURRENT_BUILDS:-}" ] || return 0
  if yesno "Slow disk on:$slow. Run only one build at a time (SHIPLI_CONCURRENT_BUILDS=1)? Recommended."; then
    SHIPLI_CONCURRENT_BUILDS=1
    save
    echo "SHIPLI_CONCURRENT_BUILDS=1 is set in $SHIPLI_ENV"
  fi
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
  step "3 of 4: storage, certificates and registry (5 to 10 min the first time)"
  for _ in $(seq 1 120); do
    k get crd clusterissuers.cert-manager.io ingressroutes.traefik.io >/dev/null 2>&1 && k get ns zot >/dev/null 2>&1 \
      && k get storageclass longhorn >/dev/null 2>&1 && break
    sleep 10
  done
  again k -n cert-manager rollout status deploy/cert-manager-webhook --timeout=600s >/dev/null
}

finish() {
  ln -sfn "$src" "$HOME/shipli/current"
  link_cli
  update_cron
  vm_notes "**[Open Shipli](https://$SHIPLI_HOST)**

Login, password and what is left to do: run \`shipli status\` on $(hostname)."
  login_note "Shipli: https://$SHIPLI_HOST  (login, password and what is left to do: shipli status)"
  echo "Shipli $SHIPLI_VERSION is running."
}

# --- Hintergrund und Stand ------------------------------------------------------------------------------------------

log=$state/install.log
# SHIPLI_BIN und SHIPLI_PROFILE nur für die Tests
bin=${SHIPLI_BIN:-/usr/local/bin} profile=${SHIPLI_PROFILE:-/etc/profile.d}
link_cli() {
  local to=$src/install/proxmox.sh
  [ ! -e "$HOME/shipli/current" ] || to=$HOME/shipli/current/install/proxmox.sh
  if [ -w "$bin" ]; then ln -sf "$to" "$bin/shipli"
  else mkdir -p ~/.local/bin && ln -sf "$to" ~/.local/bin/shipli; fi
}
# Jede Minute nachsehen, ob in der Oberfläche ein Update bestellt ist. Steht die Zeile schon da, bleibt sie, auch auskommentiert:
# so lässt sich das abschalten
update_cron() {
  local old rc=0 off="The update button in the interface stays off"
  command -v crontab >/dev/null || { echo "$off: cron is not installed here"; return 0; }
  old=$(LC_ALL=C crontab -l 2>&1) || rc=$?
  # nur „no crontab for …“ heisst leer, sonst ginge bei einem Fehler verloren, was schon drinsteht
  if [ $rc != 0 ]; then [[ $old = *"no crontab for"* ]] || { echo "$off: $old"; return 0; }; old=""; fi
  [[ $old != *"install/proxmox.sh check-update"* ]] || return 0
  { [ -z "$old" ] || echo "$old"
    echo "# Shipli: updates from the interface. To turn this off, put a # in front of the line; if you delete it, shipli update adds it again"
    printf '* * * * * SHIPLI_ENV=%q bash %q check-update >/dev/null 2>&1\n' "$SHIPLI_ENV" "$HOME/shipli/current/install/proxmox.sh"
  } | crontab - || echo "$off: crontab did not accept the new line"
}
step() { echo "$1" > "$state/step"; printf '\n== %s  %s\n' "$(date +%H:%M)" "$1"; }
# Notizen der VMs, in der Oberfläche von Proxmox zu sehen. Ersetzt nur leere und eigene (shipli-note), nie die des Users
vm_notes() {
  local i
  for i in "${!nodes[@]}"; do
    [ "$(vm_name "${pve[i]}" "${vmids[i]}" 2>/dev/null)" = "$SHIPLI_NAME-$((i + 1))" ] || continue
    on_host "${pve[i]}" "${vmids[i]}" "$1

<!-- shipli-note -->" <<'REMOTE' 2>/dev/null || true
old=$(qm config "$1" | grep '^description:')
if [ -z "$old" ] || grep -q shipli-note <<<"$old"; then qm set "$1" --description "$2" >/dev/null; fi
REMOTE
  done
}
# eine Zeile beim nächsten Login in der Shell des Hosts
login_note() {
  echo "$1" > "$state/login-note"
  [ -w "$profile" ] || return 0
  # shellcheck disable=SC2016
  printf '# Shipli (install/proxmox.sh)\ncase $- in *i*) [ ! -r "%s" ] || cat "%s" ;; esac\n' "$state/login-note" "$state/login-note" > "$profile/shipli.sh"
}
running() { [ -e "$state/lock" ] && ! flock -n "$state/lock" true; }

# Der lange Teil läuft losgelöst vom Fenster (setsid) weiter, hier läuft nur das Protokoll mit. $1: install oder add-node
detach() {
  local pid rc=0
  link_cli
  rm -f "$state/result"
  (umask 077; : > "$log")
  SHIPLI_DETACHED=1 SHIPLI_YES=1 setsid nohup bash "$src/install/proxmox.sh" "$1" >> "$log" 2>&1 < /dev/null &
  pid=$!
  echo
  echo "From here on it runs by itself. You can close this window: shipli status shows how far it is."
  trap 'echo; echo "It continues in the background. See: shipli status"; exit 130' INT
  tail -n +1 -f --pid="$pid" "$log" || true
  wait "$pid" || rc=$?
  trap - INT
  echo
  show_status
  return $rc
}
# im losgelösten Prozess: Sperre halten und am Schluss das Ergebnis festhalten
detached() {
  exec 9> "$state/lock"
  flock -n 9 || die "an installation is already running"
  alone || die "$busy"
  echo $$ > "$state/pid"
  echo "$1" > "$state/job"
  trap 'rc=$?; echo $rc > "$state/result"; [ $rc = 0 ] || stopped' EXIT
  login_note "Shipli is being installed, see: shipli status"
}
stopped() {
  login_note "The Shipli installation stopped, see: shipli status"
  [ -e "$HOME/shipli/current" ] || vm_notes "The Shipli installation stopped. Run \`shipli status\` on $(hostname)."
}

# Wie steht es: laufender oder abgebrochener Install, sonst Adresse, Login und was von aussen noch fehlt
show_status() {
  local good='✔' bad='✖' ready cert reason dns result=""
  [ ! -s "$state/result" ] || result=$(cat "$state/result")
  if running; then
    echo "Shipli is working on: $(cat "$state/step" 2>/dev/null)"
    echo "It runs without this window. Watch it with: shipli log"
    return 0
  elif [ -e "$log" ] && [ "$result" != 0 ]; then
    echo "$bad Stopped at: $(cat "$state/step" 2>/dev/null)"
    echo
    grep -v '^$' "$log" | tail -n 8 | sed 's/^/    /' || true
    echo
    echo "Continue with: shipli $(cat "$state/job" 2>/dev/null || echo install)    Everything: $log"
  fi
  [ -e "$HOME/shipli/current" ] || return 0
  cat <<EOF

  Shipli:     https://$SHIPLI_HOST
  Login:      ${SHIPLI_ADMIN_EMAIL:-}
  Password:   $(cat "$state/admin-password" 2>/dev/null)   (the initial one, change it under “Account”)

EOF
  if ready=$(k get nodes --no-headers 2>/dev/null); then
    ready=$(awk '$2 ~ /^Ready/' <<<"$ready" | wc -l | tr -d ' ')
    echo "  $([ "$ready" = ${#nodes[@]} ] && echo $good || echo $bad) $ready of ${#nodes[@]} VMs are running"
  else
    echo "  $bad The cluster does not answer. Is the VM $SHIPLI_NAME-1 (${nodes[0]}) running?"
    return 0
  fi
  cert=$(k -n shipli-system get certificate shipli -o 'jsonpath={.status.conditions[?(@.type=="Ready")].status}' 2>/dev/null) || cert=""
  if [ "$cert" = True ]; then echo "  $good HTTPS certificate"
  else
    echo "  $bad No HTTPS certificate yet. It follows by itself once both of these are right:"
    dns=$(check_dns "$SHIPLI_HOST" "$SHIPLI_PUBLIC_IP")
    if [ -z "$dns" ]; then echo "      $good DNS: $SHIPLI_HOST -> $SHIPLI_PUBLIC_IP"
    else echo "${dns//NOTE /      $bad }"; fi
    if [ "$SHIPLI_TRUSTED_IPS" = "[]" ]; then echo "      ? Router: forward TCP 80 and 443 to $SHIPLI_INGRESS_IP"
    else echo "      ? Proxy: SNI passthrough to $SHIPLI_INGRESS_IP, port 80 too (examples in $src/examples/)"; fi
    reason=$(k -n shipli-system get challenges.acme.cert-manager.io -o 'jsonpath={.items[0].status.reason}' 2>/dev/null) || reason=""
    [ -z "$reason" ] || echo "      Last answer: $reason"
    echo "      If both are right and it still fails, ask your provider whether you have a public IPv4 of your own (no CGNAT)."
  fi
  if [ -n "${SHIPLI_BACKUP_TARGET:-}" ]; then echo "  $good Backups go to $SHIPLI_BACKUP_TARGET"
  else echo "  ? Backups are off, see https://github.com/$REPO#backups"; fi
  cat <<EOF

  Next: log in, create your GitHub App under “New project” and invite friends under “Users”.
  Keep a copy of $state/ somewhere safe: without the data-key in there a backup cannot be read.
  Commands: shipli status | log | update | update-nodes | add-node | add-disk <GB> | restore
EOF
}

installed() { [ -f "$SHIPLI_ENV" ] || die "Shipli is not installed here ($SHIPLI_ENV is missing)"; load; }

! running || [[ $cmd = status || $cmd = log ]] || die "an installation is running, see: shipli status"
case $cmd in
  check-update) installed; alone 0 || exit 0; exec "$src/install/check-update.sh" ;;
  update-nodes | restore | add-node | add-disk) alone || die "$busy" ;;
esac
case $cmd in
  install)
    if [ -f "$SHIPLI_ENV" ]; then
      # eine von Hand geschriebene Konfiguration (eigener Cluster) soll der Installer nicht als seine nehmen
      grep -q '^SHIPLI_VMIDS=' "$SHIPLI_ENV" || die "$SHIPLI_ENV was not written by the installer (point SHIPLI_ENV to a new file)"
      # der Link current entsteht erst am Schluss (finish): vorher lassen sich falsche Werte noch ändern
      if [ -e "$HOME/shipli/current" ] || [ -n "${SHIPLI_YES:-}" ]; then choice=go
      else
        choice=$(menu "The last installation did not finish. Its settings are in $SHIPLI_ENV." go "Continue with these settings" change "Change the values") || choice=quit
      fi
      case $choice in
        go) echo "Found configuration $SHIPLI_ENV, continuing the installation" ;;
        change) version=$SHIPLI_VERSION; load; SHIPLI_VERSION=$version; remove_vms; forget; configure guided ;;
        quit) die "cancelled" ;;
      esac
    else configure; fi
    load
    [ -n "${SHIPLI_DETACHED:-}" ] || { detach install && exit; exit 1; }
    detached install
    step "1 of 4: virtual machines"
    create_vms
    check_disks
    step "2 of 4: Kubernetes"
    install_k3s
    step "4 of 4: Shipli"
    SHIPLI_ROLLOUT_TIMEOUT=900s "$src/infra/rollout.sh" "$SHIPLI_IMAGE"
    finish
    ;;
  status) installed; show_status ;;
  log)
    installed
    [ -e "$log" ] || die "there is no log yet"
    if running; then tail -n +1 -f --pid="$(cat "$state/pid")" "$log" || true; echo; show_status
    else cat "$log"; fi
    ;;
  update)
    # die Konfiguration nennt noch die alte Version
    new=$SHIPLI_VERSION
    load
    SHIPLI_VERSION=$new SHIPLI_IMAGE=ghcr.io/$REPO:$new
    # zuerst das Image: gibt es das noch nicht, bleibt alles, wie es ist
    image=$(pin "$SHIPLI_IMAGE")
    # sichert vorher und geht bei einem Fehler selbst zurück; dann bleibt auch die Konfiguration bei der alten Version
    rc=0; "$src/infra/update-shipli.sh" "$image" || rc=$?
    [ $rc = 0 ] || [ $rc = 3 ] || exit $rc
    save
    ln -sfn "$src" "$HOME/shipli/current"
    update_cron
    "$src/infra/update-nodes.sh" --check || true
    exit $rc
    ;;
  update-nodes)
    exec "$src/infra/update-nodes.sh"
    ;;
  restore) exec "$src/install/restore.sh" "${@:2}" ;;
  add-node)
    load
    case ${#nodes[@]} in
      1)
        ask_hosts 2 3
        ask_ips 2 3
        check_ips "${nodes[@]:1}"
        preflight 2 || die "cancelled, run shipli add-node again to enter other values"
        SHIPLI_NODES=${nodes[*]} SHIPLI_PVE_HOSTS=${pve[*]} SHIPLI_VMIDS=${vmids[*]}
        save
        load ;;
      3) echo "The configuration already lists 3 nodes, continuing where it stopped" ;;
      *) die "only works from 1 to 3 nodes (now ${#nodes[@]})" ;;
    esac
    [ -n "${SHIPLI_DETACHED:-}" ] || { detach add-node && exit; exit 1; }
    detached add-node
    step "1 of 4: virtual machines"
    create_vms
    check_disks
    step "2 of 4: Kubernetes"
    install_k3s
    step "4 of 4: copies of the database and the volumes"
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
    finish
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
  *) die "unknown command $cmd (install, status, log, update, update-nodes, add-node, add-disk, restore)" ;;
esac
