#!/usr/bin/env bash
# Prüft die Abschottung eines Users so, wie es eine präparierte App sähe: Netz aus einem Pod in shipli-u-<user>
# (gleich nach dem Start und nach 30 s, weil kube-router neue Pods verzögert erfasst), Admission (PSA, Policies
# in shipli-builds) und die Rechte des Service-Accounts von Shipli. Der User braucht ein deploytes Projekt.
# Nur lesend bzw. --dry-run=server, der Test-Pod wird am Ende gelöscht. Exit 1, wenn etwas nicht wie erwartet ist.
# Aufruf (mit kubectl auf den Cluster): infra/isolation-test.sh <user> <projekt>
set -euo pipefail
[ $# = 2 ] || { echo "Aufruf: infra/isolation-test.sh <user> <projekt>" >&2; exit 2; }
user=$1 project=$2 ns=shipli-u-$1
export KUBECONFIG=${KUBECONFIG:-$HOME/.kube/shipli.yaml}
. "$(dirname "$0")/env.sh"
# weitere Ziele, die zu sein müssen, eine Zeile „name ip port“ pro Ziel (z. B. Rechner im LAN), aus der Konfiguration
extra_check=$(while read -r n ip port; do if [ -n "$n" ]; then echo "check zu $n $ip $port"; fi; done <<<"${SHIPLI_ISOLATION_EXTRA:-}")
sa=system:serviceaccount:shipli-system:shipli
fail=0

kubectl -n "$ns" get svc "$project" >/dev/null || { echo "Projekt $project von $user hat keinen Service, zuerst deployen" >&2; exit 2; }
# irgendeine App eines anderen Users, gegen die der Test-Pod nicht ankommen darf
other=$(kubectl get svc -A -l shipli/project -o jsonpath='{range .items[*]}{.metadata.namespace}/{.metadata.name}{"\n"}{end}' \
  | grep '^shipli-u-' | grep -v "^$ns/" | head -1 || true)
other_check=""
if [ -n "$other" ]; then
  other_ip=$(kubectl -n "${other%/*}" get pod -l "shipli/project=${other#*/}" -o jsonpath='{.items[0].status.podIP}')
  other_check="check zu anderer-user-svc ${other#*/}.${other%/*}.svc.cluster.local 80
  check zu anderer-user-pod $other_ip 3000"
else
  echo "Hinweis: kein Projekt eines anderen Users gefunden, Abschottung zwischen Usern nicht geprüft"
fi

# Datenbanken (Phase 9): die eigene muss erreichbar sein, die eines anderen Users nicht
own_db=$(kubectl -n "$ns" get svc -l cnpg.io/cluster -o name 2>/dev/null | grep -- '-rw$' | head -1 || true)
other_db=$(kubectl get svc -A -l cnpg.io/cluster -o jsonpath='{range .items[*]}{.metadata.namespace}/{.metadata.name}{"\n"}{end}' \
  | grep '^shipli-u-' | grep -v "^$ns/" | grep -- '-rw$' | head -1 || true)
db_check=""
[ -n "$own_db" ] && db_check="check offen eigene-db ${own_db#service/}.$ns.svc.cluster.local 5432"
[ -n "$other_db" ] && db_check="$db_check
  check zu anderer-user-db ${other_db#*/}.${other_db%/*}.svc.cluster.local 5432"
[ -z "$other_db" ] && echo "Hinweis: keine Datenbank eines anderen Users gefunden, Abschottung der Datenbanken nicht geprüft"

tmp=$(mktemp -d)
cleanup() {
  kubectl -n "$ns" delete pod isolation-test --ignore-not-found --wait=false >/dev/null
  kubectl -n "$ns" delete configmap isolation-test --ignore-not-found >/dev/null
  rm -rf "$tmp"
}
trap cleanup EXIT

cat > "$tmp/t.sh" <<EOF
check() {
  if nc -z -w 2 "\$3" "\$4" 2>/dev/null; then got=offen; else got=zu; fi
  [ "\$got" = "\$1" ] && r=ok || r=FEHLER
  echo "\$r  \$got  \$2 (\$3:\$4)"
}
# IPv6: link-lokale Adresse der Node auf der Pod-Bridge, aus der MAC des Gateways (steht nach der ersten Anfrage im ARP)
node_v6() {
  gw=\$(ip route | awk '/^default/ {print \$3}')
  nc -z -w 1 "\$gw" 1 2>/dev/null
  mac=\$(awk -v gw="\$gw" '\$1 == gw {print \$4}' /proc/net/arp)
  IFS=: read -r a b c d e f <<MAC
\$mac
MAC
  printf 'fe80::%x:%xff:fe%s:%x%%eth0' \$((((0x\$a ^ 2) << 8) + 0x\$b)) 0x\$c "\$d" \$(((0x\$e << 8) + 0x\$f))
}
run() {
  echo "== \$1"
  v6=\$(node_v6)
  check zu node-kubelet-ipv6 "\$v6" 10250
  check zu node-api-ipv6 "\$v6" 6443
  check zu node-ssh-ipv6 "\$v6" 22
  check offen eigene-app $project.$ns.svc.cluster.local 80
  check offen internet 1.1.1.1 443
  check offen internet-dns example.com 443
  check zu gateway $SHIPLI_GATEWAY 443
  check zu lan-router 192.168.1.1 443
  $extra_check
  check zu node-ssh $first 22
  check zu kubelet $first 10250
  check zu k8s-api-vip $SHIPLI_API_VIP 6443
  check zu k8s-api-node ${nodes[@]: -1} 6443
  check zu k8s-api-svc 10.43.0.1 443
  check zu zot-svc zot.zot.svc.cluster.local 5000
  check zu zot-0 zot-0.zot.svc.cluster.local 5000
  check zu zot-1 zot-1.zot.svc.cluster.local 5000
  check zu zot-nodeport ${nodes[@]: -1} 30500
  check zu postgres shipli-db-rw.shipli-system.svc.cluster.local 5432
  check zu postgres-replika shipli-db-r.shipli-system.svc.cluster.local 5432
  check zu shipli-ui shipli.shipli-system.svc.cluster.local 80
  check zu longhorn-ui longhorn-frontend.longhorn-system.svc.cluster.local 80
  $other_check
  $db_check
}
run sofort
sleep 30
run "nach 30 s"
EOF
kubectl -n "$ns" create configmap isolation-test --from-file=t.sh="$tmp/t.sh" >/dev/null
kubectl -n "$ns" apply -f - >/dev/null <<'EOF'
apiVersion: v1
kind: Pod
metadata: { name: isolation-test }
spec:
  restartPolicy: Never
  automountServiceAccountToken: false
  securityContext: { runAsNonRoot: true, runAsUser: 1000, seccompProfile: { type: RuntimeDefault } }
  volumes: [{ name: t, configMap: { name: isolation-test } }]
  containers:
    - name: t
      image: alpine:3.22@sha256:49340b346798875b5592e5d420241f2f9cfba5f47e62ebb1446a1b34734e898f
      command: [sh, /t/t.sh]
      resources: { requests: { cpu: 50m, memory: 32Mi }, limits: { cpu: 100m, memory: 64Mi } }
      securityContext: { allowPrivilegeEscalation: false, capabilities: { drop: [ALL] } }
      volumeMounts: [{ name: t, mountPath: /t }]
EOF
kubectl -n "$ns" wait --for=jsonpath='{.status.phase}'=Succeeded pod/isolation-test --timeout=240s >/dev/null
out=$(kubectl -n "$ns" logs isolation-test)
echo "$out"
grep -q '^FEHLER' <<<"$out" && fail=1

echo "== Eingang"
# eine Regel ohne Herkunft liesse alles hinein; der Test oben merkt das nicht, weil den anderen Usern schon ihr Ausgang gesperrt ist
rules=$(kubectl -n "$ns" get netpol -l app.kubernetes.io/managed-by=shipli -o jsonpath='{range .items[*].spec.ingress[*]}<{.from}>{"\n"}{end}')
if [ -n "$rules" ] && ! grep -qx '<>' <<<"$rules"; then echo "ok  jede Regel nennt ihre Herkunft"; else echo "FEHLER  Regel ohne Herkunft in $ns"; fail=1; fi

echo "== Oberfläche"
code=$(curl -sk -o /dev/null -w '%{http_code}' -m 10 --connect-to "::$SHIPLI_INGRESS_IP:443" -H "Host: $SHIPLI_HOST" https://fremd.example/login || true)
if [ "$code" = 421 ]; then echo "ok  abgelehnt  Oberfläche mit fremdem TLS-Namen"; else echo "FEHLER  $code statt 421  Oberfläche mit fremdem TLS-Namen"; fail=1; fi

echo "== Admission und Rechte"
muss_scheitern() {
  local what=$1 out; shift
  # der Grund steht dabei, damit ein Tippfehler im Befehl nicht als „abgelehnt“ durchgeht
  if out=$("$@" 2>&1); then echo "FEHLER  ging durch  $what"; fail=1; else echo "ok  abgelehnt  $what: $(tail -1 <<<"$out" | cut -c1-140)"; fi
}
muss_scheitern "privilegierter Pod in $ns" kubectl -n "$ns" run evil --image=alpine:3.22 --privileged --dry-run=server
muss_scheitern "hostPath-Pod in shipli-builds" kubectl -n shipli-builds run evil --image=alpine:3.22 --dry-run=server \
  --overrides='{"spec":{"volumes":[{"name":"h","hostPath":{"path":"/"}}],"containers":[{"name":"evil","image":"alpine:3.22","volumeMounts":[{"name":"h","mountPath":"/h"}]}]}}'
muss_scheitern "privilegierter Pod in shipli-builds" kubectl -n shipli-builds run evil --image=alpine:3.22 --privileged --dry-run=server
muss_scheitern "Shipli-SA: Secrets in kube-system auflisten" kubectl auth can-i list secrets -n kube-system --as="$sa" --quiet
muss_scheitern "Shipli-SA: Secret in shipli-system lesen" kubectl auth can-i get secrets -n shipli-system --as="$sa" --quiet
muss_scheitern "Shipli-SA: Secret in shipli-system anlegen" kubectl -n shipli-system create secret generic evil --from-literal=a=b --as="$sa" --dry-run=server
muss_scheitern "Shipli-SA: Namespace evil anlegen" kubectl create ns evil --as="$sa" --dry-run=server
muss_scheitern "Shipli-SA: shipli-u-Namespace ohne PSA anlegen" kubectl create ns shipli-u-isolationsprobe --as="$sa" --dry-run=server
muss_scheitern "Shipli-SA: Namespace zot löschen" kubectl delete ns zot --as="$sa" --dry-run=server
muss_scheitern "Shipli-SA: zot-Konten ändern" kubectl auth can-i update secret/zot-zugang -n zot --as="$sa" --quiet
# RBAC erlaubt Datenbanken clusterweit, die Admission-Policy nur in shipli-u-*
muss_scheitern "Shipli-SA: Datenbank in shipli-system anlegen" kubectl -n shipli-system create --as="$sa" --dry-run=server -f - \
  <<<'{"apiVersion":"postgresql.cnpg.io/v1","kind":"Cluster","metadata":{"name":"evil"},"spec":{"instances":1,"storage":{"size":"1Gi"}}}'
# Services mit fremder IP zögen Verkehr aus Cluster und LAN an sich
svc() { printf '{"apiVersion":"v1","kind":"Service","metadata":{"name":"evil","namespace":"%s"},"spec":{"ports":[{"port":80}],%s}}' "$ns" "$1"; }
muss_scheitern "Shipli-SA: Service mit externalIPs" kubectl create --as="$sa" --dry-run=server -f - <<<"$(svc '"externalIPs":["192.0.2.1"]')"
muss_scheitern "Shipli-SA: LoadBalancer" kubectl create --as="$sa" --dry-run=server -f - <<<"$(svc '"type":"LoadBalancer"')"
muss_scheitern "Shipli-SA: Service in shipli-builds" kubectl -n shipli-builds create service clusterip evil --tcp=80 --as="$sa" --dry-run=server
muss_scheitern "Pod in shipli-builds ohne eigenen User-Namespace" kubectl -n shipli-builds run evil --image=alpine:3.22 --dry-run=server
muss_scheitern "Shipli-SA: Endpunkte in default auflisten" kubectl auth can-i list endpointslices -n default --as="$sa" --quiet
muss_scheitern "Shipli-SA: andere Einstellungen von Longhorn lesen" kubectl auth can-i get settings.longhorn.io/backup-target -n longhorn-system --as="$sa" --quiet
muss_scheitern "Shipli-SA: Volumes von Longhorn ändern" kubectl auth can-i patch volumes.longhorn.io -n longhorn-system --as="$sa" --quiet
muss_scheitern "zot-sync: Secrets in shipli-system lesen" kubectl auth can-i get secrets -n shipli-system --as=system:serviceaccount:shipli-system:zot-sync --quiet
muss_scheitern "zot-sync: andere Secrets in zot ändern" kubectl auth can-i update secret/evil -n zot --as=system:serviceaccount:shipli-system:zot-sync --quiet

# der Dienst, der Backups zurückholt: RBAC erlaubt ihm PVs clusterweit, die Admission-Policy nur für eigene Volumes und User
wh=system:serviceaccount:shipli-system:wiederherstellen
pv() { printf '{"apiVersion":"v1","kind":"PersistentVolume","metadata":{"name":"%s"},"spec":{"capacity":{"storage":"1Gi"},"accessModes":["ReadWriteOnce"],"persistentVolumeReclaimPolicy":"Retain","claimRef":{"namespace":"%s","name":"evil"},%s}}' "$1" "$2" "$3"; }
csi() { printf '"csi":{"driver":"driver.longhorn.io","volumeHandle":"%s"}' "$1"; }
muss_scheitern "wiederherstellen: Secrets lesen" kubectl auth can-i get secrets -n "$ns" --as="$wh" --quiet
muss_scheitern "wiederherstellen: Volumes von Longhorn ändern" kubectl auth can-i patch volumes.longhorn.io -n longhorn-system --as="$wh" --quiet
muss_scheitern "wiederherstellen: PV mit hostPath" kubectl create --as="$wh" --dry-run=server -f - <<<"$(pv shipli-r-evil "$ns" '"hostPath":{"path":"/"}')"
muss_scheitern "wiederherstellen: PV für shipli-system" kubectl create --as="$wh" --dry-run=server -f - <<<"$(pv shipli-r-evil shipli-system "$(csi shipli-r-evil)")"
muss_scheitern "wiederherstellen: PV auf ein bestehendes Volume" kubectl create --as="$wh" --dry-run=server -f - <<<"$(pv shipli-r-evil "$ns" "$(csi pvc-fremd)")"
muss_scheitern "wiederherstellen: PVC in shipli-system löschen" kubectl -n shipli-system delete pvc shipli-db-1 --as="$wh" --dry-run=server
muss_scheitern "wiederherstellen: Datenbank von Shipli löschen" kubectl -n shipli-system delete clusters.postgresql.cnpg.io shipli-db --as="$wh" --dry-run=server
muss_scheitern "wiederherstellen: Secret einer App löschen" kubectl -n "$ns" delete secret "$(kubectl -n "$ns" get deploy "$project" -o jsonpath='{.spec.template.spec.containers[0].envFrom[0].secretRef.name}')" --as="$wh" --dry-run=server
db_pv=$(kubectl -n shipli-system get pvc shipli-db-1 -o jsonpath='{.spec.volumeName}' 2>/dev/null || true)
[ -z "$db_pv" ] || muss_scheitern "wiederherstellen: PV der Shipli-Datenbank ändern" kubectl patch pv "$db_pv" --type=merge -p '{"spec":{"persistentVolumeReclaimPolicy":"Retain"}}' --as="$wh" --dry-run=server
# und was er braucht, muss gehen, sonst scheitert jedes Zurückholen erst am User
if kubectl create --as="$wh" --dry-run=server -f - <<<"$(pv shipli-r-probe "$ns" "$(csi shipli-r-probe)")" >/dev/null; then echo "ok  erlaubt  wiederherstellen: eigenes PV"; else echo "FEHLER  abgelehnt  wiederherstellen: eigenes PV"; fail=1; fi

[ $fail = 0 ] && echo "Alles wie erwartet" || echo "Abweichungen gefunden (FEHLER oben)" >&2
exit $fail
