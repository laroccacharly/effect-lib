// A local daemon on a random port that other programs find by name, and a client for it:
//
//   bun examples/portless.ts serve     binds 127.0.0.1:0 and registers as "greeter" until Ctrl-C
//   bun examples/portless.ts call      finds "greeter" through ~/.portless/greeter.url and calls GET /hello
//   bun src/cli.ts portless ls         lists the live services; `bun src/cli.ts portless events` shows their history
//
// Set PORTLESS_DIR to keep the registry and the URL files somewhere other than ~/.portless.
// A QML widget or a shell script reads the same file: `curl "$(cat ~/.portless/greeter.url)/hello"`.

import { BunRuntime, BunServices } from "@effect/platform-bun"
import { Effect, Layer } from "effect"
import { FetchHttpClient, HttpClient, HttpRouter, HttpServerResponse } from "effect/http"
import * as Portless from "effect-lib/portless"
import { discover } from "effect-lib/portless/client"

const SERVICE = "greeter"

const routes = HttpRouter.add("GET", "/hello", HttpServerResponse.jsonUnsafe({ message: "hello from portless" }))

// Read bottom up: bind a port, mount the routes behind the loopback guard, then register.
// Registering last means the URL file appears only once the routes answer, and goes first on shutdown.
const server = Portless.register(SERVICE).pipe(
  Layer.provide(HttpRouter.serve(routes, { middleware: Portless.loopbackMiddleware })),
  Layer.provide(Portless.serve()),
  Layer.provide(Portless.registryLayer())
)

// GREETER_URL, when set, wins over the URL file, to point the client at a server elsewhere.
const call = Effect.gen(function* () {
  const url = yield* discover(SERVICE, { overrideEnv: "GREETER_URL" })
  const response = yield* HttpClient.get(`${url}/hello`)
  const body = yield* response.json
  yield* Effect.log(body)
})

const main = Effect.gen(function* () {
  if (process.argv[2] === "call") {
    return yield* call
  }
  return yield* Layer.launch(server)
})

main.pipe(Effect.provide([BunServices.layer, FetchHttpClient.layer]), BunRuntime.runMain)
