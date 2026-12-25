#!/usr/bin/env bash
# Sperrt IPv6 auf der Pod-Bridge einer Node. Der Cluster kennt nur IPv4, jeder Pod hat aber trotzdem eine link-lokale
# fe80::-Adresse, und kube-router legt dafür keine Regeln an: ohne das hier erreicht eine App über IPv6 andere Pods und die
# Node, an jeder NetworkPolicy vorbei. Eigene Tabelle, k3s und kube-proxy fassen sie nicht an.
# Aufruf: infra/node-firewall.sh <ip>   (von k3s-node.sh und `shipli update`, wiederholbar)
# Rückweg: sudo systemctl disable shipli-firewall && sudo nft delete table bridge shipli
set -euo pipefail
ssh -o BatchMode=yes -o StrictHostKeyChecking=accept-new "ubuntu@$1" bash -s <<'REMOTE'
set -euo pipefail
command -v nft >/dev/null || { sudo apt-get update -qq; sudo DEBIAN_FRONTEND=noninteractive apt-get install -y -qq nftables >/dev/null; }
# erst anlegen, dann löschen, dann neu: so geht die Datei beim ersten und bei jedem weiteren Mal, in einem Schritt
sudo tee /etc/shipli-firewall.nft >/dev/null <<'NFT'
table bridge shipli
delete table bridge shipli
table bridge shipli {
  chain zwischen_pods {
    type filter hook forward priority 0; policy accept;
    ether type ip6 drop
  }
  chain zur_node {
    type filter hook input priority 0; policy accept;
    ether type ip6 drop
  }
}
NFT
sudo tee /etc/systemd/system/shipli-firewall.service >/dev/null <<'UNIT'
[Unit]
Description=Shipli: no IPv6 between pods and to the node
Before=k3s.service
[Service]
Type=oneshot
RemainAfterExit=yes
ExecStart=/usr/sbin/nft -f /etc/shipli-firewall.nft
[Install]
WantedBy=multi-user.target
UNIT
sudo systemctl daemon-reload
sudo systemctl enable -q shipli-firewall
sudo systemctl restart shipli-firewall
REMOTE
echo "IPv6 between pods is blocked on $1"
