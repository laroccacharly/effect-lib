import { Database } from "bun:sqlite"
import { afterAll, expect, test } from "bun:test"
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { Effect, Option } from "effect"
import { HttpRouter, HttpServer, HttpServerResponse } from "effect/http"
import * as Portless from "../src/portless/index.ts"

const CLI = join(import.meta.dir, "..", "src", "cli.ts")
const temp = mkdtempSync(join(tmpdir(), "portless-test-"))
afterAll(() => rmSync(temp, { recursive: true, force: true }))

const isolatedOptions = (suite: string): Portless.RegistryOptions => ({
  stateDir: join(temp, suite, "state"),
  runtimeDir: join(temp, suite, "runtime"),
})

const layerFor = (name?: string, options?: Portless.RegistryOptions) => {
  if (name === undefined) {
    return Portless.serve()
  }
  return Portless.serve(name, options)
}

const startServer = (body: string, name?: string, options?: Portless.RegistryOptions) => {
  const ready = Promise.withResolvers<string>()
  const stop = Promise.withResolvers<void>()
  const serverLayer = layerFor(name, options)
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

const spawnExitedPid = async (): Promise<number> => {
  const child = Bun.spawn(["true"], { stdin: "ignore", stdout: "ignore", stderr: "ignore" })
  const pid = child.pid
  await child.exited
  return pid
}

const runElib = async (args: ReadonlyArray<string>, stateHome: string, runtimeDir: string) => {
  const child = Bun.spawn(["bun", CLI, ...args], {
    stdin: "ignore",
    stdout: "pipe",
    stderr: "pipe",
    env: {
      ...process.env,
      XDG_STATE_HOME: stateHome,
      XDG_RUNTIME_DIR: runtimeDir,
    },
  })
  const [stdout, stderr, code] = await Promise.all([
    new Response(child.stdout).text(),
    new Response(child.stderr).text(),
    child.exited,
  ])
  return { code, stdout, stderr }
}

test.skipIf(process.env["LIVE"] !== "1")("live: starts and connects to two independent servers in under 20 ms", async () => {
  const started = performance.now()
  const first = startServer("first")
  const second = startServer("second")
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
  const first = startServer("first")
  const second = startServer("second")
  let firstUrl = ""
  let secondUrl = ""
  try {
    ;[firstUrl, secondUrl] = await Promise.all([first.ready, second.ready])
    const firstAddress = new URL(firstUrl)
    const secondAddress = new URL(secondUrl)
    expect(firstAddress.hostname).toBe("127.0.0.1")
    expect(secondAddress.hostname).toBe("127.0.0.1")
    expect(Number(firstAddress.port)).toBeGreaterThan(0)
    expect(Number(secondAddress.port)).toBeGreaterThan(0)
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

test("serve(name) registers in SQLite, projects 0600 .url file, logs lifecycle events, and cleans up on scope close", async () => {
  const options = isolatedOptions("serve-named")
  const dbPath = Portless.registryPath(options.stateDir)
  const filePath = Portless.urlPath("widget", options.runtimeDir)
  const server = startServer("hello", "widget", options)
  let url = ""
  try {
    url = await server.ready
    expect(existsSync(dbPath)).toBe(true)
    expect(statSync(dbPath).mode & 0o777).toBe(0o600)
    expect(statSync(options.stateDir ?? "").mode & 0o777).toBe(0o700)
    expect(existsSync(filePath)).toBe(true)
    expect(statSync(filePath).mode & 0o777).toBe(0o600)
    expect(readFileSync(filePath, "utf8")).toBe(`${url}\n`)

    expect(await Effect.runPromise(Portless.readUrl("widget", options))).toEqual(Option.some(url))
    const services = await Effect.runPromise(Portless.list(options))
    expect(services).toHaveLength(1)
    expect(services[0]?.name).toBe("widget")
    expect(services[0]?.url).toBe(url)
    expect(services[0]?.pid).toBe(process.pid)

    const startedEvents = await Effect.runPromise(Portless.events("widget", options))
    expect(startedEvents.map((event) => event.kind)).toEqual(["started"])
    expect(startedEvents[0]?.detail).toEqual(Option.some(url))
    expect(await (await fetch(url)).text()).toBe("hello")
  } finally {
    server.stop()
    await server.running
  }

  expect(existsSync(filePath)).toBe(false)
  expect(await Effect.runPromise(Portless.readUrl("widget", options))).toEqual(Option.none())
  expect(await Effect.runPromise(Portless.list(options))).toEqual([])
  const lifecycle = await Effect.runPromise(Portless.events("widget", options))
  expect(lifecycle.map((event) => event.kind)).toEqual(["stopped", "started"])
  expect(lifecycle[0]?.instanceId).toBe(lifecycle[1]?.instanceId)
})

test("register() supports fixed-port services and preserves a newer replacement when an older scope exits", async () => {
  const options = isolatedOptions("register-replace")
  const filePath = Portless.urlPath("stt", options.runtimeDir)
  const firstReady = Promise.withResolvers<void>()
  const firstStop = Promise.withResolvers<void>()
  const secondReady = Promise.withResolvers<void>()
  const secondStop = Promise.withResolvers<void>()

  const first = Effect.runPromise(
    Effect.scoped(
      Effect.gen(function* () {
        yield* Portless.register("stt", "http://127.0.0.1:4318", options)
        firstReady.resolve()
        yield* Effect.promise(() => firstStop.promise)
      })
    )
  )

  const second = Effect.runPromise(
    Effect.scoped(
      Effect.gen(function* () {
        yield* Effect.promise(() => firstReady.promise)
        yield* Portless.register("stt", "http://127.0.0.1:4319", options)
        secondReady.resolve()
        yield* Effect.promise(() => secondStop.promise)
      })
    )
  )

  try {
    await secondReady.promise
    expect(await Effect.runPromise(Portless.readUrl("stt", options))).toEqual(Option.some("http://127.0.0.1:4319"))
    expect(readFileSync(filePath, "utf8")).toBe("http://127.0.0.1:4319\n")

    firstStop.resolve()
    await first

    expect(existsSync(filePath)).toBe(true)
    expect(readFileSync(filePath, "utf8")).toBe("http://127.0.0.1:4319\n")
    expect(await Effect.runPromise(Portless.readUrl("stt", options))).toEqual(Option.some("http://127.0.0.1:4319"))
    const live = await Effect.runPromise(Portless.list(options))
    expect(live).toHaveLength(1)
    expect(live[0]?.url).toBe("http://127.0.0.1:4319")
  } finally {
    firstStop.resolve()
    secondStop.resolve()
    await Promise.all([first, second])
  }

  expect(existsSync(filePath)).toBe(false)
  expect(await Effect.runPromise(Portless.readUrl("stt", options))).toEqual(Option.none())
  const history = await Effect.runPromise(Portless.events("stt", options))
  expect(history.map((event) => event.kind)).toEqual(["stopped", "stopped", "started", "started"])
})

test("readUrl and list prune dead PIDs, log stale events, and remove stale .url projections", async () => {
  const options = isolatedOptions("dead-pid")
  const deadPid = await spawnExitedPid()
  const dbPath = Portless.registryPath(options.stateDir)
  const staleUrlFile = Portless.urlPath("ghost", options.runtimeDir)

  // Seed registry schema via a live service, then inject two dead-PID rows directly.
  await Effect.runPromise(Effect.scoped(Portless.register("seed", "http://127.0.0.1:9000", options)))
  mkdirSync(options.runtimeDir ?? "", { recursive: true })
  writeFileSync(staleUrlFile, "http://127.0.0.1:4999\n")
  const listStaleFile = Portless.urlPath("phantom", options.runtimeDir)
  writeFileSync(listStaleFile, "http://127.0.0.1:4998\n")

  const db = new Database(dbPath)
  try {
    db.run(
      "INSERT INTO services (name, instance_id, url, pid, started_at) VALUES (?, ?, ?, ?, ?)",
      ["ghost", "dead-inst-1", "http://127.0.0.1:4999", deadPid, Date.now() - 10_000]
    )
    db.run(
      "INSERT INTO services (name, instance_id, url, pid, started_at) VALUES (?, ?, ?, ?, ?)",
      ["phantom", "dead-inst-2", "http://127.0.0.1:4998", deadPid, Date.now() - 10_000]
    )
  } finally {
    db.close()
  }

  expect(await Effect.runPromise(Portless.readUrl("ghost", options))).toEqual(Option.none())
  expect(existsSync(staleUrlFile)).toBe(false)
  const ghostEvents = await Effect.runPromise(Portless.events("ghost", options))
  expect(ghostEvents.map((event) => event.kind)).toEqual(["stale"])

  await Effect.runPromise(
    Effect.scoped(
      Effect.gen(function* () {
        yield* Portless.register("alive", "http://127.0.0.1:5001", options)
        const entries = yield* Portless.list(options)
        expect(entries.map((entry) => entry.name)).toEqual(["alive"])
      })
    )
  )
  expect(existsSync(listStaleFile)).toBe(false)
  const phantomEvents = await Effect.runPromise(Portless.events("phantom", options))
  expect(phantomEvents.map((event) => event.kind)).toEqual(["stale"])
})

test("readUrl returns none when registry does not exist and fails with PortlessError when unreadable", async () => {
  const missingOptions = isolatedOptions("missing-db")
  expect(await Effect.runPromise(Portless.readUrl("missing", missingOptions))).toEqual(Option.none())
  expect(await Effect.runPromise(Portless.list(missingOptions))).toEqual([])
  expect(await Effect.runPromise(Portless.events(missingOptions))).toEqual([])

  const brokenOptions = isolatedOptions("broken-db")
  const dbPath = Portless.registryPath(brokenOptions.stateDir)
  mkdirSync(dbPath, { recursive: true })
  const error = await Effect.runPromise(Effect.flip(Portless.readUrl("anything", brokenOptions)))
  expect(error).toBeInstanceOf(Portless.PortlessError)
  expect(error.path).toBe(dbPath)
})

test("recordEvent, trackConnection, and trackRequests log opt-in events in SQLite", async () => {
  const options = isolatedOptions("tracking")

  await Effect.runPromise(
    Effect.scoped(
      Effect.gen(function* () {
        yield* Portless.register("api", "http://127.0.0.1:7777", options)
        yield* Portless.recordEvent("api", "custom", "hello", options)
        yield* Effect.scoped(Portless.trackConnection("api", "client-1", options))
      })
    )
  )

  const routes = [
    HttpRouter.route(
      "GET",
      "/ping",
      Portless.trackRequests("api", options)(Portless.loopbackOnly(HttpServerResponse.text("pong")))
    ),
  ]
  const http = HttpRouter.toWebHandler(HttpRouter.addAll(routes), { disableLogger: true })
  try {
    const response = await http.handler(new Request("http://127.0.0.1/ping", { headers: { host: "127.0.0.1" } }))
    expect(response.status).toBe(200)
    expect(await response.text()).toBe("pong")
  } finally {
    await http.dispose()
  }

  const allEvents = await Effect.runPromise(Portless.events("api", options))
  expect(allEvents.map((event) => event.kind)).toEqual([
    "request",
    "stopped",
    "disconnected",
    "connected",
    "custom",
    "started",
  ])
  expect(Option.getOrElse(allEvents[0]?.detail ?? Option.none(), () => "")).toContain("GET /ping 200")

  const limited = await Effect.runPromise(Portless.events("api", { ...options, limit: 2 }))
  expect(limited).toHaveLength(2)
  expect(limited.map((event) => event.kind)).toEqual(["request", "stopped"])
})

test("elib portless ls and events report live services and history from XDG_STATE_HOME", async () => {
  const stateHome = join(temp, "cli", "state-home")
  const runtimeDir = join(temp, "cli", "runtime")
  const options: Portless.RegistryOptions = {
    stateDir: join(stateHome, "portless"),
    runtimeDir,
  }
  const server = startServer("cli-ok", "demo", options)
  try {
    const url = await server.ready
    const lsOut = await runElib(["portless", "ls"], stateHome, runtimeDir)
    expect(lsOut.code).toBe(0)
    expect(lsOut.stdout).toContain("demo")
    expect(lsOut.stdout).toContain(url)
    expect(lsOut.stdout).toContain(String(process.pid))

    const lsJson = await runElib(["portless", "ls", "--json"], stateHome, runtimeDir)
    expect(lsJson.code).toBe(0)
    const parsedServices = JSON.parse(lsJson.stdout) as ReadonlyArray<Portless.ServiceEntry>
    expect(parsedServices).toHaveLength(1)
    expect(parsedServices[0]?.name).toBe("demo")
    expect(parsedServices[0]?.url).toBe(url)

    const eventsOut = await runElib(["portless", "events", "demo", "--json"], stateHome, runtimeDir)
    expect(eventsOut.code).toBe(0)
    const parsedEvents = JSON.parse(eventsOut.stdout) as ReadonlyArray<{ readonly kind: string; readonly name: string }>
    expect(parsedEvents.map((event) => event.kind)).toEqual(["started"])
  } finally {
    server.stop()
    await server.running
  }

  const afterStop = await runElib(["portless", "events", "demo"], stateHome, runtimeDir)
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
