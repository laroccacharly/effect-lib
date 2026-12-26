# effect-lib

Small [Effect](https://effect.website) building blocks in one package, one subpath export each: Cloudflare DNS lookups, credentials (with a lockable vault), deploying a Worker with alchemy, alchemy state with its secrets encrypted, JSON files, logging to a file, omarchy-shell plugins, OpenAI images, pulse, Pushover notifications, a read-only `sql` command for an app's SQLite database, systemd user services, Tailscale Serve, and SQLite queries typed from their SQL text and the migrations.

## Requirements

- [Bun](https://bun.sh)
- `effect` 4.1 or later, a peer dependency
- `alchemy` 2.0.0-beta.88 or later, for `effect-lib/alchemy` only
- `@effect/sql-sqlite-bun` 4.1 or later, for `effect-lib/sqlite-cli` only

## Installation

```sh
bun add github:laroccacharly/effect-lib#<tag> effect@^4.1
```
