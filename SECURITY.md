# Security

Shipli runs other people's code on your servers, so please report holes privately, not in an issue or pull request.

**Report:** [Security → Report a vulnerability](https://github.com/lueli11/shipli/security/advisories/new). Only the maintainer sees it. English or German, both are fine.

Helpful: the version (`SHIPLI_VERSION` in `~/.config/shipli/shipli.env`), what an attacker needs (no account, a user account, access to the network) and the steps to reproduce it. Please test on your own installation only.

Shipli is maintained by one person in their free time. You can expect a first answer within a week. A fix comes as a new release with a security advisory, and you are credited there if you like.

**Supported:** only the [latest release](https://github.com/lueli11/shipli/releases/latest). `shipli update` installs it.

**In scope:** everything that breaks the boundaries described in the [README](README.md#how-it-works), for example an app or a build that reaches another user, the nodes, the Kubernetes API or private networks, or a user who gets at someone else's projects, variables or images.

**Not in scope:** what an admin or someone with root on the nodes can do, and holes in k3s, Longhorn or other bundled software that Shipli does not make worse. Report those upstream.
