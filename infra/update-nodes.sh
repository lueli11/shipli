#!/usr/bin/env bash
# Bringt k3s auf die Version aus k3s-node.sh und spielt die Ubuntu-Updates ein, eine Node nach der anderen: prüfen,
# etcd-Snapshot, Pods wegziehen, Pakete, k3s, Neustart (nur wenn Ubuntu ihn verlangt), warten, bis alles wieder gesund ist.
# Mit einer VM gibt es kein Ausweichen, dann ist alles kurz weg.
# Aufruf: infra/update-nodes.sh           (von `shipli update-nodes`; braucht nur SSH zu den Nodes und kubectl)
#         infra/update-nodes.sh --check   sagt nur, ob etwas veraltet ist
# Wiederholbar: was fertig ist, wird übersprungen. Auf der Node, an der gerade gearbeitet wird, liegt solange $marker.
set -euo pipefail
cd "$(dirname "$0")"
. ./env.sh
. ./cluster.sh
K3S=$(sed -n 's/^K3S_VERSION=//p' k3s-node.sh)
marker=/var/lib/shipli-updating
count=${#nodes[@]}
die() { echo "Error: $*" >&2; exit 1; }

# older v1.36.6+k3s1 v1.36.8+k3s1: ist die erste Version älter? (sort -V gibt es auf dem Mac nicht überall)
older() {
  local i a b
  read -ra a <<<"${1//[^0-9]/ }"; read -ra b <<<"${2//[^0-9]/ }"
  for i in 0 1 2 3 4; do
    [ "${a[i]:-0}" -lt "${b[i]:-0}" ] && return 0
    [ "${a[i]:-0}" -gt "${b[i]:-0}" ] && return 1
  done
  return 1
}

# --- Zustand ---------------------------------------------------------------------------------------------------------

# eine Zeile pro Node: Name|Ready|cordoned|Version des laufenden kubelet|Boot-ID|stimmberechtigt in etcd
node_lines() {
  k get nodes -o 'jsonpath={range .items[*]}{.metadata.name}|{.status.conditions[?(@.type=="Ready")].status}|{.spec.unschedulable}|{.status.nodeInfo.kubeletVersion}|{.status.nodeInfo.bootID}|{.status.conditions[?(@.type=="EtcdIsVoter")].status}{"\n"}{end}' </dev/null
}
# was nur die Node selbst weiss: Name|k3s auf der Platte|k3s läuft|angefangen|Neustart nötig|offene Pakete|MB frei|MB frei in /boot
# mit refresh vorher die Paketlisten holen (apt-daily hält manchmal gerade die Sperre, darum mehrmals)
probe() {
  vssh "$1" bash -s -- "${2:-}" <<'REMOTE'
if [ "$1" = refresh ]; then
  for i in 1 2 3 4 5 6; do sudo apt-get update -qq >/dev/null 2>&1 && break; [ "$i" = 6 ] && { echo "apt-get update fails" >&2; exit 1; }; sleep 10; done
fi
yes() { if "$@" >/dev/null 2>&1; then echo 1; else echo 0; fi; }
free() { df -BM --output=avail "$1" | tail -1 | tr -dc 0-9; }
printf '%s|%s|%s|%s|%s|%s|%s|%s\n' "$(hostname | tr A-Z a-z)" "$(k3s --version | awk 'NR==1{print $3}')" \
  "$(yes systemctl is-active -q k3s)" "$(yes test -e /var/lib/shipli-updating)" "$(yes test -e /var/run/reboot-required)" \
  "$(apt-get -s -o Debug::NoLocking=1 --with-new-pkgs upgrade 2>/dev/null | grep -c '^Inst ')" "$(free /var/lib/rancher)" "$(free /boot)"
REMOTE
}
# Volumes mit einem Problem: eingehängt, aber nicht mit allen Kopien, oder ganz ausgefallen. Abgelöste haben keinen Zustand
bad_volumes() {
  k -n longhorn-system get volumes.longhorn.io -o 'jsonpath={range .items[*]}{.metadata.name}|{.status.state}|{.status.robustness}|{.status.kubernetesStatus.namespace}/{.status.kubernetesStatus.pvcName}{"\n"}{end}' </dev/null \
    | awk -F'|' '$3=="faulted" || ($2=="attached" && $3!="healthy"){print "volume " $1 " (" $4 ") is " $3}'
}
# Volumes, deren einzige gute Kopie auf Node $1 liegt. Longhorn lässt die Node dann nicht leeren (node-drain-policy)
only_copy() {
  k -n longhorn-system get replicas.longhorn.io -o 'jsonpath={range .items[*]}{.spec.volumeName}|{.spec.nodeID}|{.spec.healthyAt}|{.spec.failedAt}{"\n"}{end}' </dev/null \
    | awk -F'|' -v n="$1" '$2==n && ($3!="" || $4!=""){here[$1]=1} $2!=n && $3!="" && $4==""{away[$1]=1} END{for (v in here) if (!(v in away)) print v}' | sort
}
# Datenbanken, denen eine Instanz fehlt: Namespace/Name|Instanzen|bereit
bad_databases() {
  k get clusters.postgresql.cnpg.io -A -o 'jsonpath={range .items[*]}{.metadata.namespace}/{.metadata.name}|{.spec.instances}|{.status.readyInstances}{"\n"}{end}' </dev/null \
    | awk -F'|' '$2+0 != $3+0'
}
# Workloads, die zum Cluster selbst gehören; die Apps der User können auch von sich aus kaputt sein
bad_system() {
  local own='^(kube-system|cert-manager|longhorn-system|cnpg-system|zot|shipli-system)/'
  k get deploy -A -o 'jsonpath={range .items[*]}{.metadata.namespace}/{.metadata.name}|{.spec.replicas}|{.status.availableReplicas}{"\n"}{end}' </dev/null \
    | awk -F'|' -v own="$own" '$1 ~ own && $3+0 < $2+0 {print "deployment " $1 ": " $3+0 " of " $2 " pods available"}' || return 1
  k get ds -A -o 'jsonpath={range .items[*]}{.metadata.namespace}/{.metadata.name}|{.status.desiredNumberScheduled}|{.status.numberAvailable}{"\n"}{end}' </dev/null \
    | awk -F'|' -v own="$own" '$1 ~ own && $3+0 < $2+0 {print "daemonset " $1 ": " $3+0 " of " $2 " pods available"}'
}

# Alles, was gegen Weitermachen spricht, eine Zeile pro Problem; leer = gesund. Mit "<Node> <IP>" ist diese Node
# ausgenommen: an ihr wurde schon gearbeitet, sie darf weg sein, und ihre Kopien der Volumes dürfen fehlen
problems() {
  local without=${1:-} ip lines dbs
  lines=$(node_lines 2>/dev/null) && [ -n "$lines" ] || { echo "the Kubernetes API does not answer"; return 0; }
  [ "$(grep -c . <<<"$lines")" -ge "$count" ] || echo "not all $count nodes are in the cluster"
  awk -F'|' -v w="$without" '$1!=w && $2!="True"{print "node " $1 " is not ready"} $1!=w && $6=="False"{print "node " $1 " has no vote in etcd"}' <<<"$lines"
  for ip in "${nodes[@]}"; do
    [ "$ip" = "${2:-}" ] || [ "$(vssh "$ip" sudo k3s kubectl get --raw /readyz/etcd </dev/null 2>/dev/null)" = ok ] || echo "etcd does not answer on $ip"
  done
  if [ -n "$without" ]; then bad_volumes 2>/dev/null | grep 'faulted$' || true; return 0; fi
  bad_volumes 2>/dev/null || echo "the Longhorn volumes cannot be read"
  if dbs=$(bad_databases 2>/dev/null); then
    [ -z "$dbs" ] || awk -F'|' -v skip=" $broken " 'index(skip, " " $1 " ")==0{print "database " $1 ": " $3+0 " of " $2 " instances ready"}' <<<"$dbs"
  else echo "the databases cannot be read"; fi
  bad_system 2>/dev/null || echo "the workloads cannot be read"
  answers || echo "the interface answers $ui (expected 200), zot $zot (expected 401)"
}
# War eine Instanz vorher Primary, wartet sie nach pg_rewind auf einen Stand knapp nach dem Anfang eines neuen WAL-Segments.
# Schreibt niemand in die Datenbank, kommt der nie, und sie nimmt keine Verbindung an (landingpage-db-2, 30.12.2026, über
# 15 min). Darum schreibt hier der Primary einen Eintrag ohne Daten, wie ihn Postgres unter Last selbst alle 15 s schreibt
wake_replicas() {
  local db ns pod
  for db in $(bad_databases | awk -F'|' '$2>1 && $3>0{print $1}'); do
    ns=${db%%/*}
    pod=$(k -n "$ns" get pod -l "cnpg.io/cluster=${db#*/},cnpg.io/instanceRole=primary" -o name </dev/null | head -1)
    [ -z "$pod" ] || k -n "$ns" exec "$pod" -c postgres -- psql -tAc 'SELECT pg_log_standby_snapshot()' </dev/null || true
  done
}
# wait_healthy <Sekunden> [Node IP]: bis problems nichts mehr meldet; was übrig bleibt, steht in trouble
wait_healthy() {
  local i tries=$(($1 / 10)) end=$((SECONDS + $1)) last=""; shift
  for ((i = 0; ; i++)); do
    trouble=$(problems "$@")
    [ -n "$trouble" ] || return 0
    [ "$i" -lt "$tries" ] && [ $SECONDS -lt $end ] || return 1
    [ "$trouble" = "$last" ] || sed 's/^/  waiting: /' <<<"$trouble"
    last=$trouble
    ! grep -q '^database ' <<<"$trouble" || wake_replicas >/dev/null 2>&1 || true
    sleep 10
  done
}

# --- Schritte auf einer Node (ip und name gelten für die, die gerade dran ist) ----------------------------------------

# Builds und Deploys überleben ein Verschieben nicht. Ein hängender Build-Pod kann ab Kubernetes 1.36.7 auch den neuen
# kubelet am Start hindern (User-Namespace mit ungültigem ID-Bereich, Urgent Upgrade Note), auch darum keiner beim Update
wait_builds() {
  local i n jobs
  for ((i = 0; ; i++)); do
    n=$(running </dev/null 2>/dev/null || true)
    jobs=$(k -n shipli-builds get jobs -o 'jsonpath={range .items[*]}{.status.active}{"\n"}{end}' </dev/null 2>/dev/null || echo unknown)
    [ "$n" = 0 ] && ! grep -q '[1-9u]' <<<"$jobs" && return 0
    [ "$i" = 0 ] && echo "Waiting for running builds, at most 20 min …"
    [ "$i" -lt 120 ] || die "builds are still running after 20 min, $name was not touched"
    sleep 10
  done
}
# Datenbanken mit nur einer Instanz: CloudNativePG kann dort nicht umschalten und sperrt das Leeren der Node ganz (PDB).
# Den Pod löschen genügt: der Operator legt ihn auf einer anderen Node neu an, und das Longhorn-Volume zieht mit
move_single_databases() {
  local single pods p ns pod db
  single=" $(k get clusters.postgresql.cnpg.io -A -o 'jsonpath={range .items[*]}{.metadata.namespace}/{.metadata.name}|{.spec.instances}{"\n"}{end}' </dev/null | awk -F'|' '$2==1{printf "%s ", $1}')"
  pods=$(k get pod -A -l cnpg.io/instanceRole=primary --field-selector "spec.nodeName=$name" \
    -o 'jsonpath={range .items[*]}{.metadata.namespace}|{.metadata.name}|{.metadata.labels.cnpg\.io/cluster}{"\n"}{end}' </dev/null)
  for p in $pods; do
    IFS='|' read -r ns pod db <<<"$p"
    case $single in *" $ns/$db "*) ;; *) continue ;; esac
    echo "  database $ns/$db has one instance and restarts on another node"
    # Postgres wartet bis 180 s auf offene Verbindungen
    k -n "$ns" delete pod "$pod" --timeout=300s </dev/null >/dev/null
  done
}
drain() { k drain "$name" --ignore-daemonsets --delete-emptydir-data --timeout=900s </dev/null; }
# eine VM: Pods mit Volume vor dem Neustart sauber beenden, sonst zieht Longhorn ihnen die Platte unter den Füssen weg.
# Wegen des cordon warten die neuen Pods, bis die Node zurück ist. Dazu alle Apps und die Oberfläche: solange sie Verbindungen
# offen halten, wartet Postgres drei Minuten, bevor es aufhört (VM-Test 28.12.2026), und weg sind sie ohnehin
stop_storage_pods() {
  local pods p
  pods=$(k get pod -A --field-selector status.phase=Running -o 'jsonpath={range .items[*]}{.metadata.namespace}|{.metadata.name}|{.spec.volumes[*].persistentVolumeClaim.claimName}{"\n"}{end}' </dev/null | awk -F'|' '$3!="" || $1=="shipli-system" || $1 ~ /^shipli-u-/{print $1 "|" $2}')
  for p in $pods; do k -n "${p%%|*}" delete pod "${p#*|}" --wait=false </dev/null >/dev/null; done
  for _ in $(seq 1 30); do
    p=$(k -n longhorn-system get volumes.longhorn.io -o 'jsonpath={range .items[*]}{.status.state}{"\n"}{end}' </dev/null) && ! grep -qE '^(attached|detaching)$' <<<"$p" && return 0
    sleep 10
  done
  echo "  some volumes are still attached after 5 min, restarting anyway (they recover by themselves)" >&2
}
# upgrade --with-new-pkgs: auch neue Kernel (eigenes Paket), aber nie etwas entfernen, was jemand installiert hat
apt_upgrade() {
  vssh "$ip" bash -s <<'REMOTE'
set -euo pipefail
# Ausgabe nur bei einem Fehler: needrestart schreibt sonst seitenlang, was es alles neu startet
apt() {
  local out
  out=$(sudo DEBIAN_FRONTEND=noninteractive NEEDRESTART_MODE=a apt-get -y -qq -o DPkg::Lock::Timeout=600 -o Dpkg::Options::=--force-confdef -o Dpkg::Options::=--force-confold "$@" 2>&1) \
    || { tail -n 15 <<<"$out" >&2; return 1; }
}
# ein abgebrochener Lauf lässt Pakete halb eingerichtet zurück
sudo DEBIAN_FRONTEND=noninteractive dpkg --force-confdef --force-confold --configure -a >/dev/null
apt --with-new-pkgs upgrade
# alte Kernel, sonst läuft /boot voll
apt autoremove
sudo apt-get clean
REMOTE
}
# Konfiguration und Daten bleiben, der Installer tauscht nur Programm und Unit. FORCE_RESTART: brach der letzte Lauf
# zwischen Austausch und Neustart ab, hielte er sonst alles für fertig
k3s_upgrade() {
  vssh "$ip" bash -s -- "$K3S" <<'REMOTE'
set -euo pipefail
f=$(mktemp)
trap 'rm -f "$f"' EXIT
curl -fsSL -o "$f" https://get.k3s.io
sudo INSTALL_K3S_VERSION="$1" INSTALL_K3S_FORCE_RESTART=true timeout 900 sh "$f" server
REMOTE
}
boot_id() { vssh "$ip" cat /proc/sys/kernel/random/boot_id </dev/null 2>/dev/null || true; }
restart_node() {
  local before now
  before=$(boot_id)
  [ -n "$before" ] || die "$name does not answer over SSH"
  vssh "$ip" sudo systemctl reboot </dev/null >/dev/null 2>&1 || true
  for _ in $(seq 1 120); do
    sleep 5
    now=$(boot_id)
    [ -n "$now" ] && [ "$now" != "$before" ] && return 0
  done
  die "$name did not come back within 10 min after the restart. Look at the console of the VM ($ip)"
}
# Gleich nach einem Neustart meldet die API noch den alten Zustand: Boot-ID und Version müssen vom neuen kubelet stammen
wait_node() {
  local boot ready ver id
  for _ in $(seq 1 60); do
    boot=$(boot_id)
    IFS='|' read -r _ ready _ ver id _ <<<"$(node_lines 2>/dev/null | grep "^$name|" || true)"
    [ -n "$boot" ] && [ "$boot" = "$id" ] && [ "$ready" = True ] && ! older "$ver" "$K3S" && return 0
    sleep 10
  done
  return 1
}

# Bleibt das Skript stehen, soll keine Node gesperrt liegen bleiben. Der Marker bleibt: der nächste Lauf macht hier weiter
cordoned="" busy=""
cleanup() {
  local rc=$?
  trap - EXIT; trap '' INT TERM HUP
  [ $rc != 0 ] && [ -n "$busy" ] || exit $rc
  if [ -n "$cordoned" ]; then
    for i in 1 2 3; do
      k uncordon "$name" </dev/null >/dev/null 2>&1 && { cordoned=""; break; }
      [ "$i" = 3 ] || sleep 10
    done
  fi
  {
    echo "Stopped while updating $name ($ip)."
    [ -z "$cordoned" ] || echo "$name is still closed for new pods. Once the Kubernetes API answers again: ssh ubuntu@$first sudo k3s kubectl uncordon $name"
    echo "Once the problem is solved, run shipli update-nodes again: it continues with $name."
  } >&2
  exit $rc
}

update_node() {
  local i=$1 line ready closed out restart fresh=1
  ip=${nodes[i]} name=${names[i]}
  # die API der Node selbst ist während des Updates weg, darum über die nächste
  [ "$count" = 1 ] || first=${nodes[$(((i + 1) % count))]}
  # frisch lesen: seit der Übersicht am Anfang können Stunden vergangen sein
  line=$(node_lines 2>/dev/null | grep "^$name|" || true)
  IFS='|' read -r _ ready closed _ <<<"$line"
  # angefangen und noch nicht zurück: dann gilt die Prüfung nur für die anderen
  [ "${marked[i]}" = 1 ] && { [ "$ready" != True ] || [ "$closed" = true ]; } && fresh=0

  echo
  echo "== $name ($ip): $(describe "$i")"
  [ "$closed" != true ] || { cordoned=1; busy=1; }
  if [ "${todo[i]}" = 1 ]; then
    if [ $fresh = 1 ]; then
      # nach einem Abbruch holen die Volumes vielleicht noch auf, sonst muss es gleich stimmen
      wait_healthy "$([ "${marked[i]}" = 1 ] && echo 3600 || echo 60)" || die "the cluster is not healthy, $name was not touched:
$trouble"
      wait_builds
    elif [ "$count" -gt 1 ]; then
      wait_healthy 60 "$name" "$ip" || die "the other nodes are not healthy:
$trouble"
      wait_builds
    fi
    if [ "$count" -gt 1 ]; then
      # abgelöste Volumes kopiert Longhorn von sich aus nach (offlineReplicaRebuilding), nach add-node dauert das ein paar Minuten
      for t in $(seq 0 60); do
        out=$(only_copy "$name")
        [ -n "$out" ] || break
        [ "$t" != 0 ] || echo "Waiting until Longhorn has copied these volumes to another node (up to 15 min):
$out"
        [ "$t" = 60 ] || sleep 15
      done
      [ -z "$out" ] || die "$name has the only good copy of these volumes, so it cannot be emptied:
$out
Look at them in Longhorn: kubectl -n longhorn-system get replicas.longhorn.io"
    fi
    # auf einer anderen Node, damit er eine kaputte überlebt. Läuft k3s auf der einzigen VM nicht, gibt es den vom ersten Anlauf
    if [ "$count" -gt 1 ] || [ $fresh = 1 ] || [ "$ready" = True ]; then
      echo "Taking an etcd snapshot on $first"
      etcd_snapshot "$first" || die "the etcd snapshot failed, $name was not touched"
    fi
    busy=1
    vssh "$ip" sudo touch "$marker" </dev/null
    if [ "$count" -gt 1 ]; then
      cordoned=1
      k cordon "$name" </dev/null >/dev/null
      if [ "$ready" = True ]; then
        echo "Moving the pods to the other nodes (up to 15 min)"
        move_single_databases
        out=$(drain 2>&1) || die "$name could not be emptied:
$(tail -n 15 <<<"$out")"
      fi
    fi
    echo "Installing Ubuntu updates"
    apt_upgrade || die "the Ubuntu updates failed on $name"
    if [ "${k3s_old[i]}" = 1 ]; then
      echo "Installing k3s $K3S"
      # der erste Start darf scheitern (langsame Platte, systemd versucht es weiter), das Programm muss aber da sein
      out=$(k3s_upgrade 2>&1) || [ "$(vssh "$ip" k3s --version </dev/null 2>/dev/null | awk 'NR==1{print $3}')" = "$K3S" ] || die "k3s could not be installed on $name:
$(tail -n 15 <<<"$out")"
    fi
    restart=$(vssh "$ip" 'test -e /var/run/reboot-required && echo 1 || echo 0' </dev/null) || die "$name does not answer over SSH"
    if [ "$restart" = 1 ]; then
      if [ "$count" = 1 ]; then
        wait_node || die "k3s does not come up on $name (ssh ubuntu@$ip sudo journalctl -u k3s -n 50)"
        echo "Stopping apps and databases"
        cordoned=1
        k cordon "$name" </dev/null >/dev/null
        stop_storage_pods
      fi
      echo "Restarting $name"
      restart_node
    else
      # Ein Update von systemd startet networkd neu, und das wirft fremde Adressen von der Karte, auch die von kube-vip
      wait_node && k -n kube-system delete pod -l app.kubernetes.io/name=kube-vip-ds --field-selector "spec.nodeName=$name" </dev/null >/dev/null || true
    fi
  fi

  busy=1
  echo "Waiting for $name and for all volumes and databases to be healthy again (up to 1 h)"
  wait_node || die "$name does not become ready (ssh ubuntu@$ip sudo journalctl -u k3s -n 50)"
  k uncordon "$name" </dev/null >/dev/null
  cordoned=""
  sleep 10   # Longhorn und CloudNativePG brauchen einen Moment, bis sie den neuen Zustand melden
  wait_healthy 3600 || die "$name is updated and in use again, but the cluster is not healthy after 1 h:
$trouble"
  vssh "$ip" sudo rm -f "$marker" </dev/null
  busy=""
  echo "$name is up to date"
}

# --- Ablauf ----------------------------------------------------------------------------------------------------------

# was an Node Nummer $1 zu tun ist, für Menschen
describe() {
  local i=$1 s=""
  [ "${k3s_old[i]}" = 0 ] || s+=", k3s ${versions[i]:-?} -> $K3S"
  [ "${packages[i]}" = 0 ] || s+=", ${packages[i]} Ubuntu package(s)"
  [ "${reboot[i]}" = 0 ] || s+=", restart required by Ubuntu"
  [ -n "$s" ] || { [ "${marked[i]}" = 1 ] && s=", finish the last update"; }
  s=${s#, }; echo "${s:-up to date}"
}

names=() versions=() k3s_old=() marked=() reboot=() packages=() todo=()
# liest alle Nodes ein; bricht ab, wenn eine Voraussetzung fehlt, bevor irgendetwas geändert ist
survey() {
  local i lines line p disk active root boot closed cur a b
  # antwortet die erste Node nicht, weil sie mitten im Update steckt, die anderen fragen
  for i in "${!nodes[@]}"; do first=${nodes[i]}; lines=$(node_lines 2>/dev/null) && [ -n "$lines" ] && break; lines=""; done
  for i in "${!nodes[@]}"; do
    p=$(probe "${nodes[i]}" "${1:-}") || die "${nodes[i]} cannot be checked over SSH, nothing was changed"
    IFS='|' read -r names[i] disk active marked[i] reboot[i] packages[i] root boot <<<"$p"
    line=$(grep "^${names[i]}|" <<<"$lines" || true)
    IFS='|' read -r _ _ closed cur _ _ <<<"$line"
    versions[i]=${cur:-$disk}
    [ -n "${versions[i]}" ] || die "k3s is not installed on ${nodes[i]} (finish shipli install or shipli add-node first)"
    k3s_old[i]=0
    if older "${versions[i]}" "$K3S" || [ "$active" = 0 ]; then k3s_old[i]=1; fi
    todo[i]=0
    [ "${k3s_old[i]}${reboot[i]}" = 00 ] && [ "${packages[i]}" = 0 ] || todo[i]=1
    [ -n "${1:-}" ] || continue
    if [ "${marked[i]}" = 0 ]; then
      [ -n "$line" ] && [ "$active" = 1 ] || die "k3s does not run on ${names[i]} (${nodes[i]}), nothing was changed. Look at: ssh ubuntu@${nodes[i]} sudo journalctl -u k3s -n 50"
      [ "$closed" != true ] || die "${names[i]} is cordoned, and not by this command. Nothing was changed. If that is no longer needed: kubectl uncordon ${names[i]}"
    fi
    # k3s nur vorwärts und nie über eine Minor-Version hinweg (Kubernetes unterstützt beides nicht)
    if older "$K3S" "${versions[i]}"; then
      [ "$active" = 1 ] || die "k3s ${versions[i]} on ${names[i]} is newer than $K3S and does not run. This command never goes back to an older version"
      echo "${names[i]} runs k3s ${versions[i]}, newer than $K3S: k3s stays as it is"
    fi
    read -ra a <<<"${versions[i]//[^0-9]/ }"; read -ra b <<<"${K3S//[^0-9]/ }"
    ! older "${versions[i]}" "$K3S" || { [ "${a[0]}" = "${b[0]}" ] && [ $((b[1] - a[1])) -le 1 ]; } \
      || die "${names[i]} runs k3s ${versions[i]}. From there to $K3S is more than one minor version, k3s must not skip any. Nothing was changed. Update to v${a[0]}.$((a[1] + 1)) by hand first: https://docs.k3s.io/upgrades/manual"
    [ "${todo[i]}" = 0 ] || { [ "$root" -ge 5120 ] && [ "$boot" -ge 200 ]; } \
      || die "not enough space on ${names[i]}: $root MB free (5120 needed), $boot MB in /boot (200 needed). Nothing was changed"
  done
}

broken=""
if [ "${1:-}" = --check ]; then
  survey
  out=""
  for i in "${!nodes[@]}"; do [ "${todo[i]}${marked[i]}" = 00 ] || out+="  ${names[i]}: $(describe "$i")"$'\n'; done
  [ -n "$out" ] || { echo "The nodes are up to date (k3s $K3S)"; exit 0; }
  printf '\nThe nodes are out of date:\n%sUpdate them with: shipli update-nodes\n' "$out"
  if [ "$count" = 1 ]; then echo "With one VM the interface and all apps are offline for a few minutes meanwhile."
  else echo "One node at a time, the others take over. Apps and databases with a single pod restart once or more."; fi
  exit 0
fi

echo "Checking ${nodes[*]} …"
survey refresh
# angefangene zuerst
order=()
for i in "${!nodes[@]}"; do [ "${marked[i]}" = 0 ] || order+=("$i"); done
for i in "${!nodes[@]}"; do [ "${marked[i]}" = 0 ] && [ "${todo[i]}" = 1 ] && order+=("$i"); done
[ ${#order[@]} -gt 0 ] || { echo "All nodes are up to date (k3s $K3S)"; exit 0; }
for i in "${order[@]}"; do echo "  ${names[i]}: $(describe "$i")"; done

# Eine kaputte Datenbank eines Users mit nur einer Instanz soll die Updates nicht für immer aufhalten: sie ist schon weg
for db in $(bad_databases 2>/dev/null | awk -F'|' '$2==1 && $1 ~ /^shipli-u-/{print $1}' || true); do
  broken+="$db "
  echo "Note: database $db does not run already now, not waiting for it"
done
broken=${broken% }

if [ "$count" = 1 ] && [ -z "${SHIPLI_YES:-}" ]; then
  echo "This cluster has one VM: the interface and all apps are offline for a few minutes during the update."
  read -rp "Continue? [y/n]: " answer || answer=n
  [[ $answer = [jJyY]* ]] || die "cancelled, nothing was changed"
fi

ip="" name=""
trap cleanup EXIT
trap 'exit 130' INT TERM HUP
for i in "${order[@]}"; do update_node "$i"; done
echo
echo "All nodes are up to date (k3s $K3S)"
