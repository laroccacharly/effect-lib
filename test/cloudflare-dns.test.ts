import { afterAll, beforeEach, expect, test } from "bun:test"
import { Array, Effect, Option } from "effect"
import { FetchHttpClient, HttpClient } from "effect/http"
import * as CloudflareDns from "../src/cloudflare-dns/index.ts"
import { isLive } from "./harness.ts"

// Reaches Cloudflare's DNS and a Cloudflare site: LIVE=1 bun test cloudflare-dns
const live = isLive

// The Worker: answers the Host header it was sent, and the query.
const worker = Bun.serve({
  port: 0,
  fetch: (request) => new Response(`${request.headers.get("host")}${new URL(request.url).search}`),
})

// A DNS over HTTPS server that knows worker.test at 127.0.0.1, new.test from the second time it is asked, and fails on broken.test.
const asked: Array<string> = []
const knows = (name: string) =>
  name === "worker.test" || (name === "new.test" && Array.filter(asked, (earlier) => earlier === name).length > 1)
const resolver = Bun.serve({
  port: 0,
  fetch: (request) => {
    const name = new URL(request.url).searchParams.get("name") ?? ""
    asked.push(name)
    if (name === "broken.test") {
      return new Response("resolver down", { status: 500 })
    }
    if (!knows(name)) {
      return Response.json({ Status: 3 })
    }
    return Response.json({ Status: 0, Answer: [{ name, type: 1, TTL: 300, data: "127.0.0.1" }] })
  },
})

const layer = CloudflareDns.layer({ resolver: `http://127.0.0.1:${resolver.port}/dns-query` })

const text = (url: string, options?: Parameters<typeof HttpClient.get>[1]) =>
  HttpClient.get(url, options).pipe(Effect.flatMap((response) => response.text))

const getAll = (urls: ReadonlyArray<string>) => Effect.forEach(urls, (url) => text(url), { concurrency: 1 })

// Through the layer with the local resolver.
const run = <A, E>(effect: Effect.Effect<A, E, HttpClient.HttpClient>) =>
  effect.pipe(Effect.provide(layer), Effect.runPromise)

beforeEach(() => {
  asked.length = 0
})

afterAll(() => Promise.all([worker.stop(true), resolver.stop(true)]))

test("sends a request to the address the resolver gives, naming its host in the Host header", () =>
  run(
    Effect.gen(function* () {
      const answers = yield* getAll([`http://worker.test:${worker.port}/`])
      expect(answers).toEqual([`worker.test:${worker.port}`])
    }),
  ))

test("keeps the request's url params", () =>
  run(
    Effect.gen(function* () {
      const answer = yield* text(`http://worker.test:${worker.port}/`, { urlParams: { version: "1" } })
      expect(answer).toBe(`worker.test:${worker.port}?version=1`)
    }),
  ))

test("asks the resolver once per host while its answer's TTL lasts", () =>
  run(
    Effect.gen(function* () {
      yield* getAll([`http://worker.test:${worker.port}/`, `http://worker.test:${worker.port}/again`])
      expect(asked).toEqual(["worker.test"])
    }),
  ))

test("fails with a transport error on NXDOMAIN without falling back, and resolves once the record appears", () =>
  run(
    Effect.gen(function* () {
      const error = yield* text(`http://new.test:${worker.port}/`).pipe(Effect.flip)
      expect(error._tag).toBe("HttpClientError")
      expect(error.reason._tag).toBe("TransportError")
      expect(error.reason.description).toContain("NXDOMAIN")
      const answered = yield* text(`http://new.test:${worker.port}/`)
      expect(answered).toBe(`new.test:${worker.port}`)
      expect(asked).toEqual(["new.test", "new.test"])
    }),
  ))

test("leaves localhost and addresses to the machine", () =>
  run(
    Effect.gen(function* () {
      yield* getAll([`http://localhost:${worker.port}/`, `http://127.0.0.1:${worker.port}/`])
      expect(asked).toEqual([])
    }),
  ))

test.skipIf(!live)("reaches a Cloudflare site at Cloudflare's address, checking TLS against the hostname", () =>
  text("https://cloudflare.com/cdn-cgi/trace").pipe(
    Effect.map((trace) => expect(trace).toContain("h=cloudflare.com")),
    Effect.provide(CloudflareDns.layer()),
    Effect.runPromise,
  ),
)

// Through the app's own HttpClient, which reaches the local resolver.
const lookup = (hostname: string) =>
  CloudflareDns.lookup(hostname, { resolver: `http://127.0.0.1:${resolver.port}/dns-query` })

test("looks up a host's address, and None for NXDOMAIN or an unavailable resolver", () =>
  Effect.gen(function* () {
    const known = yield* lookup("worker.test")
    const unknown = yield* lookup("unknown.test")
    const broken = yield* lookup("broken.test")
    expect(known).toEqual(Option.some("127.0.0.1"))
    expect(unknown).toEqual(Option.none())
    expect(broken).toEqual(Option.none())
  }).pipe(Effect.provide(FetchHttpClient.layer), Effect.runPromise))
