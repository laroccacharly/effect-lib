import { BunHttpServer } from "@effect/platform-bun"
import { Context, Effect, Layer } from "effect"
import { HttpServer } from "effect/http"
import type { SocketAddress } from "effect/net/NetAddress"
import { LOCAL_HOST } from "./constants.ts"
import type { PortlessError } from "./errors.ts"
import { register, type RegistryOptions } from "./registry.ts"

export class LocalServer extends Context.Service<LocalServer, {
  readonly address: SocketAddress
  readonly url: string
}>()("effect-lib/portless/LocalServer") {}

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

// Binds 127.0.0.1:0 and provides LocalServer + HttpServer; when `name` is given, also registers in SQLite and projects `<name>.url`.
export function serve(): EphemeralServerLayer
export function serve(
  name: string,
  options?: RegistryOptions
): Layer.Layer<Layer.Success<EphemeralServerLayer>, Layer.Error<EphemeralServerLayer> | PortlessError>
export function serve(
  name?: string,
  options?: RegistryOptions
): Layer.Layer<Layer.Success<EphemeralServerLayer>, Layer.Error<EphemeralServerLayer> | PortlessError> {
  const base = ephemeralServerLayer()
  if (name === undefined) {
    return base
  }
  return base.pipe(Layer.tap((context) => register(name, Context.get(context, LocalServer).url, options)))
}
