---
name: run-locally
description: Start Shipli on your own machine, log in and look at a change in the browser, without a cluster or Proxmox. Use when asked to run, start, try out or screenshot Shipli, or to check a change in the real app.
---

# Run Shipli locally

Most of the interface works with Node 24 and a Postgres. Only builds, running apps, databases of projects and certificates need a cluster.

## Interface only

1. Postgres and `.env.local` as in [CONTRIBUTING.md](../../../CONTRIBUTING.md#run-it-locally). If the container `shipli-dev-db` exists already, `docker start shipli-dev-db` is enough.
2. `npm install`, then `npm run db:init`. Repeat `db:init` after every `git pull`; `npm test` does it by itself, `npm run dev` does not ("column … does not exist").
3. Start it cut off from any cluster:

   ```sh
   SHIPLI_METRICS=off KUBECONFIG=/dev/null npm run dev
   ```

   Without these two variables Shipli talks to whatever cluster `kubectl` is set to on this machine, and writes to it.
4. Create an admin and open the link it prints, then choose a password of at least 10 characters:

   ```sh
   npm run invite -- admin@example.com admin --admin
   ```

Expected without a cluster: `/admin/monitoring` says that the cluster does not answer, deploys fail right away, and creating a database fails. Everything else has to work. For a page that needs data (deploys, domains), insert rows with `docker exec shipli-dev-db psql -U shipli`; the columns are in `db/schema.sql`.

Check a visible change in both languages (link at the bottom of the page), on a narrow window, and with a normal user as well as an admin.

## With real builds

`scripts/deploy-test.sh` creates a throwaway k3d cluster, deploys a public repo, checks that it answers and deletes everything again. It needs Docker, k3d and kubectl and takes about 3 minutes. Run it after changes to `src/deploy.ts` or `src/push-gate.ts`. For a cluster that stays, see [Development](../../../README.md#development) in the README, and check `kubectl config current-context` before you start Shipli.
