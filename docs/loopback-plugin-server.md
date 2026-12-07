# Loopback Plugin Server Support in `effect-lib/portless`

Design and usage guide for local HTTP server registration, discovery, lifecycle logging, and loopback request protection in `effect-lib/portless`.

## Problem

Omarchy bar widgets (Quickshell / QML) work cleanest when they talk to a long-lived `systemd` user daemon over HTTP using QML's built-in `XMLHttpRequest`:

- No shelling out to a CLI (`Process { command: ["my-cli", ...] }`), so the widget never depends on `omarchy-shell`'s `PATH` or `bun link` shims.
- No shelling out to `curl --unix-socket` for every poll/action (which QML needs for Unix domain sockets).
- The daemon is started by `effect-lib/systemd` using `stableBun()` and owns all state, background work, and config writes.

Daemons also need one central place to register their live URL, prune crashed instances, inspect running services from the CLI, and protect loopback endpoints from browser CSRF and DNS rebinding.

## Architecture

### 1. Centralized SQLite Registry + Hybrid `.url` Projection

- **Single source of truth:** SQLite (`bun:sqlite`, WAL mode, `busy_timeout = 5000`) at `$XDG_STATE_HOME/portless/registry.sqlite` (`0o700` directory, `0o600` file).
  - `services(name TEXT PRIMARY KEY, instance_id TEXT NOT NULL, url TEXT NOT NULL, pid INTEGER NOT NULL, started_at INTEGER NOT NULL)`
  - `events(id INTEGER PRIMARY KEY AUTOINCREMENT, name TEXT NOT NULL, instance_id TEXT NOT NULL, kind TEXT NOT NULL, detail TEXT, at INTEGER NOT NULL)`
- **Hybrid `.url` projection for QML/Quickshell:** QML cannot read SQLite directly, so `serve(name)` and `register(name, url)` also atomically write `${url}\n` to `$XDG_RUNTIME_DIR/<name>.url` (`0o600`, temp file + rename) and remove it on scope close only if the inode still matches.
- **Lifecycle logging by default:** `started` on registration, `stopped` on scope exit, and `stale` whenever a lookup or listing prunes a dead PID (`process.kill(pid, 0)` throws `ESRCH`). Individual HTTP requests are not logged unless opted in.
- **Replacement safety:** Every registration generates a unique `instance_id` and records the `.url` inode. When an older process exits after a replacement has already started, its finalizer deletes only its own `instance_id` row and only its own `.url` inode, leaving the replacement intact.

### 2. Public API

```ts
import * as Portless from "effect-lib/portless"

// Ephemeral 127.0.0.1:0 server registered in SQLite + projected to $XDG_RUNTIME_DIR/my-app.url.
const serverLayer = Portless.serve("my-app") // provides LocalServer | HttpServer

// Anonymous ephemeral server (no registry entry or .url file).
const anonymousLayer = Portless.serve()

// Fixed-port or externally bound server registered for the current Scope.
yield* Portless.register("stt", "http://127.0.0.1:4318/")

// Client discovery (reads SQLite and prunes dead PIDs automatically).
const url = yield* Portless.readUrl("my-app")
const liveServices = yield* Portless.list()
const recentEvents = yield* Portless.events("my-app", { limit: 20 })

// Opt-in custom, connection, or HTTP request tracking in SQLite.
yield* Portless.recordEvent("my-app", "reload", "config updated")
yield* Portless.trackConnection("my-app", "widget-1")
const trackedRoute = Portless.trackRequests("my-app")(Portless.loopbackOnly(handler))
```

On the QML side, a widget reads `$XDG_RUNTIME_DIR/<name>.url` with a `FileView` (`watchChanges: true`) and sends native `XMLHttpRequest` calls to `serverUrl + path` with zero child processes.

### 3. CLI Inspection (`elib portless`)

```sh
elib portless ls              # live services with URL, PID, and uptime
elib portless ls --json
elib portless events [name]   # recent lifecycle and tracking events
elib portless events stt --limit 20 --json
```

### 4. Loopback Mutation Guard

Binding to `127.0.0.1` prevents remote network access, **not** access from a malicious web page open in the user's browser:

- **Cross-origin CSRF:** a browser page can fire simple `POST` requests to `http://127.0.0.1:<port>/...` without a CORS preflight. Browsers always attach an `Origin` header; native CLI `fetch` and Qt `XMLHttpRequest` do not.
- **DNS rebinding:** a page served from `evil.example` that rebinds to `127.0.0.1` can send requests with `Host: evil.example:<port>`.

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
| `Portless.serve(name)` (`127.0.0.1:0` + SQLite + `.url`) | Widget-first daemons (`poe-trade-plugin`) | Native QML `XMLHttpRequest`, zero port conflicts, needs `loopbackOnly` |
| Fixed `127.0.0.1:<port>` + `Portless.register(name, url)` (`stt-server`) | Daemons with external/API clients | Stable URL plus centralized registry visibility, still uses `loopbackOnly` |
| `Portless.socketServer(path)` (`0600` Unix socket) | Single-user private daemons (`agy-usage`) | Kernel-enforced user isolation, but QML must shell out to `curl --unix-socket` |
