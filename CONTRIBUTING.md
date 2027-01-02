# Contributing

Thanks for looking into Shipli. Small pull requests are the easiest to review: one change per PR. Good places to start are the issues labelled [good first issue](https://github.com/lueli11/shipli/labels/good%20first%20issue); none of them needs a Proxmox server.

For anything bigger than a small fix, open an issue first, so you do not build something that will not be merged. The README lists what is [left out on purpose](README.md#what-it-does). Security holes go to [SECURITY.md](SECURITY.md), not into an issue.

## Run it locally

For the interface and the tests you need Node 24 and a Postgres, no cluster:

```sh
docker run -d --name shipli-dev-db -p 127.0.0.1:5433:5432 -e POSTGRES_USER=shipli -e POSTGRES_PASSWORD=shipli -e POSTGRES_DB=shipli postgres:18-alpine
echo 'DATABASE_URL=postgres://shipli:shipli@127.0.0.1:5433/shipli' > .env.local
npm install
npm run db:init
npm run invite -- you@example.com you   # prints the invite link
npm run dev                             # http://localhost:3000
```

Deploying an app needs a cluster on top. [Development](README.md#development) in the README shows how to get one with k3d.

## Before you open a PR

```sh
npx tsc --noEmit
npm test             # updates the schema of the test database first
npm run test:pages   # builds, then opens every page with and without a login
```

The same runs on every pull request, and the image is built, started and updated from the last release (`scripts/image-test.sh <image>`). A pull request can only be merged once the `test` check is green. New logic needs a test; look at the `*.test.ts` file next to the code. `src/access.test.ts` checks who may do what, and tells you when a new action or function is missing there.

- **Texts:** the German text in the code is the key, the English one goes into `src/en.ts`. `src/i18n.test.ts` tells you what is missing. If you do not speak German, write the English text and say so in the PR, and I will add the German one.
- **Comments:** most are German. English is fine for new ones.
- **`infra/` and `install/`:** describe how you tested the change. The maintainer runs the installer on real Proxmox hosts before a release that changes it.
- **New dependencies:** only if there is no reasonable way without them.

## Versions

| Version | When |
|---|---|
| `0.4.x` | The normal case: fixes and improvements. `shipli update` is all it takes. |
| `0.x.0` | A big rebuild, or the admin has to do something for the update (say, move data). The release notes say what. |
| `1.0.0` | Shipli has run stable for a longer time, also for other people. |
| `0.4.1-rc.1` | A test version before a release. |

Admins can also update with a button, and small releases (`0.4.1` to `0.4.2`) can arrive automatically. Both run the scripts of the new release. So if a release needs something done **before** the update, `infra/update-shipli.sh` has to check for it and stop with a message before it changes anything; the page shows that message.

Changes are collected: at most one release a week, with everything merged by then. Only security holes and bugs that lose data or take apps down get a release of their own right away.

Every night, `scripts/install-test.sh` runs on GitHub: it installs the last release in a real VM, updates it to `main`, deploys an app, restores a backup and updates the VM itself. Every release is first published as a test version and has to pass the same test (`gh workflow run night.yml -f version=<test version>`). If the installer, `infra/` or anything about several servers changed, it is also installed on real Proxmox hosts. [docs/testing-releases.md](docs/testing-releases.md) shows how to do that inside VMs, and what to check. Test versions are marked as "pre-release" on GitHub, so neither the install link nor `shipli update` picks them. To install one, name it: `SHIPLI_VERSION=v0.4.1-rc.1` before the install command, or `shipli update v0.4.1-rc.1`. Release tags are never moved; if a test version has a bug, the next one is `-rc.2`.

## AI tools

They are welcome; parts of Shipli were written with Claude Code. [AGENTS.md](AGENTS.md) and the guides in [`.claude/skills`](.claude/skills) tell an agent how this repo works: starting it locally, adding a feature, writing a test, reviewing a change. They read well without an agent too.

If an agent did the work:

- Name the model and the tool at the end of the PR.
- Write what was tried out and what came of it, and also what could not be tested. "Tests pass" alone is not enough, and PRs that nobody has tried out get closed.
- You do not have to have read every line yourself. Every change is reviewed before it is merged, and questions about it may be answered by the agent too.

## License

By contributing you agree that your work is published under [Apache-2.0](LICENSE).
