# Shipli

A small, self-hosted platform like Vercel or Netlify. You run it on your own Proxmox servers, invite your friends, they connect a GitHub repo, add their own domain, and a few minutes later their site is live with HTTPS.

The interface comes in English and German. It follows your browser language, and a link at the bottom of every page switches it.

| Projects | One project |
|---|---|
| ![Project list with live addresses and build status](docs/projects.png) | ![Project page with domains and the latest build log](docs/project.png) |

*Screenshots with demo data.*

## What it does

- Invite-only sign-up; every user works in their own isolated namespace
- Connect a GitHub repo (private ones too), deploy on every push, no Dockerfile needed (Railpack), or build your own Dockerfile with path, context and stage
- Per project: run it single (one pod) or in cluster mode (two pods on different nodes, survives a node outage and redeploys without downtime, no persistent folder)
- A Postgres database per project with one click (CloudNativePG in the user's namespace, two instances with failover in cluster mode); its connection URL becomes an environment variable without Shipli ever showing or storing the password
- Custom domains: Shipli shows the DNS records, checks them and gets the certificate itself, also behind the Cloudflare proxy (orange cloud, SSL mode "Full (strict)")
- Redirect between `www` and the apex domain with one click
- Google Search Console verification by uploading the HTML file
- CPU, RAM, storage and project limits per user, monitoring for the admin, usage page for each user
- An MCP server, so Claude Code or Codex can create projects and databases, deploy and read logs with a user's token

Not included on purpose: other databases than Postgres, billing, CDN, preview deployments, teams.

## Install on Proxmox

Run this in the shell of a Proxmox host as root:

```sh
bash -c "$(curl -fsSL https://raw.githubusercontent.com/lueli11/shipli/main/install/proxmox.sh)"
```

It asks a few questions, then:

1. creates **one VM** or **three VMs (HA)** from the Ubuntu 24.04 cloud image. In HA mode each VM goes to a different Proxmox host of your cluster.
2. installs k3s with embedded etcd, kube-vip, Longhorn, cert-manager and zot.
3. deploys Shipli and prints the URL and the admin's initial password.

You need:

- Proxmox VE 8 or newer
- 4 cores, 8 GB RAM and 60 GB disk per VM (override with `SHIPLI_VM_CORES`, `SHIPLI_VM_MEMORY`, `SHIPLI_VM_DISK`; below 40 GB Longhorn has no room for the registry)
- a fast SSD: etcd waits for every single write. On slow or busy consumer SSDs k3s restarts a few times during the install and builds can stall; `SHIPLI_CONCURRENT_BUILDS=1` helps there
- one free static IP per VM, plus two more IPs in the same network: one for the Kubernetes API and one for ingress
- a public IPv4 address
- private addresses for the VMs (10/8, 172.16/12 or 192.168/16): the network policies keep apps away from private networks, not from public node addresses
- better a VLAN of its own for the VMs. Devices in the same network can reach the cluster's internal network, and during the install the script trusts the SSH host key a new VM shows first

The machine running the installer must reach the VMs over SSH. If your Proxmox hosts cannot reach the VM network (separate VLANs with a firewall), run the same command on any Linux machine that can, with root SSH access to the Proxmox hosts, and name them: `SHIPLI_PVE_HOSTS="pve1 pve2 pve3"`. That also works for Proxmox hosts that are not in a cluster.

Every step is idempotent. If the installer stops, run it again and it continues where it stopped. To skip the questions, set the values as `SHIPLI_*` environment variables (see [`install/shipli.env.example`](install/shipli.env.example)) and add `SHIPLI_YES=1`.

The single-node setup can grow into the HA setup later.

### Network: two ways in

Port 80 and 443 have to reach the ingress IP.

- **Alone on 80/443:** forward TCP 80 and 443 on your router to the ingress IP. This is the default.
- **Behind an existing reverse proxy:** your proxy keeps its own domains and passes everything else through without terminating TLS (SNI passthrough). Shipli trusts the client IP only from the proxy IPs you enter. Examples: [Traefik](examples/traefik-sni-passthrough.yaml), [HAProxy](examples/haproxy-sni-passthrough.cfg).

Then point an A record for the Shipli host to your public IP. The certificate follows by itself.

### After the install

| Command | What it does |
|---|---|
| `shipli update [version]` | rolls out a new release (default: the latest), waits for running builds first. Does not update k3s or Ubuntu packages |
| `shipli add-node` | grows a single node to three (HA) and moves Longhorn to three replicas |
| `shipli add-disk <GB>` | attaches a disk of that size to every node and adds it to Longhorn |

Configuration and secrets (k3s token, registry passwords, initial admin password) live in `~/.config/shipli/` on the machine where you ran the installer. Back that folder up. `data-key` in it encrypts the environment variables and GitHub keys in the Shipli database: without this key they cannot be recovered from a backup. Before you go back to a release older than this encryption, run `kubectl -n shipli-system exec deploy/shipli -- node scripts/seal.ts open`.

Once you are logged in, go to "New project" and create your GitHub App (one per user, private). Then invite friends under "Users".

### Encrypt secrets

New clusters encrypt Kubernetes secrets in etcd. A cluster installed before December 2026 does not; turn it on with the k3s procedure for [existing clusters](https://docs.k3s.io/cli/secrets-encrypt#enable-secrets-encryption-on-an-existing-cluster) (`secrets-encryption: true` goes into `/etc/rancher/k3s/config.yaml` on every node). Take a snapshot with `k3s etcd-snapshot save` first.

### Backups

Backups are off until you give Shipli an S3 bucket. Set `SHIPLI_BACKUP_TARGET` and `SHIPLI_BACKUP_ENDPOINT` in `~/.config/shipli/shipli.env`, put the keys into `backup-s3` next to it (see [`install/shipli.env.example`](install/shipli.env.example)) and run `infra/manifests-sync.sh --apply` from `~/shipli/current`. Longhorn then saves all volumes hourly and daily, and the Shipli database is dumped every hour.

## How it works

```mermaid
flowchart LR
  push[git push] -->|webhook| shipli[Shipli<br>Next.js + Postgres]
  shipli --> build[Build job<br>BuildKit + Railpack]
  build --> zot[(zot registry)]
  shipli --> app
  zot --> app
  subgraph ns[Namespace of one user]
    app[App, 1 or 2 pods] --- db[(Postgres<br>CloudNativePG)]
  end
  visitor[Visitor] -->|HTTPS| traefik[Traefik<br>cert-manager] --> app
```

- **Builds** run as Kubernetes jobs in `shipli-builds` with rootless BuildKit and Railpack, and push to zot. Each user has their own zot account that can only write `<user>/**`. `scripts/zot-sync.ts` maintains these accounts under its own service account.
- **Apps** run in `shipli-u-<user>` with Pod Security `restricted`, a ResourceQuota and a NetworkPolicy. Apps cannot reach other users, the nodes, the Kubernetes API or private networks. The cluster is IPv4 only; `infra/node-firewall.sh` blocks IPv6 between pods on every node, because network policies do not cover it there.
- **Shipli itself** may only write into `shipli-u-*` and `shipli-builds`, enforced by a ValidatingAdmissionPolicy. It cannot read any secret. `infra/isolation-test.sh <user> <project>` checks all of this from inside a user's namespace.
- **The UI** is Next.js with Postgres, both in `shipli-system`, stored on Longhorn.

## Development

Needs Docker, k3d and Node 24.

```sh
k3d registry create shipli-registry --port 127.0.0.1:5111 --image ghcr.io/project-zot/zot:v2.1.22
k3d cluster create shipli --registry-use k3d-shipli-registry:5111 -p "8080:80@loadbalancer"
docker run -d --name shipli-dev-db -p 127.0.0.1:5433:5432 -e POSTGRES_USER=shipli -e POSTGRES_PASSWORD=shipli -e POSTGRES_DB=shipli postgres:17-alpine
printf 'DATABASE_URL=postgres://shipli:shipli@127.0.0.1:5433/shipli\nSHIPLI_HTTP_PORT=8080\n' > .env.local
npm install
npm run db:init
npm run invite -- <email> <username>   # prints the invite link
# builds mount their user's push secret; the k3d registry does not check the password
kubectl create ns shipli-builds; kubectl -n shipli-builds create secret docker-registry zot-push-<username> --docker-server=k3d-shipli-registry:5000 --docker-username=x --docker-password=x
npm run dev                            # http://localhost:3000
npm test
```

Apps must listen on `$PORT` (3000).

If you run your own cluster from a workstation, put your values in `~/.config/shipli/shipli.env` (template: `install/shipli.env.example`).

| Script | What it does |
|---|---|
| `deploy/release.sh` | builds the working tree, pushes the image to the cluster's zot and rolls it out |
| `infra/manifests-sync.sh [--apply]` | compares or copies the rendered `infra/manifests/` to the first node. k3s re-applies them on every restart, so never `kubectl apply` them yourself. |

## Contributing

Pull requests are welcome, see [CONTRIBUTING.md](CONTRIBUTING.md). Report security holes privately, see [SECURITY.md](SECURITY.md).

## The name

**Shipli** = English *ship* + Swiss German *-li*.

- *Ship* is what you do with software ("ship it").
- *-li* is the Swiss German diminutive, as in Müesli.

So Shipli is "the little shipping thing": small, friendly, self-hosted, from Switzerland. It is pronounced "Ship-lee".

## License

Apache-2.0, see [LICENSE](LICENSE) and [NOTICE](NOTICE). Parts of the monitoring UI come from [Dokploy](https://github.com/Dokploy/dokploy).
