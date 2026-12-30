import { afterAll, beforeEach, expect, test } from "bun:test"
import { Array, ConfigProvider, Effect, Layer, Schema } from "effect"
import { FetchHttpClient } from "effect/http"
import { envOnlyLayer, layer as keyringLayer, memoryKeyring } from "../src/credentials/index.ts"
import { layer, Push } from "../src/push/index.ts"

interface Received {
  readonly method: string
  readonly path: string
  readonly body: Record<string, string>
}

// A stand-in Pushover that records what it receives and answers with `status` and `answer`.
let received: Array<Received> = []
let status = 200
let answer: object = { status: 1, request: "r" }
const Body = Schema.Record(Schema.String, Schema.String)
const decodeBody = Schema.decodeUnknownSync(Body)
const server = Bun.serve({
  port: 0,
  fetch: (request) =>
    request.json().then((body) => {
      received.push({ method: request.method, path: new URL(request.url).pathname, body: decodeBody(body) })
      return Response.json(answer, { status })
    }),
})
afterAll(() => server.stop(true))
beforeEach(() => {
  received = []
  status = 200
  answer = { status: 1, request: "r" }
})

const credentials = { PUSH_APP_TOKEN: "app-token", PUSH_USER_KEY: "user-key" }

const run = <A, E>(effect: Effect.Effect<A, E, Push>, keyring: Record<string, string> = credentials) =>
  effect.pipe(
    Effect.provide(
      layer({ origin: server.url.origin }).pipe(
        Layer.provide([FetchHttpClient.layer, keyringLayer(memoryKeyring(keyring))]),
      ),
    ),
    Effect.provideService(ConfigProvider.ConfigProvider, ConfigProvider.fromEnvRecord({})),
    Effect.runPromise,
  )

// Like on a Worker: no keyring, every credential from `env` through Config.
const runOnWorker = <A, E>(effect: Effect.Effect<A, E, Push>, env: Record<string, string>) =>
  effect.pipe(
    Effect.provide(layer({ origin: server.url.origin }).pipe(Layer.provide([FetchHttpClient.layer, envOnlyLayer]))),
    Effect.provideService(ConfigProvider.ConfigProvider, ConfigProvider.fromUnknown(env)),
    Effect.runPromise,
  )

test("posts the message and title with the credentials to /1/messages.json", () =>
  run(
    Effect.gen(function* () {
      yield* Push.use((push) => push.notify("Plug unreachable", { title: "humi" }))
      expect(received).toEqual([
        {
          method: "POST",
          path: "/1/messages.json",
          body: { token: "app-token", user: "user-key", message: "Plug unreachable", title: "humi" },
        },
      ])
    }),
  ))

test("a rejected message fails with Pushover's reasons", () => {
  status = 400
  answer = { status: 0, errors: ["user identifier is invalid"] }
  return run(
    Effect.gen(function* () {
      const error = yield* Effect.flip(Push.use((push) => push.notify("hi")))
      expect(error._tag).toBe("PushError")
      expect(error.message).toContain("user identifier is invalid")
    }),
  )
})

test("missing credentials fail before calling Pushover", () =>
  run(
    Effect.gen(function* () {
      const error = yield* Effect.flip(Push.use((push) => push.notify("hi")))
      expect(error._tag).toBe("CredentialsError")
      expect(received).toEqual([])
    }),
    {},
  ))

test("with envOnlyLayer, like on a Worker, both credentials come from the Config", () =>
  runOnWorker(
    Effect.gen(function* () {
      yield* Push.use((push) => push.notify("from a Worker"))
      expect(Array.map(received, ({ body }) => body)).toEqual([
        { token: "app-token", user: "user-key", message: "from a Worker" },
      ])
    }),
    credentials,
  ))

test("with envOnlyLayer, a credential missing from the Config fails without a keyring", () =>
  runOnWorker(
    Effect.gen(function* () {
      const error = yield* Effect.flip(Push.use((push) => push.notify("hi")))
      expect(error._tag).toBe("CredentialsError")
      expect(received).toEqual([])
    }),
    { PUSH_APP_TOKEN: "app-token" },
  ))
