# Future Idea: Shared QML Client for `portless` Services

Status: **Proposal / backlog** — wait until a third daemon-backed Omarchy bar widget needs this pattern.

## Motivation

Every Omarchy bar widget backed by a `portless` HTTP daemon currently duplicates the same ~50–70 lines of QML plumbing (see `poe-trade-plugin/Panel.qml` and `stt/plugin/Service.qml`):

1. Resolving the URL file path:
   `(Quickshell.env("PORTLESS_DIR") || (Quickshell.env("HOME") + "/.portless")) + "/" + service + ".url"`
2. Watching it with a `FileView` (`watchChanges: true`, `printErrors: false`, `onFileChanged: reload()`, normalizing trailing whitespace/slashes).
3. Tracking `serverUrl` and `reachable` state across restarts and load failures.
4. Running a retry `Timer` while `!reachable` that calls `urlFile.reload()` (recovering if `~/.portless/` did not exist when `omarchy-shell` started or the service restarted later).
5. Wrapping `XMLHttpRequest` for JSON requests (`status === 0` marks `reachable = false`; `2xx` parses JSON and calls `onDone`; non-`2xx` extracts `{ message }` or falls back to `METHOD path: HTTP <status>`).

## Where It Would Live

A QML component does not fit directly as a TypeScript import in `effect-lib`. The cleanest home is either:

- **`omarchy-shell`** (e.g. `qs.Commons` / `qs.Ui` as `PortlessClient.qml`), so any plugin can simply instantiate `PortlessClient { service: "poe-trade" }` with zero copying; or
- A small QML snippet/file shipped alongside `effect-lib/portless` if `omarchy-shell` should stay agnostic of `portless`.

## Proposed QML API Sketch

```qml
PortlessClient {
  id: api
  service: "poe-trade"           // watches $PORTLESS_DIR/<service>.url or ~/.portless/<service>.url
  reconnectInterval: 5000        // ms between urlFile.reload() attempts while !reachable

  // Read-only properties:
  // - url: string               ("" when missing)
  // - reachable: bool           (updated on every XHR response)

  // Signals:
  // - onUrlChanged              (fired whenever the service starts or restarts on a new port)

  // Methods:
  // - reload()                  (forces urlFile.reload())
  // - request(method, path, body, onDone, onError)
  // - get(path, onDone, onError)
  // - post(path, body, onDone, onError)
  // - put(path, body, onDone, onError)
}
```

## Example Usage in a Widget

```qml
PortlessClient {
  id: server
  service: "poe-trade"
  onUrlChanged: refresh()
}

function refresh() {
  server.get("/status", applyStatus, function (err) {
    if (server.reachable) statusError = err
  })
}
```

## Open Questions

- Should `PortlessClient` live in `omarchy-shell` (zero duplication across plugins, tighter coupling to shell version) or be imported/symlinked per plugin?
- Should `request()` parse JSON unconditionally or allow plain-text responses too?
- Should `PortlessClient` optionally support a `healthPath` so `reachable` flips to `true` automatically on startup without each widget calling `refresh()` on `onUrlChanged`?
