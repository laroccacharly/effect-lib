import { Database } from "bun:sqlite"
import { afterAll, expect, test } from "bun:test"
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { dirname, join } from "node:path"
import { Effect, Layer, Option } from "effect"
import { HttpRouter, HttpServer, HttpServerResponse } from "effect/http"
import * as Portless from "../src/portless/index.ts"

const CLI = join(import.meta.dir, "..", "src", "cli.ts")
const temp = mkdtempSync(join(tmpdir(), "portless-test-"))
afterAll(() => rmSync(temp, { recursive: true, force: true }))

const isolatedOptions = (suite: string): Required<Portless.RegistryOptions> => ({
  stateHome: join(temp, suite, "state"),
  runtimeDir: join(temp, suite, "runtime"),
})

const withRegistry =
  (options: Portless.RegistryOptions) =>
  <A, E>(effect: Effect.Effect<A, E, Portless.Registry>): Promise<A> =>
    Effect.runPromise(effect.pipe(Effect.provide(Portless.registryLayer(options))))

const registry = Effect.service(Portless.Registry)

const useRegistry = <A, E>(options: Portless.RegistryOptions, use: (portless: Portless.Registry["Service"]) => Effect.Effect<A, E>) =>
  withRegistry(options)(Effect.flatMap(registry, use))

const named = (name: string, options: Portless.RegistryOptions) => Portless.serve(name).pipe(Layer.provide(Portless.registryLayer(options)))

const startServer = <E>(body: string, serverLayer: Layer.Layer<Portless.LocalServer | HttpServer.HttpServer, E>) => {
  const ready = Promise.withResolvers<string>()
  const stop = Promise.withResolvers<void>()
  const running = Effect.runPromise(
    Effect.scoped(
      Effect.gen(function* () {
        const server = yield* HttpServer.HttpServer
        const local = yield* Portless.LocalServer
        expect(local.address).toEqual(server.address)
        yield* server.serve(Effect.succeed(HttpServerResponse.text(body)))
        ready.resolve(local.url)
        yield* Effect.promise(() => stop.promise)
      })
    ).pipe(Effect.provide(serverLayer))
  )
  running.catch(ready.reject)
  return { ready: ready.promise, stop: () => stop.resolve(), running }
}

// Holds a registration open until `stop` is called.
const holdRegistration = (name: string, url: string, options: Portless.RegistryOptions) => {
  const ready = Promise.withResolvers<void>()
  const stop = Promise.withResolvers<void>()
  const running = withRegistry(options)(
    Effect.scoped(
      Effect.gen(function* () {
        const portless = yield* registry
        yield* portless.register(name, url)
        ready.resolve()
        yield* Effect.promise(() => stop.promise)
      })
    )
  )
  running.catch(ready.reject)
  return { ready: ready.promise, stop: () => stop.resolve(), running }
}

const lookup = (name: string, options: Portless.RegistryOptions) => useRegistry(options, (portless) => portless.lookup(name))
const list = (options: Portless.RegistryOptions) => useRegistry(options, (portless) => portless.list)
const eventKinds = async (options: Portless.RegistryOptions, filter: Portless.EventsFilter) =>
  (await useRegistry(options, (portless) => portless.events(filter))).map((event) => event.kind)

const spawnExitedPid = async (): Promise<number> => {
  const child = Bun.spawn(["true"], { stdin: "ignore", stdout: "ignore", stderr: "ignore" })
  const pid = child.pid
  await child.exited
  return pid
}

const runElib = async (args: ReadonlyArray<string>, options: Required<Portless.RegistryOptions>) => {
  const child = Bun.spawn(["bun", CLI, ...args], {
    stdin: "ignore",
    stdout: "pipe",
    stderr: "pipe",
    env: { ...process.env, XDG_STATE_HOME: options.stateHome, XDG_RUNTIME_DIR: options.runtimeDir },
  })
  const [stdout, stderr, code] = await Promise.all([new Response(child.stdout).text(), new Response(child.stderr).text(), child.exited])
  return { code, stdout, stderr }
}

test.skipIf(process.env["LIVE"] !== "1")("live: starts and connects to two independent servers in under 20 ms", async () => {
  const started = performance.now()
  const first = startServer("first", Portless.serve())
  const second = startServer("second", Portless.serve())
  try {
    const [firstUrl, secondUrl] = await Promise.all([first.ready, second.ready])
    const responses = await Promise.all([fetch(firstUrl), fetch(secondUrl)])
    const bodies = await Promise.all(responses.map((response) => response.text()))
    const elapsedMs = performance.now() - started
    console.log(`Two HTTP servers and requests: ${elapsedMs.toFixed(2)} ms`)
    expect(new URL(firstUrl).port).not.toBe(new URL(secondUrl).port)
    expect(bodies).toEqual(["first", "second"])
    expect(elapsedMs).toBeLessThan(20)
  } finally {
    first.stop()
    second.stop()
    await Promise.all([first.running, second.running])
  }
})

test("serve() anonymous binds distinct loopback ports and serves requests", async () => {
  const first = startServer("first", Portless.serve())
  const second = startServer("second", Portless.serve())
  let secondUrl = ""
  try {
    const [firstUrl, ready] = await Promise.all([first.ready, second.ready])
    secondUrl = ready
    const firstAddress = new URL(firstUrl)
    const secondAddress = new URL(secondUrl)
    expect(firstAddress.hostname).toBe("127.0.0.1")
    expect(secondAddress.hostname).toBe("127.0.0.1")
    expect(Number(firstAddress.port)).toBeGreaterThan(0)
    expect(firstAddress.port).not.toBe(secondAddress.port)
    const responses = await Promise.all([fetch(firstUrl), fetch(secondUrl)])
    expect(await Promise.all(responses.map((response) => response.text()))).toEqual(["first", "second"])

    first.stop()
    await first.running
    expect(await fetch(firstUrl).then(() => false, () => true)).toBe(true)
    expect(await (await fetch(secondUrl)).text()).toBe("second")
  } finally {
    first.stop()
    second.stop()
    await Promise.all([first.running, second.running])
  }
  expect(await fetch(secondUrl).then(() => false, () => true)).toBe(true)
})

test("serve(name) registers in SQLite, mirrors a 0600 .url file, logs lifecycle events, and cleans up on scope close", async () => {
  const options = isolatedOptions("serve-named")
  const dbPath = Portless.registryPath(options.stateHome)
  const filePath = Portless.urlPath("widget", options.runtimeDir)
  const server = startServer("hello", named("widget", options))
  try {
    const url = await server.ready
    expect(statSync(dbPath).mode & 0o777).toBe(0o600)
    expect(statSync(dirname(dbPath)).mode & 0o777).toBe(0o700)
    expect(statSync(filePath).mode & 0o777).toBe(0o600)
    expect(readFileSync(filePath, "utf8")).toBe(`${url}\n`)

    expect(await lookup("widget", options)).toEqual(Option.some(url))
    const services = await list(options)
    expect(services.map((service) => [service.name, service.url, service.pid])).toEqual([["widget", url, process.pid]])
    expect(await eventKinds(options, { name: "widget" })).toEqual(["started"])
    expect(await (await fetch(url)).text()).toBe("hello")
  } finally {
    server.stop()
    await server.running
  }

  expect(existsSync(filePath)).toBe(false)
  expect(await lookup("widget", options)).toEqual(Option.none())
  expect(await list(options)).toEqual([])
  const lifecycle = await useRegistry(options, (portless) => portless.events({ name: "widget" }))
  expect(lifecycle.map((event) => event.kind)).toEqual(["stopped", "started"])
  expect(lifecycle[0]?.instanceId).toBe(lifecycle[1]?.instanceId)
})

test("register() drops a trailing slash and keeps a newer replacement when an older scope exits", async () => {
  const options = isolatedOptions("register-replace")
  const filePath = Portless.urlPath("stt", options.runtimeDir)
  const first = holdRegistration("stt", "http://127.0.0.1:4318/", options)
  await first.ready
  const second = holdRegistration("stt", "http://127.0.0.1:4319", options)
  try {
    await second.ready
    expect(await lookup("stt", options)).toEqual(Option.some("http://127.0.0.1:4319"))

    first.stop()
    await first.running
    expect(readFileSync(filePath, "utf8")).toBe("http://127.0.0.1:4319\n")
    expect(await lookup("stt", options)).toEqual(Option.some("http://127.0.0.1:4319"))
  } finally {
    first.stop()
    second.stop()
    await Promise.all([first.running, second.running])
  }

  expect(existsSync(filePath)).toBe(false)
  expect(await lookup("stt", options)).toEqual(Option.none())
  const history = await useRegistry(options, (portless) => portless.events({ name: "stt" }))
  expect(history.map((event) => event.kind)).toEqual(["stopped", "stopped", "started", "started"])
  expect(history.at(-1)?.detail).toEqual(Option.some("http://127.0.0.1:4318"))
})

test("lookup and list prune dead PIDs, log stale events, and remove their .url files", async () => {
  const options = isolatedOptions("dead-pid")
  const deadPid = await spawnExitedPid()
  // Creates the registry's tables.
  await useRegistry(options, (portless) => Effect.scoped(portless.register("seed", "http://127.0.0.1:9000")))

  const db = new Database(Portless.registryPath(options.stateHome))
  try {
    for (const [name, port] of [["ghost", 4999], ["phantom", 4998]] as const) {
      db.run("INSERT INTO services (name, instance_id, url, pid, started_at) VALUES (?, ?, ?, ?, ?)", [name, `${name}-1`, `http://127.0.0.1:${port}`, deadPid, Date.now()])
      writeFileSync(Portless.urlPath(name, options.runtimeDir), `http://127.0.0.1:${port}\n`)
    }
  } finally {
    db.close()
  }

  expect(await lookup("ghost", options)).toEqual(Option.none())
  expect(existsSync(Portless.urlPath("ghost", options.runtimeDir))).toBe(false)
  expect(await eventKinds(options, { name: "ghost" })).toEqual(["stale"])

  expect(await list(options)).toEqual([])
  expect(existsSync(Portless.urlPath("phantom", options.runtimeDir))).toBe(false)
  expect(await eventKinds(options, { name: "phantom" })).toEqual(["stale"])
})

test("a missing registry is empty and an unreadable one fails with RegistryError", async () => {
  const missing = isolatedOptions("missing-db")
  expect(await lookup("missing", missing)).toEqual(Option.none())
  expect(await list(missing)).toEqual([])
  expect(await eventKinds(missing, {})).toEqual([])
  expect(existsSync(Portless.registryPath(missing.stateHome))).toBe(false)

  const broken = isolatedOptions("broken-db")
  const dbPath = Portless.registryPath(broken.stateHome)
  mkdirSync(dbPath, { recursive: true })
  const error = await useRegistry(broken, (portless) => Effect.flip(portless.lookup("anything")))
  expect(error).toBeInstanceOf(Portless.RegistryError)
  expect(error.path).toBe(dbPath)
})

test("record adds custom events to the registered instance, and events filters and limits them", async () => {
  const options = isolatedOptions("record")
  await withRegistry(options)(
    Effect.scoped(
      Effect.gen(function* () {
        const portless = yield* registry
        yield* portless.register("api", "http://127.0.0.1:7777")
        yield* portless.record("api", "reload", "config updated")
        yield* portless.record("other", "ping")
      })
    )
  )

  const events = await useRegistry(options, (portless) => portless.events({ name: "api" }))
  expect(events.map((event) => [event.kind, event.detail])).toEqual([
    ["stopped", Option.some("http://127.0.0.1:7777")],
    ["reload", Option.some("config updated")],
    ["started", Option.some("http://127.0.0.1:7777")],
  ])
  expect(new Set(events.map((event) => event.instanceId)).size).toBe(1)
  expect(await eventKinds(options, { limit: 2 })).toEqual(["stopped", "ping"])
})

test("elib portless ls and events report live services and history from XDG_STATE_HOME", async () => {
  const options = isolatedOptions("cli")
  const server = startServer("cli-ok", named("demo", options))
  try {
    const url = await server.ready
    const ls = await runElib(["portless", "ls"], options)
    expect(ls.code).toBe(0)
    expect(ls.stdout).toContain(`demo  ${url}  ${process.pid}`)

    const lsJson = await runElib(["portless", "ls", "--json"], options)
    expect(lsJson.code).toBe(0)
    expect(JSON.parse(lsJson.stdout)).toMatchObject([{ name: "demo", url, pid: process.pid }])

    const eventsJson = await runElib(["portless", "events", "demo", "--json"], options)
    expect(eventsJson.code).toBe(0)
    expect(JSON.parse(eventsJson.stdout)).toMatchObject([{ name: "demo", kind: "started", detail: url }])
  } finally {
    server.stop()
    await server.running
  }

  const afterStop = await runElib(["portless", "events", "demo"], options)
  expect(afterStop.code).toBe(0)
  expect(afterStop.stdout).toContain("stopped")
  expect(afterStop.stdout).toContain("started")
})

test("isLoopbackHost accepts literal loopback hosts and rejects everything else", () => {
  for (const host of ["127.0.0.1", "127.0.0.1:4318", "localhost", "LOCALHOST", "LocalHost:8080", "[::1]", "[::1]:4318"]) {
    expect(Portless.isLoopbackHost(host)).toBe(true)
  }
  for (const host of ["", "evil.example", "evil.example:4318", "localhost.evil.com", "127.0.0.2", "127.0.0.1:", "127.0.0.1:abc", "127.0.0.1/path"]) {
    expect(Portless.isLoopbackHost(host)).toBe(false)
  }
})

test("loopbackOnly allows loopback requests without Origin and rejects Origin or non-loopback Host with 403", async () => {
  const routes = [
    HttpRouter.route(
      "POST",
      "/echo",
      Portless.loopbackOnly((request) => Effect.succeed(HttpServerResponse.jsonUnsafe({ method: request.method })))
    ),
    HttpRouter.route("GET", "/effect", Portless.loopbackOnly(Effect.succeed(HttpServerResponse.jsonUnsafe({ ok: true })))),
    HttpRouter.route("GET", "/static", Portless.loopbackOnly(HttpServerResponse.text("ok"))),
  ]
  const http = HttpRouter.toWebHandler(HttpRouter.addAll(routes), { disableLogger: true })
  try {
    for (const host of ["127.0.0.1", "127.0.0.1:4318", "localhost", "LOCALHOST:8080", "[::1]", "[::1]:4318"]) {
      const response = await http.handler(new Request("http://127.0.0.1/echo", { method: "POST", headers: { host } }))
      expect(response.status).toBe(200)
      expect(await response.json()).toEqual({ method: "POST" })
    }

    expect((await http.handler(new Request("http://127.0.0.1/effect", { headers: { host: "127.0.0.1" } }))).status).toBe(200)
    expect(await (await http.handler(new Request("http://127.0.0.1/static", { headers: { host: "localhost" } }))).text()).toBe("ok")

    for (const origin of ["https://evil.example", "http://127.0.0.1:4318", "null", ""]) {
      const response = await http.handler(
        new Request("http://127.0.0.1/echo", { method: "POST", headers: { host: "127.0.0.1:4318", origin } })
      )
      expect(response.status).toBe(403)
      expect(await response.json()).toEqual({ message: "Cross-origin requests are not allowed" })
    }

    for (const host of ["evil.example", "evil.example:4318", "localhost.evil.com", "127.0.0.2:4318"]) {
      const response = await http.handler(new Request("http://127.0.0.1/echo", { method: "POST", headers: { host } }))
      expect(response.status).toBe(403)
      expect(await response.json()).toEqual({ message: "Non-loopback Host header is not allowed" })
    }
  } finally {
    await http.dispose()
  }
})
