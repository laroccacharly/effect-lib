import { Database } from "bun:sqlite"
import { expect, test } from "bun:test"
import {
  Array,
  Clock,
  ConfigProvider,
  Context,
  Effect,
  Exit,
  FileSystem,
  Layer,
  Option,
  Path,
  Schema,
  Scope,
  String,
} from "effect"
import { HttpClient, HttpClientRequest, HttpRouter, HttpServerResponse } from "effect/http"
import { ChildProcess, ChildProcessSpawner } from "effect/process"
import { discover } from "../src/portless/client.ts"
import * as Portless from "../src/portless/index.ts"
import { registryPath } from "../src/portless/paths.ts"
import { testRegistry, type TestRegistry } from "../src/portless/testing.ts"
import { isLive, runBun, runTest } from "./harness.ts"

const CLI = Bun.fileURLToPath(new URL("../src/cli.ts", import.meta.url))

// A registry and runtime directory of this test's own.
const isolatedRegistry = FileSystem.FileSystem.use((fs) =>
  fs.makeTempDirectoryScoped({ prefix: "portless-test-" }),
).pipe(Effect.map(testRegistry))

const useRegistry = <A, E>(
  registry: TestRegistry,
  use: (portless: Portless.Registry["Service"]) => Effect.Effect<A, E, Scope.Scope>,
) => Effect.service(Portless.Registry).pipe(Effect.flatMap(use), Effect.scoped, Effect.provide(registry.layer))

const lookup = (registry: TestRegistry, name: string) => useRegistry(registry, (portless) => portless.lookup(name))
const list = (registry: TestRegistry) => useRegistry(registry, (portless) => portless.list)
const eventKinds = (registry: TestRegistry, filter: Portless.EventsFilter) =>
  useRegistry(registry, (portless) => portless.events(filter)).pipe(Effect.map(Array.map((event) => event.kind)))

// An app answering `body` at /, registered as `name`, up until `stop`.
const startApp = Effect.fn("portless.test.startApp")(function* (body: string, name: string, registry: TestRegistry) {
  const scope = yield* Scope.make()
  const stop = Scope.close(scope, Exit.void)
  yield* Effect.addFinalizer(() => stop)
  const routes = HttpRouter.add("GET", "/", HttpServerResponse.text(body))
  const serverLayer = Portless.serveApp(name, routes, { disableLogger: true }).pipe(Layer.provide(registry.layer))
  const context = yield* Layer.build(serverLayer).pipe(Scope.provide(scope))
  return { url: Context.get(context, Portless.LocalServer).url, stop }
})

// Registers `name` at `url` until `stop`.
const holdRegistration = Effect.fn("portless.test.holdRegistration")(function* (
  registry: TestRegistry,
  name: string,
  url: string,
) {
  const scope = yield* Scope.make()
  const stop = Scope.close(scope, Exit.void)
  yield* Effect.addFinalizer(() => stop)
  yield* Effect.service(Portless.Registry).pipe(
    Effect.flatMap((portless) => portless.register(name, url)),
    Effect.provide(registry.layer),
    Scope.provide(scope),
  )
  return { stop }
})

const fetchText = (url: string) => HttpClient.get(url).pipe(Effect.flatMap((response) => response.text))

const isUnreachable = (url: string) => fetchText(url).pipe(Effect.isFailure)

// The pid of a process that has already exited.
const exitedPid = ChildProcessSpawner.ChildProcessSpawner.use((spawner) =>
  spawner.spawn(ChildProcess.make("true", [], { stdin: "ignore", stdout: "ignore", stderr: "ignore" })).pipe(
    Effect.tap((handle) => handle.exitCode),
    Effect.map((handle) => Number(handle.pid)),
    Effect.scoped,
  ),
)

const runElib = (args: ReadonlyArray<string>, registry: TestRegistry) => runBun([CLI, ...args], registry.env)

const modeOf = (path: string) =>
  FileSystem.FileSystem.use((fs) => fs.stat(path)).pipe(Effect.map((info) => info.mode & 0o777))

const ServiceJson = Schema.Struct({ name: Schema.String, url: Schema.String, pid: Schema.Finite }).pipe(
  Schema.Array,
  Schema.fromJsonString,
)
const EventJson = Schema.Struct({
  name: Schema.String,
  kind: Schema.String,
  detail: Schema.OptionFromNullOr(Schema.String),
}).pipe(Schema.Array, Schema.fromJsonString)

test.skipIf(!isLive)("live: starts, registers and connects to two independent servers in under 50 ms", () =>
  runTest(
    Effect.gen(function* () {
      const registry = yield* isolatedRegistry
      const started = yield* Clock.currentTimeMillis
      const [first, second] = yield* Effect.all(
        [startApp("first", "first", registry), startApp("second", "second", registry)],
        { concurrency: 2 },
      )
      const bodies = yield* Effect.all([fetchText(first.url), fetchText(second.url)], { concurrency: 2 })
      const elapsedMs = (yield* Clock.currentTimeMillis) - started
      yield* Effect.log(`Two HTTP servers and requests: ${elapsedMs} ms`)
      expect(new URL(first.url).port).not.toBe(new URL(second.url).port)
      expect(bodies).toEqual(["first", "second"])
      expect(elapsedMs).toBeLessThan(50)
    }),
  ),
)

test("serveApp binds distinct loopback ports and serves requests until each one stops", () =>
  runTest(
    Effect.gen(function* () {
      const registry = yield* isolatedRegistry
      const first = yield* startApp("first", "first", registry)
      const second = yield* startApp("second", "second", registry)
      const firstAddress = new URL(first.url)
      const secondAddress = new URL(second.url)
      expect(firstAddress.hostname).toBe("127.0.0.1")
      expect(secondAddress.hostname).toBe("127.0.0.1")
      expect(Number(firstAddress.port)).toBeGreaterThan(0)
      expect(firstAddress.port).not.toBe(secondAddress.port)
      const bodies = yield* Effect.all([fetchText(first.url), fetchText(second.url)], { concurrency: 1 })
      expect(bodies).toEqual(["first", "second"])

      yield* first.stop
      const firstGone = yield* isUnreachable(first.url)
      expect(firstGone).toBe(true)
      const secondBody = yield* fetchText(second.url)
      expect(secondBody).toBe("second")

      yield* second.stop
      const secondGone = yield* isUnreachable(second.url)
      expect(secondGone).toBe(true)
    }),
  ))

test("serveApp binds the port its name used last, so the URL survives a restart", () =>
  runTest(
    Effect.gen(function* () {
      const registry = yield* isolatedRegistry
      const first = yield* startApp("first", "stable", registry)
      yield* first.stop
      const second = yield* startApp("second", "stable", registry)
      expect(second.url).toBe(first.url)
      const body = yield* fetchText(second.url)
      expect(body).toBe("second")
      const port = yield* useRegistry(registry, (portless) => portless.lastPort("stable"))
      expect(port).toEqual(Option.some(Number(new URL(first.url).port)))
    }),
  ))

test("serveApp moves to a new port when another process took its last one", () =>
  runTest(
    Effect.gen(function* () {
      const registry = yield* isolatedRegistry
      const first = yield* startApp("first", "moved", registry)
      yield* first.stop
      const squatter = yield* startApp("squatter", "other", registry)
      yield* useRegistry(registry, (portless) => portless.register("moved", squatter.url))
      const second = yield* startApp("second", "moved", registry)
      expect(second.url).not.toBe(squatter.url)
      const body = yield* fetchText(second.url)
      expect(body).toBe("second")
      const port = yield* useRegistry(registry, (portless) => portless.lastPort("moved"))
      expect(port).toEqual(Option.some(Number(new URL(second.url).port)))
    }),
  ))

test("serveApp passes server options to Bun, so maxRequestBodySize bounds request bodies", () =>
  runTest(
    Effect.gen(function* () {
      const registry = yield* isolatedRegistry
      const routes = HttpRouter.add("POST", "/upload", (request) =>
        request.text.pipe(Effect.map((body) => HttpServerResponse.text(globalThis.String(body.length)))),
      )
      const serverLayer = Portless.serveApp("bounded", routes, {
        disableLogger: true,
        server: { maxRequestBodySize: 1024 },
      }).pipe(Layer.provide(registry.layer))
      const context = yield* Layer.build(serverLayer)
      const { url } = Context.get(context, Portless.LocalServer)
      const upload = (size: number) =>
        HttpClient.execute(
          HttpClientRequest.post(`${url}/upload`).pipe(HttpClientRequest.bodyText(String.repeat(size)("x"))),
        )

      const small = yield* upload(1024)
      expect(small.status).toBe(200)
      const smallBody = yield* small.text
      expect(smallBody).toBe("1024")
      const large = yield* upload(4096)
      expect(large.status).toBe(413)
    }),
  ))

test("serveApp registers in SQLite, mirrors a 0600 .url file, logs lifecycle events, and cleans up on scope close", () =>
  runTest(
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem
      const path = yield* Path.Path
      const registry = yield* isolatedRegistry
      const dbPath = registryPath(registry.directory)
      const filePath = registry.urlPath("widget")
      const server = yield* startApp("hello", "widget", registry)
      const url = server.url

      const modes = yield* Effect.all([modeOf(dbPath), modeOf(path.dirname(dbPath)), modeOf(filePath)], {
        concurrency: 1,
      })
      expect(modes).toEqual([0o600, 0o700, 0o600])
      const written = yield* fs.readFileString(filePath)
      expect(written).toBe(`${url}\n`)
      const found = yield* lookup(registry, "widget")
      expect(found).toEqual(Option.some(url))
      const services = yield* list(registry)
      expect(Array.map(services, (service) => [service.name, service.url, service.pid])).toEqual([
        ["widget", url, process.pid],
      ])
      const kinds = yield* eventKinds(registry, { name: "widget" })
      expect(kinds).toEqual(["started"])
      const body = yield* fetchText(url)
      expect(body).toBe("hello")

      yield* server.stop

      const kept = yield* fs.exists(filePath)
      expect(kept).toBe(false)
      const gone = yield* lookup(registry, "widget")
      expect(gone).toEqual(Option.none())
      const none = yield* list(registry)
      expect(none).toEqual([])
      const lifecycle = yield* useRegistry(registry, (portless) => portless.events({ name: "widget" }))
      expect(Array.map(lifecycle, (event) => event.kind)).toEqual(["stopped", "started"])
      expect(lifecycle[0]?.instanceId).toBe(lifecycle[1]?.instanceId)
    }),
  ))

test("register() drops a trailing slash and keeps a newer replacement when an older scope exits", () =>
  runTest(
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem
      const registry = yield* isolatedRegistry
      const filePath = registry.urlPath("stt")
      const first = yield* holdRegistration(registry, "stt", "http://127.0.0.1:4318/")
      const second = yield* holdRegistration(registry, "stt", "http://127.0.0.1:4319")
      const replaced = yield* lookup(registry, "stt")
      expect(replaced).toEqual(Option.some("http://127.0.0.1:4319"))

      yield* first.stop
      const written = yield* fs.readFileString(filePath)
      expect(written).toBe("http://127.0.0.1:4319\n")
      const stillReplaced = yield* lookup(registry, "stt")
      expect(stillReplaced).toEqual(Option.some("http://127.0.0.1:4319"))

      yield* second.stop
      const kept = yield* fs.exists(filePath)
      expect(kept).toBe(false)
      const gone = yield* lookup(registry, "stt")
      expect(gone).toEqual(Option.none())
      const history = yield* useRegistry(registry, (portless) => portless.events({ name: "stt" }))
      expect(Array.map(history, (event) => event.kind)).toEqual(["stopped", "stopped", "started", "started"])
      expect(Option.flatMap(Array.last(history), (event) => event.detail)).toEqual(Option.some("http://127.0.0.1:4318"))
    }),
  ))

// Rows and URL files for services whose process `pid` is gone, as a crash leaves them.
const insertGhosts = Effect.fn("portless.test.insertGhosts")(function* (registry: TestRegistry, pid: number) {
  const fs = yield* FileSystem.FileSystem
  const now = yield* Clock.currentTimeMillis
  const db = new Database(registryPath(registry.directory))
  for (const [name, port] of [
    ["ghost", 4999],
    ["phantom", 4998],
  ] as const) {
    db.run("INSERT INTO services (name, instance_id, url, pid, started_at) VALUES (?, ?, ?, ?, ?)", [
      name,
      `${name}-1`,
      `http://127.0.0.1:${port}`,
      pid,
      now,
    ])
    yield* fs.writeFileString(registry.urlPath(name), `http://127.0.0.1:${port}\n`)
  }
  db.close()
})

test("lookup and list prune dead PIDs, log stale events, and remove their .url files", () =>
  runTest(
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem
      const registry = yield* isolatedRegistry
      const deadPid = yield* exitedPid
      // Creates the registry's tables.
      yield* useRegistry(registry, (portless) => portless.register("seed", "http://127.0.0.1:9000"))
      yield* insertGhosts(registry, deadPid)

      const ghost = yield* lookup(registry, "ghost")
      expect(ghost).toEqual(Option.none())
      const ghostFile = yield* fs.exists(registry.urlPath("ghost"))
      expect(ghostFile).toBe(false)
      const ghostEvents = yield* eventKinds(registry, { name: "ghost" })
      expect(ghostEvents).toEqual(["stale"])

      const services = yield* list(registry)
      expect(services).toEqual([])
      const phantomFile = yield* fs.exists(registry.urlPath("phantom"))
      expect(phantomFile).toBe(false)
      const phantomEvents = yield* eventKinds(registry, { name: "phantom" })
      expect(phantomEvents).toEqual(["stale"])
    }),
  ))

test("a missing registry is empty and an unreadable one fails with RegistryError", () =>
  runTest(
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem
      const missing = yield* isolatedRegistry
      const found = yield* lookup(missing, "missing")
      expect(found).toEqual(Option.none())
      const services = yield* list(missing)
      expect(services).toEqual([])
      const kinds = yield* eventKinds(missing, {})
      expect(kinds).toEqual([])
      const created = yield* fs.exists(registryPath(missing.directory))
      expect(created).toBe(false)

      const broken = yield* isolatedRegistry
      const dbPath = registryPath(broken.directory)
      yield* fs.makeDirectory(dbPath, { recursive: true })
      const error = yield* useRegistry(broken, (portless) => Effect.flip(portless.lookup("anything")))
      expect(error._tag).toBe("RegistryError")
      expect(error.path).toBe(dbPath)
    }),
  ))

test("record adds custom events to the registered instance, and events filters and limits them", () =>
  runTest(
    Effect.gen(function* () {
      const registry = yield* isolatedRegistry
      yield* useRegistry(registry, (portless) =>
        Effect.gen(function* () {
          yield* portless.register("api", "http://127.0.0.1:7777")
          yield* portless.record("api", "reload", "config updated")
          yield* portless.record("other", "ping")
        }),
      )

      const events = yield* useRegistry(registry, (portless) => portless.events({ name: "api" }))
      expect(Array.map(events, (event) => [event.kind, event.detail])).toEqual([
        ["stopped", Option.some("http://127.0.0.1:7777")],
        ["reload", Option.some("config updated")],
        ["started", Option.some("http://127.0.0.1:7777")],
      ])
      expect(new Set(Array.map(events, (event) => event.instanceId)).size).toBe(1)
      const latest = yield* eventKinds(registry, { limit: 2 })
      expect(latest).toEqual(["stopped", "ping"])
    }),
  ))

test("elib portless ls and events report live services and history from $PORTLESS_DIR", () =>
  runTest(
    Effect.gen(function* () {
      const registry = yield* isolatedRegistry
      const server = yield* startApp("cli-ok", "demo", registry)
      const url = server.url

      const ls = yield* runElib(["portless", "ls"], registry)
      expect(Number(ls.code)).toBe(0)
      expect(ls.stdout).toContain(`demo  ${url}  ${process.pid}`)

      const lsJson = yield* runElib(["portless", "ls", "--json"], registry)
      expect(Number(lsJson.code)).toBe(0)
      const services = yield* Schema.decodeEffect(ServiceJson)(lsJson.stdout)
      expect(services).toMatchObject([{ name: "demo", url, pid: process.pid }])

      const eventsJson = yield* runElib(["portless", "events", "demo", "--json"], registry)
      expect(Number(eventsJson.code)).toBe(0)
      const events = yield* Schema.decodeEffect(EventJson)(eventsJson.stdout)
      expect(events).toMatchObject([{ name: "demo", kind: "started", detail: Option.some(url) }])

      yield* server.stop
      const afterStop = yield* runElib(["portless", "events", "demo"], registry)
      expect(Number(afterStop.code)).toBe(0)
      expect(afterStop.stdout).toContain("stopped")
      expect(afterStop.stdout).toContain("started")
    }),
  ))

const Json = Schema.fromJsonString(Schema.Json)

test("loopbackOnly allows loopback requests without Origin or from their own origin, and rejects other origins or a non-loopback Host with 403", () =>
  runTest(
    Effect.gen(function* () {
      const routes = [
        HttpRouter.route(
          "POST",
          "/echo",
          Portless.loopbackOnly((request) => Effect.succeed(HttpServerResponse.jsonUnsafe({ method: request.method }))),
        ),
        HttpRouter.route(
          "GET",
          "/effect",
          Portless.loopbackOnly(Effect.succeed(HttpServerResponse.jsonUnsafe({ ok: true }))),
        ),
        HttpRouter.route("GET", "/static", Portless.loopbackOnly(HttpServerResponse.text("ok"))),
      ]
      const http = yield* Effect.acquireRelease(
        Effect.sync(() => HttpRouter.toWebHandler(HttpRouter.addAll(routes), { disableLogger: true })),
        (handler) => Effect.promise(() => handler.dispose()),
      )
      // The status and body of `request`, through the router.
      const answer = (path: string, init: RequestInit) =>
        Effect.promise(() =>
          http
            .handler(new Request(`http://127.0.0.1${path}`, init))
            .then((response) => response.text().then((text) => ({ status: response.status, text }))),
        )
      const json = (text: string) => Schema.decodeEffect(Json)(text)

      for (const host of ["127.0.0.1", "127.0.0.1:4318", "localhost", "LOCALHOST:8080", "[::1]", "[::1]:4318"]) {
        const response = yield* answer("/echo", { method: "POST", headers: { host } })
        expect(response.status).toBe(200)
        const body = yield* json(response.text)
        expect(body).toEqual({ method: "POST" })
      }

      const effectRoute = yield* answer("/effect", { headers: { host: "127.0.0.1" } })
      expect(effectRoute.status).toBe(200)
      const staticRoute = yield* answer("/static", { headers: { host: "localhost" } })
      expect(staticRoute.text).toBe("ok")

      for (const [host, origin] of [
        ["127.0.0.1:4318", "http://127.0.0.1:4318"],
        ["localhost:8080", "http://localhost:8080"],
      ] as const) {
        const response = yield* answer("/echo", { method: "POST", headers: { host, origin } })
        expect(response.status).toBe(200)
      }

      for (const origin of ["https://evil.example", "http://127.0.0.1:4319", "https://127.0.0.1:4318", "null", ""]) {
        const response = yield* answer("/echo", { method: "POST", headers: { host: "127.0.0.1:4318", origin } })
        expect(response.status).toBe(403)
        const body = yield* json(response.text)
        expect(body).toEqual({ message: "Cross-origin requests are not allowed" })
      }

      for (const host of [
        "evil.example",
        "evil.example:4318",
        "localhost.evil.com",
        "127.0.0.2:4318",
        "127.0.0.1:",
        "127.0.0.1:abc",
      ]) {
        const response = yield* answer("/echo", { method: "POST", headers: { host } })
        expect(response.status).toBe(403)
        const body = yield* json(response.text)
        expect(body).toEqual({ message: "Non-loopback Host header is not allowed" })
      }
    }),
  ))

test("serveApp registers once its routes answer, guards them with loopbackMiddleware, and registryLayer reads PORTLESS_DIR from Config", () =>
  runTest(
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem
      const directory = yield* fs.makeTempDirectoryScoped({ prefix: "portless-config-" })
      const config = ConfigProvider.fromUnknown({ PORTLESS_DIR: directory })
      const route = HttpRouter.add("GET", "/ping", HttpServerResponse.text("pong"))
      const serverLayer = Portless.serveApp("mounted", route, { disableLogger: true }).pipe(
        Layer.provide(Portless.registryLayer()),
      )

      const scope = yield* Scope.make()
      yield* Effect.addFinalizer(() => Scope.close(scope, Exit.void))
      yield* Layer.build(serverLayer).pipe(
        Scope.provide(scope),
        Effect.provideService(ConfigProvider.ConfigProvider, config),
      )

      const url = yield* discover("mounted").pipe(Effect.provideService(ConfigProvider.ConfigProvider, config))
      const ok = yield* HttpClient.get(`${url}/ping`)
      expect(ok.status).toBe(200)
      const body = yield* ok.text
      expect(body).toBe("pong")

      const crossOrigin = yield* HttpClient.execute(
        HttpClientRequest.get(`${url}/ping`).pipe(HttpClientRequest.setHeader("origin", "https://evil.example")),
      )
      expect(crossOrigin.status).toBe(403)

      const badHost = yield* HttpClient.execute(
        HttpClientRequest.get(`${url}/ping`).pipe(HttpClientRequest.setHeader("host", "evil.example")),
      )
      expect(badHost.status).toBe(403)

      yield* Scope.close(scope, Exit.void)
      const urlFileKept = yield* fs.exists(testRegistry(directory).urlPath("mounted"))
      expect(urlFileKept).toBe(false)
    }),
  ))
