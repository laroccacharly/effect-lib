# Loopback Plugin Server Support in `effect-lib/portless`

> Draft design note for adding reusable local HTTP server discovery and loopback request protection to `effect-lib/portless`.

## Problem

Omarchy bar widgets (Quickshell / QML) work cleanest when they talk to a long-lived `systemd` user daemon over HTTP using QML's built-in `XMLHttpRequest` (the pattern used in `poe-trade-plugin`):

- No shelling out to a CLI (`Process { command: ["my-cli", ...] }`), so the widget never depends on `omarchy-shell`'s `PATH` or `bun link` shims.
- No shelling out to `curl --unix-socket` for every poll/action (which QML needs for Unix domain sockets).
- The daemon is started by `effect-lib/systemd` using `stableBun()` and owns all state, background work, and config writes.

`effect-lib/portless` already provides `LocalServer` + `layer()` to bind `127.0.0.1:0` (OS-assigned ephemeral port, zero port collisions). However, every daemon that uses it for a local widget or CLI currently has to hand-roll two pieces:

1. **Publishing and discovering the runtime URL** (`$XDG_RUNTIME_DIR/<name>.url`).
2. **Protecting loopback endpoints from browser CSRF and DNS rebinding.**

## Proposed Additions to `effect-lib/portless`

### 1. Runtime URL Announcement & Discovery

Add a small scoped layer/helper that publishes `LocalServer.url` to `$XDG_RUNTIME_DIR/<name>.url` and cleans it up on shutdown:

- **Write atomically on startup:** create `$XDG_RUNTIME_DIR` if needed, write `${url}\n` via a temp file + rename with mode `0600`.
- **Safe cleanup on shutdown:** record the file's inode (just like `socket-server.ts` already does) and remove it in a finalizer only if the inode still matches — so a restarting replacement server's URL file is never deleted by an exiting old process.
- **Composable helpers (`urlPath(name, runtimeDir?)`, `announce(name, options?)`, `announceUrl(url, path)`):** let servers announce a `LocalServer` after routes are bound or announce a custom/fixed URL while keeping the same atomic write and inode-safe cleanup.
- **Client helper (`readUrl(name, options?)`):** reads `$XDG_RUNTIME_DIR/<name>.url` and returns `Option<string>` (failing with `PortlessError` on I/O errors other than missing files) so both CLIs and tests discover the running server without hardcoding a port.

Sketch:

```ts
import * as Portless from "effect-lib/portless"

// Server: binds 127.0.0.1:0, writes $XDG_RUNTIME_DIR/my-app.url, removes it on exit.
const serverLayer = Portless.published("my-app") // provides LocalServer + HttpServer

// CLI / client:
const url = yield* Portless.readUrl("my-app")
```

On the QML side, the widget reads `$XDG_RUNTIME_DIR/<name>.url` with a `FileView` (`watchChanges: true`) and sends native `XMLHttpRequest` calls to `serverUrl + path` (zero child processes).

### 2. Loopback Mutation Guard

Binding to `127.0.0.1` prevents remote network access, **not** access from a malicious web page open in the user's browser:

- **Cross-origin CSRF:** a browser page can fire simple `POST` requests to `http://127.0.0.1:<port>/...` without a CORS preflight. Browsers always attach an `Origin` header; native CLI `fetch` and Qt `XMLHttpRequest` do not.
- **DNS rebinding:** a page served from `evil.example` that rebinds to `127.0.0.1` can send requests with `Host: evil.example:<port>`.

Add a small reusable `HttpRouter` guard in `effect-lib/portless`:

```ts
// Rejects requests with a browser `Origin` header or a non-loopback `Host` header (403).
Portless.loopbackOnly(handler)
```

Behavior:
- Reject any request carrying an `Origin` header with `403` (`Cross-origin requests are not allowed`).
- Validate `Host` (when present) matches literal loopback (`127.0.0.1`, `localhost`, or `[::1]`, with optional `:port`); reject others with `403`.
- Never add permissive `Access-Control-Allow-Origin: *` headers on guarded routes.

> **Security boundary:** Loopback + `Host`/`Origin` checks protect against browser pages, not against other local OS users on a shared multi-user host. When OS-level user isolation is required, use `Portless.socketServer(path)` (mode `0600` Unix socket) or bearer authentication instead.

## When to Use Which Transport

| Transport | Best for | Trade-off |
| --- | --- | --- |
| `Portless.published(name)` (`127.0.0.1:0` + `.url` file) | Widget-first daemons (`poe-trade-plugin`) | Native QML `XMLHttpRequest`, zero port conflicts, needs `loopbackOnly` |
| Fixed `127.0.0.1:<port>` (`stt-server`) | Daemons with external/API clients | Stable URL without a discovery file, still uses `loopbackOnly` on mutations |
| `Portless.socketServer(path)` (`0600` Unix socket) | Single-user private daemons (`agy-usage`) | Kernel-enforced user isolation, but QML must shell out to `curl --unix-socket` |
