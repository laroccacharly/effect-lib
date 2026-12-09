import { BunHttpServer } from "@effect/platform-bun"
import { Context, Effect, Layer } from "effect"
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

// Registers the running LocalServer as `name` for the layer's lifetime. Layered above `HttpRouter.serve`,
// the routes are mounted before `<name>.url` appears, and it is removed before the server drains.
export const register = (name: string): Layer.Layer<never, RegistryError | UrlFileError, LocalServer | Registry> =>
  Layer.effectDiscard(
    Effect.gen(function* () {
      const server = yield* LocalServer
      const registry = yield* Registry
      yield* registry.register(name, server.url)
    }).pipe(Effect.withSpan("portless.register"))
  )

// Binds 127.0.0.1:0 and provides LocalServer and HttpServer; with a `name`, also registers it as soon as it is bound.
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
  return register(name).pipe(Layer.provideMerge(base))
}
