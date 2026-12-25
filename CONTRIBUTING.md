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
npm test
```

The same runs on every pull request. New logic needs a test; look at the `*.test.ts` file next to the code.

- **Texts:** the German text in the code is the key, the English one goes into `src/en.ts`. `src/i18n.test.ts` tells you what is missing. If you do not speak German, write the English text and say so in the PR, and I will add the German one.
- **Comments:** most are German. English is fine for new ones.
- **`infra/` and `install/`:** describe how you tested the change. The maintainer runs the installer on real VMs before each release.
- **New dependencies:** only if there is no reasonable way without them.

## AI tools

They are welcome; parts of Shipli were written with Claude Code. You are responsible for what you submit: read it, run it, and be able to explain it. PRs that nobody has tried out get closed.

## License

By contributing you agree that your work is published under [Apache-2.0](LICENSE).
