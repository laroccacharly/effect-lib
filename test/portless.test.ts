import { afterAll, expect, test } from "bun:test"
import { existsSync, mkdirSync, mkdtempSync, rmSync, statSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { Effect, Option } from "effect"
import { HttpRouter, HttpServer, HttpServerResponse } from "effect/http"
import * as Portless from "../src/portless/index.ts"

const temp = mkdtempSync(join(tmpdir(), "portless-test-"))
afterAll(() => rmSync(temp, { recursive: true, force: true }))

const startServer = (body: string) => {
  const ready = Promise.withResolvers<string>()
  const stop = Promise.withResolvers<void>()
  const running = Effect.runPromise(Effect.scoped(Effect.gen(function* () {
    const server = yield* HttpServer.HttpServer
    const local = yield* Portless.LocalServer
    expect(local.address).toEqual(server.address)
    yield* server.serve(Effect.succeed(HttpServerResponse.text(body)))
    ready.resolve(local.url)
    yield* Effect.promise(() => stop.promise)
  })).pipe(Effect.provide(Portless.layer())))
  running.catch(ready.reject)
  return { ready: ready.promise, stop: () => stop.resolve(), running }
}

const startPublishedServer = (name: string, body: string, runtimeDir: string) => {
  const ready = Promise.withResolvers<string>()
  const stop = Promise.withResolvers<void>()
  const running = Effect.runPromise(Effect.scoped(Effect.gen(function* () {
    const server = yield* HttpServer.HttpServer
    const local = yield* Portless.LocalServer
    yield* server.serve(Effect.succeed(HttpServerResponse.text(body)))
    ready.resolve(local.url)
    yield* Effect.promise(() => stop.promise)
  })).pipe(Effect.provide(Portless.published(name, { runtimeDir }))))
  running.catch(ready.reject)
  return { ready: ready.promise, stop: () => stop.resolve(), running }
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

test("independent scoped servers use distinct loopback ports and serve requests", async () => {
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

test("published writes a 0600 url file for the live server and removes it on scope close", async () => {
  const runtimeDir = join(temp, "published")
  const filePath = Portless.urlPath("widget", runtimeDir)
  const server = startPublishedServer("widget", "hello", runtimeDir)
  try {
    const url = await server.ready
    expect(existsSync(filePath)).toBe(true)
    expect(statSync(filePath).mode & 0o777).toBe(0o600)
    expect(await Effect.runPromise(Portless.readUrl("widget", { runtimeDir }))).toEqual(Option.some(url))
    expect(await (await fetch(url)).text()).toBe("hello")
  } finally {
    server.stop()
    await server.running
  }
  expect(existsSync(filePath)).toBe(false)
  expect(await Effect.runPromise(Portless.readUrl("widget", { runtimeDir }))).toEqual(Option.none())
})

test("published leaves a replacement url file intact when an older server exits", async () => {
  const runtimeDir = join(temp, "replace")
  const filePath = Portless.urlPath("daemon", runtimeDir)
  const first = startPublishedServer("daemon", "first", runtimeDir)
  const servers = [first]
  try {
    const firstUrl = await first.ready
    expect(await Effect.runPromise(Portless.readUrl("daemon", { runtimeDir }))).toEqual(Option.some(firstUrl))

    const second = startPublishedServer("daemon", "second", runtimeDir)
    servers.push(second)
    const secondUrl = await second.ready
    expect(secondUrl).not.toBe(firstUrl)
    expect(await Effect.runPromise(Portless.readUrl("daemon", { runtimeDir }))).toEqual(Option.some(secondUrl))

    first.stop()
    await first.running

    expect(existsSync(filePath)).toBe(true)
    expect(await Effect.runPromise(Portless.readUrl("daemon", { runtimeDir }))).toEqual(Option.some(secondUrl))
    expect(await (await fetch(secondUrl)).text()).toBe("second")
  } finally {
    for (const server of servers) {
      server.stop()
    }
    await Promise.all(servers.map((server) => server.running))
  }
  expect(existsSync(filePath)).toBe(false)
})

test("announce publishes LocalServer url within a scope and cleans it up", async () => {
  const runtimeDir = join(temp, "announce")
  const filePath = Portless.urlPath("announced", runtimeDir)
  await Effect.runPromise(
    Effect.scoped(
      Effect.gen(function* () {
        const local = yield* Portless.LocalServer
        yield* Portless.announce("announced", { runtimeDir })
        expect(statSync(filePath).mode & 0o777).toBe(0o600)
        expect(yield* Portless.readUrl("announced", { runtimeDir })).toEqual(Option.some(local.url))
      })
    ).pipe(Effect.provide(Portless.layer()))
  )
  expect(existsSync(filePath)).toBe(false)
})

test("readUrl returns none when missing or empty, and fails with PortlessError when unreadable", async () => {
  const runtimeDir = join(temp, "read-url")
  mkdirSync(runtimeDir, { recursive: true })
  expect(await Effect.runPromise(Portless.readUrl("missing", { runtimeDir }))).toEqual(Option.none())

  writeFileSync(Portless.urlPath("empty", runtimeDir), "   \n\t ")
  expect(await Effect.runPromise(Portless.readUrl("empty", { runtimeDir }))).toEqual(Option.none())

  const dirPath = Portless.urlPath("not-a-file", runtimeDir)
  mkdirSync(dirPath)
  const error = await Effect.runPromise(Effect.flip(Portless.readUrl("not-a-file", { runtimeDir })))
  expect(error).toBeInstanceOf(Portless.PortlessError)
  expect(error.path).toBe(dirPath)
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
