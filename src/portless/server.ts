import { BunHttpServer } from "@effect/platform-bun"
import { Context, Effect, Layer, type Scope } from "effect"
import { HttpServer } from "effect/http"
import type { SocketAddress } from "effect/net/NetAddress"
import { LOCAL_HOST } from "./constants.ts"
import type { RegistryError, UrlFileError } from "./errors.ts"
import { Registry } from "./registry.ts"

export class LocalServer extends Context.Service<
  LocalServer,
  {
    readonly address: SocketAddress
    readonly url: string
  }
>()("effect-lib/portless/server/LocalServer") {}

const ephemeralServerLayer = () =>
  Layer.effect(
    LocalServer,
    Effect.gen(function* () {
      const server = yield* HttpServer.HttpServer
      return LocalServer.of({
        address: server.address,
        url: HttpServer.formatAddress(server.address),
      })
    })
  ).pipe(Layer.provideMerge(BunHttpServer.layer({ hostname: LOCAL_HOST, port: 0 })))

type EphemeralServerLayer = ReturnType<typeof ephemeralServerLayer>

const registered = Effect.fn("portless.serve.register")(function* (
  name: string,
  server: LocalServer["Service"]
): Effect.fn.Return<void, RegistryError | UrlFileError, Registry | Scope.Scope> {
  const registry = yield* Registry
  yield* registry.register(name, server.url)
})

// Binds 127.0.0.1:0 and provides LocalServer and HttpServer; with a `name`, also registers it in the Registry for the layer's lifetime.
export function serve(): EphemeralServerLayer
export function serve(
  name: string
): Layer.Layer<Layer.Success<EphemeralServerLayer>, Layer.Error<EphemeralServerLayer> | RegistryError | UrlFileError, Registry>
export function serve(
  name?: string
): Layer.Layer<Layer.Success<EphemeralServerLayer>, Layer.Error<EphemeralServerLayer> | RegistryError | UrlFileError, Registry> {
  const base = ephemeralServerLayer()
  if (name === undefined) {
    return base
  }
  return base.pipe(Layer.tap((context) => registered(name, Context.get(context, LocalServer))))
}
