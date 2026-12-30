import { afterAll, beforeEach, expect, test } from "bun:test"
import { hostname } from "node:os"
import { Array, ConfigProvider, type Duration, Effect, Layer, Option, Schema } from "effect"
import { FetchHttpClient } from "effect/http"
import { layer as keyringLayer, memoryKeyring } from "../src/credentials/index.ts"
import { heartbeat, layer, PulseClient } from "../src/pulse/index.ts"

interface Received {
  readonly method: string
  readonly path: string
  readonly authorization: Option.Option<string>
  readonly body: { host: string }
}

// A stand-in pulse server that records what it receives and answers with `status`.
let received: Array<Received> = []
let status = 200
const decodeBody = Schema.decodeUnknownSync(Schema.Struct({ host: Schema.String }))
const server = Bun.serve({
  port: 0,
  fetch: (request) =>
    request.json().then((body) => {
      received.push({
        method: request.method,
        path: new URL(request.url).pathname,
        authorization: Option.fromNullOr(request.headers.get("authorization")),
        body: decodeBody(body),
      })
      return new Response("", { status })
    }),
})
afterAll(() => server.stop(true))
beforeEach(() => {
  received = []
  status = 200
})

const run = <A, E>(
  effect: Effect.Effect<A, E, PulseClient>,
  keyring: Record<string, string> = { PULSE_API_KEY: "test-key" },
) =>
  effect.pipe(
    Effect.provide(
      layer({ origin: server.url.origin }).pipe(
        Layer.provide([FetchHttpClient.layer, keyringLayer(memoryKeyring(keyring))]),
      ),
    ),
    Effect.provideService(ConfigProvider.ConfigProvider, ConfigProvider.fromEnvRecord({})),
    Effect.runPromise,
  )

const ping = (host?: string) => PulseClient.use((client) => client.ping(host))

test("posts the host to /api/ping with the API key as a bearer token", () =>
  run(
    Effect.gen(function* () {
      yield* ping("box-a")
      expect(received).toEqual([
        { method: "POST", path: "/api/ping", authorization: Option.some("Bearer test-key"), body: { host: "box-a" } },
      ])
    }),
  ))

test("defaults the host to this machine's hostname", () =>
  run(
    Effect.gen(function* () {
      yield* ping()
      expect(received[0]?.body).toEqual({ host: hostname() })
    }),
  ))

test("a server error fails with a PulseError", () => {
  status = 401
  return run(
    Effect.gen(function* () {
      const error = yield* Effect.flip(ping("box-a"))
      expect(error._tag).toBe("PulseError")
      expect(error.message).toContain("box-a")
    }),
  )
})

test("a missing API key fails before calling the server", () =>
  run(
    Effect.gen(function* () {
      const error = yield* Effect.flip(ping("box-a"))
      expect(error._tag).toBe("CredentialsError")
      expect(received).toEqual([])
    }),
    {},
  ))

// Keeps the heartbeat layer up while `during` runs.
const withHeartbeat = <A, E>(during: Effect.Effect<A, E>, interval: Duration.Input = 20) =>
  during.pipe(
    Effect.provide(
      heartbeat({ origin: server.url.origin, host: "box-a", interval, retryDelay: 5 }).pipe(
        Layer.provide([FetchHttpClient.layer, keyringLayer(memoryKeyring({ PULSE_API_KEY: "test-key" }))]),
      ),
    ),
    Effect.provideService(ConfigProvider.ConfigProvider, ConfigProvider.fromEnvRecord({})),
  )

test("heartbeat pings right away and then on every interval", () =>
  Effect.gen(function* () {
    yield* withHeartbeat(Effect.sleep(70))
    expect(received.length).toBeGreaterThanOrEqual(3)
    expect(Array.every(received, (request) => request.body.host === "box-a")).toBe(true)
  }).pipe(Effect.runPromise))

test("heartbeat retries a failed ping before the next interval", () =>
  Effect.gen(function* () {
    status = 500
    const recover = Effect.sleep(12).pipe(Effect.andThen(Effect.sync(() => (status = 200))))
    yield* withHeartbeat(Effect.all([Effect.sleep(50), recover], { concurrency: 2 }), 60_000)
    expect(received.length).toBeGreaterThanOrEqual(2)
    expect(received.length).toBeLessThan(10)
  }).pipe(Effect.runPromise))

test("heartbeat keeps pinging after a failed ping and stops with its scope", () =>
  Effect.gen(function* () {
    status = 500
    yield* withHeartbeat(Effect.sleep(50))
    // Let a request already in flight when the scope closed land first.
    yield* Effect.sleep(10)
    const count = received.length
    expect(count).toBeGreaterThanOrEqual(2)
    yield* Effect.sleep(60)
    expect(received.length).toBe(count)
  }).pipe(Effect.runPromise))
