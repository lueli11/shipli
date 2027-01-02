# Shipli

**A self-hosted Vercel that brings its own Kubernetes cluster, with failover if you want it.**

One command on your Proxmox server sets up the cluster and the platform, on one VM or on three. Then you invite your friends, they connect a GitHub repo, add their own domain, and a few minutes later their site is live with HTTPS. Nobody has to write YAML or know `kubectl`.

The interface comes in English and German. It follows your browser language, and a link at the bottom of every page switches it.

| Projects | One project |
|---|---|
| ![Project list with live addresses and build status](docs/projects.png) | ![Project page with domains and the latest build log](docs/project.png) |

*Screenshots with demo data.*

Want to look around before you install? [Request an invite](https://shipli.jonasleuenberger.com/registrieren) on the author's own instance. Requests are approved by hand. It is a homelab: good for trying Shipli, without any uptime promise, and accounts can be removed again.

## Kubernetes and high availability built in

Many self-hosted platforms run on Docker or Docker Swarm, with the dashboard on one server. Shipli is built on Kubernetes (k3s) from the start and installs it for you. With three VMs on three Proxmox hosts, any one of them can fail:

| Part | With three VMs |
|---|---|
| Kubernetes API | three servers with embedded etcd, one shared IP (kube-vip) |
| Traffic from outside | Traefik on every node, the ingress IP moves to a healthy one |
| Shipli itself | two pods, its Postgres has a standby with automatic failover (CloudNativePG) |
| Image registry | two zot instances that sync with each other |
| Volumes | three copies (Longhorn) |
| Apps in cluster mode | two or three pods on different nodes, their Postgres has a standby too |

We test this before releases by switching off the VM that runs the primary database. In the runs of December 2026 an app in cluster mode was disrupted for up to 53 seconds and the interface for up to 127 seconds, then everything recovered without anyone stepping in. An app with a single pod restarts on another node, which takes a minute or two.

How that compares, according to the docs of each project (December 2026):

| | Runs on | When the main server fails |
|---|---|---|
| **Shipli** (three VMs) | Kubernetes, included | another VM takes over, interface and databases included |
| [Coolify](https://coolify.io/docs/get-started/introduction) | Docker | running apps on other servers keep running, dashboard and automation are gone |
| [Dokploy](https://docs.dokploy.com/docs/core/applications/high-availability) | Docker Swarm | not covered: traffic stops until the manager is back |

There are other platforms for Kubernetes, such as [Kubero](https://www.kubero.dev/docs/) and [Canine](https://github.com/CanineHQ/canine). They fit better if you already have a cluster: Shipli always creates its own.

Both copies of a database confirm a write before the app gets its answer, so a failover loses nothing that was already saved. If the standby is down, the primary keeps writing alone until it is back: anything saved in that window exists once, and would be lost if the primary's storage died too.

What this does not cover: one VM has no failover (it can [grow to three](#after-the-install) later), three VMs on the same Proxmox host fail together with it, and your router and internet connection stay single. Backups are a [separate step](#backups).

## What it does

- Invite-only sign-up by default; you can also let people request an invite and approve them one by one, each with their own limits. Every user works in their own isolated namespace
- Connect a GitHub repo (private ones too), choose a branch per project or follow the default one, deploy on every push with the result shown next to the commit on GitHub, no Dockerfile needed (Railpack), or build your own Dockerfile with path, context and stage
- Roll back to an earlier deploy within seconds, without a new build. The registry keeps the images of about the last five commits per project. Changed variables or a changed folder can go live the same way: restart the running version without a build
- [Safe deploys](#safe-deploys): a broken new version does not replace the running one. Optional per project: a health check path, and a command such as a migration that has to succeed first
- Per project: run it single (one pod) or in cluster mode (two or three pods on different nodes, you can switch at any time, survives a node outage and redeploys without downtime, no persistent folder)
- A Postgres database per project with one click (CloudNativePG in the user's namespace, two instances with failover in cluster mode); its connection URL becomes an environment variable without Shipli ever showing or storing the password. Download all data as an SQL file whenever you like, or [import](#move-to-shipli) a dump or a database from another provider
- With an S3 bucket, hourly and daily backups; owners restore the folder or database of a project themselves
- HTTPS for the address every app gets (`<project>--<user>.<SHIPLI_DOMAIN>`), see [HTTPS for the Shipli addresses](#https-for-the-shipli-addresses)
- Custom domains: Shipli shows the DNS records, checks them and gets the certificate itself, also behind the Cloudflare proxy (orange cloud, SSL mode "Full (strict)")
- Redirect between `www` and the apex domain with one click
- Google Search Console verification by uploading the HTML file
- Two-factor login with any authenticator app, and recovery codes; you can require it for admins
- CPU, RAM, storage and project limits per user, monitoring for the admin, usage page for each user
- Updates with a button, or small ones automatically
- An MCP server, so Claude Code or Codex can create projects and databases, deploy, roll back and read logs with a user's token; claude.ai can connect too, best with a read-only token

Not included on purpose: billing, CDN, teams, and databases that do the same as Postgres. What comes next is on the [roadmap](https://lueli11.github.io/shipli/roadmap.html).

## Install on Proxmox

Run this in the shell of a Proxmox host as root:

```sh
bash -c "$(curl -fsSL https://raw.githubusercontent.com/lueli11/shipli/main/install/proxmox.sh)"
```

**Automatic** finds the network, the storage and free IPs itself and only asks for the Proxmox hosts, the address of your Shipli and your email. **Step by step** asks for every value. Both show you everything before they start. Then the installer:

1. checks the Proxmox hosts, the network and DNS before it creates anything. Every problem comes with what to do about it, and you can change a value without starting over.
2. creates **one VM** or **three VMs (HA)** from the Ubuntu 24.04 cloud image, and checks DNS, internet, the connection between the VMs and the speed of the disk in there. In HA mode each VM goes to a different Proxmox host.
3. installs k3s with embedded etcd, kube-vip, Longhorn, cert-manager and zot.
4. deploys Shipli and shows the URL and the admin's initial password.

You need:

- Proxmox VE 8 or newer
- 4 cores, 8 GB RAM and 60 GB disk per VM (override with `SHIPLI_VM_CORES`, `SHIPLI_VM_MEMORY`, `SHIPLI_VM_DISK`; below 40 GB Longhorn has no room for the registry)
- a fast SSD: etcd waits for every single write. The installer measures each VM's disk before it installs k3s (about 5 seconds) and warns if 99 % of the synced writes do not finish within 10 ms. On slow or busy consumer SSDs k3s restarts a few times during the install and builds can stall; there it sets `SHIPLI_CONCURRENT_BUILDS=1`, so that only one build runs at a time
- one free static IP per VM, plus two more IPs in the same network: one for the Kubernetes API and one for ingress. The automatic mode picks addresses that do not answer; whether your router hands them out by DHCP is something only you can check
- a public IPv4 address
- private addresses for the VMs (10/8, 172.16/12 or 192.168/16): the network policies keep apps away from private networks, not from public node addresses
- better a VLAN of its own for the VMs. Devices in the same network can reach the cluster's internal network, and during the install the script trusts the SSH host key a new VM shows first

For HA you run the command on **one** of the three Proxmox hosts. They do not have to be in a Proxmox cluster: enter the IPs of the other two, and the installer asks for their root password once and uses an SSH key from then on. If a host does not allow a login with a password, it shows you the one line to run there instead. Storage and bridge need the same name on all three.

The machine running the installer must reach the VMs over SSH. If your Proxmox hosts cannot reach the VM network (separate VLANs with a firewall), run the same command on any Linux machine that can, and name the hosts: `SHIPLI_PVE_HOSTS="pve1 pve2 pve3"`.

After the questions it runs by itself: you can close the window. `shipli status` shows how far it is, and at the end the link to your Shipli is in the notes of the VMs in Proxmox and in the shell of the host at the next login.

Every step is idempotent. If the installer stops, run it again: it continues where it stopped, or lets you change the values as long as the installation has never finished (it asks before it deletes the VMs it had created). To skip the questions, set the values as `SHIPLI_*` environment variables (see [`install/shipli.env.example`](install/shipli.env.example)) and add `SHIPLI_YES=1`.

The single-node setup can grow into the HA setup later.

### Network: two ways in

Port 80 and 443 have to reach the ingress IP.

- **Alone on 80/443:** forward TCP 80 and 443 on your router to the ingress IP. This is the default.
- **Behind an existing reverse proxy:** your proxy keeps its own domains and passes everything else through without terminating TLS (SNI passthrough). Shipli trusts the client IP only from the proxy IPs you enter. Examples: [Traefik](examples/traefik-sni-passthrough.yaml), [HAProxy](examples/haproxy-sni-passthrough.cfg), [nginx](examples/nginx-sni-passthrough.conf), [Caddy](examples/caddy-sni-passthrough.caddyfile).

Then point an A record for the Shipli host to your public IP. The certificate follows by itself.

### HTTPS for the Shipli addresses

Every app gets its own certificate from Let's Encrypt (HTTP-01), a few minutes after the first deploy and without a new build. Until then, and whenever it does not work, the app answers over HTTP. Shipli redirects to HTTPS and shows `https://` only once the certificate is there and port 443 answers with it from outside. For that test it sends the host name once to [Globalping](https://globalping.io), and once an hour as long as the test fails.

- **The names become public.** Every certificate is listed in public logs ([Certificate Transparency](https://certificate.transparency.dev/)) for good, and with it the names of the project and the user, and your IP if you use `sslip.io`. Scanners read these logs, so give an app that is not for everyone a login of its own.
- **Limits:** at most three apps at the same time and 30 new certificates in 7 days, 20 of them for the same user. Let's Encrypt allows 50 per registered domain, so with a domain of your own something is left for the rest of it; `sslip.io` has a much higher limit. What fails is tried again a day later.
- **Projects with a name of two characters** stay on HTTP: Let's Encrypt refuses names like `ab--anna`. They need a longer name or a custom domain.
- **Turn it off** with `SHIPLI_DOMAIN_SCHEME=http-only` in `~/.config/shipli/shipli.env` and `shipli update`. It is off by itself with `SHIPLI_DOMAIN_SCHEME=https` (a proxy in front terminates TLS) and `SHIPLI_HIDE_APP_URL=1`. If a proxy in front terminates TLS and talks to Shipli over HTTP, its address belongs in `SHIPLI_TRUSTED_IPS` and it has to send `X-Forwarded-Proto: https`; then Shipli does not redirect its visitors. Otherwise set `SHIPLI_DOMAIN_SCHEME=https` before you update, or the redirect runs in circles.

### After the install

| Command | What it does |
|---|---|
| `shipli status` | shows how far the installation is, later the address, the login and what is still missing: DNS, port forwarding, certificate, backups |
| `shipli log` | shows the output of the installation, live while it runs |
| `shipli update [version]` | rolls out a new release (default: the latest), waits for running builds first. Saves the database and etcd before, goes back to the previous version if the new one does not come up, and tells you when the nodes are out of date |
| `shipli update-nodes` | updates k3s and the Ubuntu packages, [one node at a time](#update-the-nodes) |
| `shipli add-node` | grows a single node to three (HA) and moves Longhorn to three replicas |
| `shipli add-disk <GB>` | attaches a disk of that size to every node and adds it to Longhorn |
| `shipli restore …` | brings back a project, the Shipli database or everything from the backups, see [Restore](#restore) |

Configuration and secrets (k3s token, registry passwords, initial admin password) live in `~/.config/shipli/` on the machine where you ran the installer. Back that folder up. `data-key` in it encrypts the environment variables, GitHub keys and two-factor secrets in the Shipli database: without this key they cannot be recovered from a backup. Before you go back to a release older than this encryption, run `kubectl -n shipli-system exec deploy/shipli -- node scripts/seal.ts open`.

Once you are logged in, go to "New project" and create your GitHub App (one per user, private). Then invite friends under "Users".

### Two-factor login

Everyone can turn it on under "Account" with an authenticator app (TOTP). Shipli then asks for a code after the password, also after a link for a new password, and before deleting an account. You get ten recovery codes, each works once. Turning it on logs out your other devices; API tokens keep working, so revoke the ones you do not need.

As an admin you can require it for all admins under "Users", once you use it yourself. Admins without it are logged out and set it up at their next login.

If someone loses the device and the recovery codes, an admin removes it under "Users". If you are the only admin, run this with your email, then log in with your password:

```sh
kubectl -n shipli-system exec deploy/shipli -- node scripts/remove-second-factor.ts <email>
```

Releases before 0.5.0 do not know it: after going back to one, the password alone is enough again. Once you update, it applies again.

### Update the nodes

`shipli update-nodes` brings k3s to the version that belongs to the installed Shipli release and installs all Ubuntu updates. Nothing restarts until you run it. For each node it checks the cluster, waits for running builds, takes an etcd snapshot, moves the pods away, updates, restarts the VM only if Ubuntu asks for it, and goes on once all volumes and databases are healthy again.

- **Three VMs:** the other two take over. Apps and databases with a single pod restart on another node, databases with a single instance can be gone for a few minutes.
- **One VM:** the interface and all apps are offline for a few minutes. It asks first; `SHIPLI_YES=1` skips the question.

If it stops, it opens the node again (or prints the command for it) and says why. Run it again and it continues there. k3s is never downgraded and never skips a minor version. Run it in `tmux` if your connection is shaky.

Before each update, `shipli update` puts a database dump into `~/.config/shipli/dumps/` and an etcd snapshot named `pre-update-*` on the first node (the last five of each stay). `shipli update-nodes` adds etcd snapshots only. If the database is broken and only an update helps, `SHIPLI_SKIP_BACKUP=1 shipli update` goes ahead without a backup.

### Update from the interface

When a new release is out, admins get a button under "Updates" in the account menu. It asks for the password, runs the same steps as `shipli update` and shows the log; the page keeps working while Shipli restarts. "Update automatically" on the same page is off at first. Turned on, it installs small releases (0.5.1 → 0.5.2) within an hour and tries each of them once. Big ones (0.5 → 0.6) always wait for a click.

The update does not run in the cluster. `shipli update` adds a line to the crontab of the machine where you ran the installer, and that machine asks Shipli every minute whether an update is wanted. So it has to be on, and its SSH key must work without a passphrase. If it does not answer, the page shows the command instead of the button. To turn this off, put a `#` in front of the line in `crontab -e`.

`shipli update-nodes` stays on the command line. Only one of these commands runs at a time.

### Encrypt secrets

New clusters encrypt Kubernetes secrets in etcd. A cluster installed before December 2026 does not; turn it on with the k3s procedure for [existing clusters](https://docs.k3s.io/cli/secrets-encrypt#enable-secrets-encryption-on-an-existing-cluster) (`secrets-encryption: true` goes into `/etc/rancher/k3s/config.yaml` on every node). Take a snapshot with `k3s etcd-snapshot save` first.

### Mail

With an SMTP server Shipli sends invites, links for a forgotten password, a mail to the owner when a deploy fails or an app keeps crashing, and [alarms](#alarms). Owners can turn their mails off under "Account" or with the link in each mail. Create this secret and restart Shipli:

```sh
kubectl -n shipli-system create secret generic shipli-smtp \
  --from-literal=url='smtps://user:password@mail.example.com:465' --from-literal=from='Shipli <shipli@example.com>'
kubectl -n shipli-system rollout restart deploy/shipli
```

Without it, the admin creates the links under "Users" and passes them on.

### Alarms

Shipli checks the cluster every minute and tells all admins in the interface, by mail and with a POST to `SHIPLI_ALERT_URL` (plain text, for example an [ntfy](https://ntfy.sh) topic; works without a mail server):

| What | When |
|---|---|
| Disk of a node | 85 % full for 15 min (Kubernetes then cannot free enough by deleting images), urgent from 90 %. From 95 % Kubernetes stops apps |
| Longhorn | a node has little or no room for more volumes, or a disk stops responding |
| Volume | failed: at once. Missing copies: after 30 min |
| Node | not ready for 5 min, or short of memory, disk or process IDs for 10 min. A cordoned node gets 30 min |
| Database (Shipli and projects) | no primary for 10 min, or an instance missing for 30 min. Shipli's own database not reachable: after 5 min |
| Certificate | 3 days overdue for renewal, urgent in the last 7 days. Those of the Shipli addresses come as one alarm for all |
| Backup | see [Backups](#backups) |

Related problems arrive together, open ones are repeated once a day, and you hear when everything is fine again. While a node is cordoned, volumes and databases get twice the time. Stopped projects and suspended users raise no alarms. The owner of a project gets a mail (once a week) when a folder or database is 85 % full or a certificate is not renewed; the admins hear about a user's certificate only if its DNS record is correct.

Set `SHIPLI_ALERT_URL` in `~/.config/shipli/shipli.env` and run `shipli update`. "Send a test alarm" under "Monitoring" uses the same channels as a real one. If the whole cluster is down, nobody is left to send anything: have something outside, such as an uptime monitor, watch the Shipli address too.

### Backups

Backups are off until you give Shipli a target: a NAS (NFS) or an S3 bucket. Longhorn then saves all volumes hourly and daily, and the Shipli database is dumped every hour.

**NAS:** share a folder over NFSv4 and give the VM addresses (`SHIPLI_NODES`) read and write access as root (no root squash). NFS has no password and the backups are not encrypted, so allow only these addresses. Then set in `~/.config/shipli/shipli.env`:

```sh
SHIPLI_BACKUP_TARGET=nfs://10.0.5.10:/volume1/shipli
```

**S3:** set `SHIPLI_BACKUP_TARGET=s3://<bucket>@<region>/` and `SHIPLI_BACKUP_ENDPOINT`, and put the keys into `backup-s3` next to it (see [`install/shipli.env.example`](install/shipli.env.example)).

Run `shipli update` afterwards, it applies the target and the interface then shows the backups. The backup has to be on another machine than the Proxmox hosts, otherwise it is lost together with them.

Keep a copy of `~/.config/shipli/` somewhere else too. It is not part of the backups, and without `data-key` (and `backup-s3` for S3) from it you cannot rebuild the cluster.

### Restore

All times are UTC. A restore never overwrites a volume: Shipli loads the backup into a new one, stops the app, swaps the two and starts the app again. If that fails, the previous volume goes back. After a success it stays for seven days and can be swapped back the same way. If the project or the account is deleted in the meantime, that volume is still removed only after the seven days.

**One project.** The owner does it in the project under "Storage" or "Database": choose a backup, type the project name. Everything written since that backup is gone afterwards. The admin can do the same:

```sh
shipli restore list                                         # projects with backups
shipli restore anna/blog database                           # backups of this database
shipli restore anna/blog database 2026-12-01T10:00Z         # or: latest
shipli restore anna/blog folder latest
```

Backups belong to the project, not to its name. When a project is deleted, nobody can restore its backups any more, not even with a new project of the same name.

**The Shipli database** (users, projects, variables, domains). The interface is offline for a few minutes, apps keep running:

```sh
shipli restore shipli-db                      # list
shipli restore shipli-db 2026-12-01T10:00Z
shipli restore shipli-db undo                 # back to the state before
```

Projects created after that backup disappear from the interface, but their apps stay in the cluster. Delete them with `kubectl` or create the projects again.

**The whole cluster on new VMs.** You need the backups (NAS or bucket) and your copy of `~/.config/shipli/`.

1. Make sure the old VMs are gone or switched off for good: two clusters must not write to the same backup target.
2. Put the folder back to `~/.config/shipli/` on the machine that runs the installer. In `shipli.env`, change `SHIPLI_NODES`, `SHIPLI_PVE_HOSTS` and `SHIPLI_VMIDS` if the new VMs get other addresses, hosts or IDs. Leave `data-key`, `backup-s3` and `SHIPLI_BACKUP_*` as they are.
3. Install the version that was running (`SHIPLI_VERSION` in `shipli.env`). The installer finds the configuration; choose "Continue with these settings":
   ```sh
   export SHIPLI_VERSION=$(sed -n 's/^SHIPLI_VERSION=//p' ~/.config/shipli/shipli.env)
   bash -c "$(curl -fsSL "https://raw.githubusercontent.com/lueli11/shipli/$SHIPLI_VERSION/install/proxmox.sh")"
   ```
4. Wait about ten minutes until Longhorn has read the backups, then restore the database. Take the newest line that says `earlier cluster`; the lines with `this cluster` are the new, empty database:
   ```sh
   shipli restore shipli-db
   shipli restore shipli-db <time>
   ```
5. Restore all folders and databases. Shipli then builds every app again from GitHub, because the registry starts empty:
   ```sh
   shipli restore all
   ```
   It skips what is already there, so you can run it again if something failed.
6. Create the secret `shipli-smtp` again if you use [mail](#mail). If the ingress IP or your public IP changed, adjust the port forwarding and DNS. Certificates follow by themselves; for a domain without one, open "Domains" in the project.

## Move to Shipli

You bring four things over: the repo, the variables, the database and the domain. Until the last step the old app keeps running and nothing changes for your visitors.

1. **Repo:** create a project from the same GitHub repo. Shipli builds with Railpack or your Dockerfile, and the app has to listen on `$PORT`.
2. **Database:** create one under "Database" in the project, large enough for old and new data. Then open "Import database" and either enter the connection URL of the old Postgres or upload a file: `.sql`, `.sql.gz` or the custom format of `pg_dump`. The import applies completely or not at all. A database that already has tables is only replaced after you type the project name.
3. **Variables:** paste the whole `.env` file under "Variables" → "Many at once". Leave out the old `DATABASE_URL`: the app gets the new one from the database of the project.
4. **Deploy** and test the app under its Shipli address.
5. **Domain:** add it under "Domains" and set the DNS records Shipli shows you at your DNS provider. The certificate follows by itself.

Whatever the old app writes after the import is missing in Shipli. If that matters, stop the old app, import once more, and only then switch the domain.

| From | Variables | Database |
|---|---|---|
| **Vercel** | `vercel env pull .env.production --environment=production`. Vercel does not hand out variables marked as "Sensitive", enter those yourself | The connection string of your Neon database, without `-pooler` in the host name. Neon shows it when you turn off connection pooling |
| **Railway** | The raw editor under "Variables" of the service | The variable `DATABASE_PUBLIC_URL` of the Postgres service. `DATABASE_URL` only works inside Railway |
| **Heroku** | `heroku config -s -a <app> > .env` | `heroku config:get DATABASE_URL -a <app>`, or `heroku pg:backups:capture -a <app>` and `heroku pg:backups:download -a <app>`, then upload `latest.dump` |

Any other Postgres up to version 18 works the same way if it is reachable from the internet over IPv4; otherwise upload a dump. From **Supabase** use the "Session pooler" URL. Shipli takes over your own tables, not Supabase Auth, Storage or Realtime, and refuses the import with a message if your tables depend on them.

Roles, permissions, event triggers and publications of the old provider are left out, and so are extensions that only monitor it. If a table needs an extension Shipli does not have, the import stops and names it.

Shipli keeps the connection URL only as a secret of the import job and deletes it once the job runs. The job lives in your namespace and has the same network rules as your apps, so it cannot reach private networks. MCP can set many variables at once, but takes no connection URLs.

## Safe deploys

A new version replaces the running one only once it runs. If it crashes or never gets ready, the deploy fails, its log shows the last lines of the app, and Shipli puts the previous version back, with its image and its variables. Two optional settings per project, under "Build", make the check stricter:

- **Health check path**, for example `/health`: has to answer with 2xx or 3xx for 10 seconds. Without it an open port is enough, so an app that answers every request with 500 still goes live. Redirects to another path of the app are followed, and the `Host` header is the Shipli address of the app. The check keeps running after the deploy: a copy without a healthy answer for 30 seconds gets no traffic until it recovers. If the path checks the database, all copies are gone when the database fails, so check only the app itself.
- **Command before the switch**, for example `npm run migrate`: runs once per build, in the new image, with the variables and the database of the project, and with the limits and network rules of the app. If it fails or takes longer than 10 minutes, the previous version stays, and the output is in the log of the deploy.
  - It needs `/bin/sh` in the image, and room for one more copy of the app in the user's limit.
  - It does not see the persistent folder, which is still attached to the running app. Migrate an SQLite file in the start command instead.
  - It does not run for a rollback or a restart without a build. Shipli never undoes a migration, and the previous version runs on the new schema for a moment, after a failed deploy for longer. Keep migrations compatible with the version before.

**Short downtime in two cases:** an app with a persistent folder, or without room for a second copy in the user's limit, has to stop before the new version starts. If the new version fails, the previous one starts again by itself. A crash costs seconds; a version that never gets ready costs about three minutes plus the start of the previous one.

The registry keeps the images of the last five commits that were built. After five failed deploys in a row, the image of the running version can be gone after a day, and it could then no longer start on another node.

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
- **Shipli itself** may only write into `shipli-u-*` and `shipli-builds`, enforced by a ValidatingAdmissionPolicy. It cannot read any secret. Restoring backups is the job of a separate service (`scripts/restore-service.ts`) with its own account and policy: it checks again that a backup belongs to the project, and the S3 keys never leave Longhorn's namespace. `infra/isolation-test.sh <user> <project>` checks all of this from inside a user's namespace.
- **Updates from the interface** run on the machine with the installer (`install/check-update.sh`), which already has access to the VMs; the cluster gets no extra rights for them. Shipli only stores that an update is wanted, never a version, image or command. The machine asks GitHub itself, takes only an official release newer than the running one, and pins the image from `ghcr.io` by digest. Someone who takes over an admin login, or Shipli itself, can start such an update and nothing else.
- **The UI** is Next.js with Postgres, both in `shipli-system`, stored on Longhorn.

## Development

Needs Docker, k3d and Node 24.

```sh
k3d registry create shipli-registry --port 127.0.0.1:5111 --image ghcr.io/project-zot/zot:v2.1.22
k3d cluster create shipli --registry-use k3d-shipli-registry:5111 -p "8080:80@loadbalancer"
docker run -d --name shipli-dev-db -p 127.0.0.1:5433:5432 -e POSTGRES_USER=shipli -e POSTGRES_PASSWORD=shipli -e POSTGRES_DB=shipli postgres:18-alpine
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
