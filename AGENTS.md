# Shipli

A self-hosted Vercel: Next.js and Postgres, deploys GitHub repos into a k3s cluster. Strangers run their code on it, so the walls between users matter more than anything else. How it fits together: [README](README.md#how-it-works). Rules for pull requests: [CONTRIBUTING.md](CONTRIBUTING.md).

| Folder | What is in it |
|---|---|
| `app/` | pages, routes, all server actions in `app/actions.ts`; thin, the logic belongs in `src/` |
| `src/` | the logic, each `*.test.ts` next to its file |
| `db/schema.sql` | the whole schema, runs on every start |
| `scripts/` | command line, jobs in the cluster, tests that need Docker or a build |
| `deploy/`, `infra/`, `install/` | manifests, cluster scripts, Proxmox installer |
| `site/` | landing page, separate from the app |

- Every query on user data filters by `user_id`. Every action starts with `requireUser()`.
- German texts in the code are the keys, English is in `src/en.ts`.
- Node 24 runs the TypeScript directly: imports with `.ts`, no enums, no parameter properties.
- Never run `deploy/release.sh`, `infra/*.sh`, `install/*.sh` or `kubectl` unless you were asked to. They act on real servers.
- Before you finish: `npx tsc --noEmit`, `npm test`, and `npm run test:pages` if you touched `app/`.
- If the machine has a `shipli-test` command (`command -v shipli-test`), put it in front of everything that needs Docker, k3d or Postgres: `shipli-test npm test`, `shipli-test scripts/deploy-test.sh`. It copies the worktree to a separate test machine and runs the command there. Do not create clusters or test databases locally then. Run it without arguments for the options.

Guides for common work, read the one that fits: [run-locally](.claude/skills/run-locally/SKILL.md), [add-feature](.claude/skills/add-feature/SKILL.md), [write-test](.claude/skills/write-test/SKILL.md), [review-pr](.claude/skills/review-pr/SKILL.md).

<!-- BEGIN:nextjs-agent-rules -->

## This is NOT the Next.js you know

This version has breaking changes — APIs, conventions, and file structure may all differ from your training data. Read the relevant guide in `node_modules/next/dist/docs/` (resolved from this file's directory; in monorepos the `next` package may not be visible from the repo root) before writing any code. Heed deprecation notices.

This block is written and re-added by `next dev` — verify at `node_modules/next/dist/server/lib/generate-agent-files.js`. Removing it from a diff only re-creates the uncommitted change; committing it with your work keeps the tree clean.

<!-- END:nextjs-agent-rules -->
