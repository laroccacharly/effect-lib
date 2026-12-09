import { BunHttpServer } from "@effect/platform-bun"
import { Context, Effect, Layer } from "effect"
import { HttpRouter, HttpServer } from "effect/http"
import type { SocketAddress } from "effect/net/NetAddress"
import { LOCAL_HOST } from "./constants.ts"
import { loopbackMiddleware } from "./loopback.ts"
import type { RegistryError, UrlFileError } from "./errors.ts"
import { Registry } from "./registry.ts"

export class LocalServer extends Context.Service<
  LocalServer,
  {
    readonly address: SocketAddress
    readonly url: string
  }
>()("effect-lib/portless/server/LocalServer") {}

// Bun options a daemon may tune. The hostname and port stay fixed: 127.0.0.1 at a port the OS picks.
export interface ServerOptions {
  readonly maxRequestBodySize?: number
  readonly idleTimeout?: number
}

// An HttpServer on 127.0.0.1 at a port the OS picks, and its URL.
const localServerLayer = (server: ServerOptions) =>
  Layer.effect(
    LocalServer,
    Effect.gen(function* () {
      const server = yield* HttpServer.HttpServer
      return LocalServer.of({
        address: server.address,
        url: HttpServer.formatAddress(server.address),
      })
    })
  ).pipe(Layer.provideMerge(BunHttpServer.layer({ ...server, hostname: LOCAL_HOST, port: 0 })))

// Registers the running LocalServer as `name` for the layer's lifetime.
const register = (name: string): Layer.Layer<never, RegistryError | UrlFileError, LocalServer | Registry> =>
  Layer.effectDiscard(
    Effect.gen(function* () {
      const server = yield* LocalServer
      const registry = yield* Registry
      yield* registry.register(name, server.url)
    }).pipe(Effect.withSpan("portless.register"))
  )

export interface ServeAppOptions {
  readonly disableLogger?: boolean
  readonly disableListenLog?: boolean
  readonly server?: ServerOptions
}

// Serves `app` (an `HttpRouter` or `HttpApiBuilder` layer) on 127.0.0.1:0, behind `loopbackMiddleware`, registered as `name`.
// The URL file appears once the routes answer and goes before the server drains, so a client never finds a dead or
// half-mounted server. Provides LocalServer and HttpServer; the app provides the Registry.
export const serveApp = <A, E, R>(name: string, app: Layer.Layer<A, E, R>, { server = {}, ...serveOptions }: ServeAppOptions = {}) =>
  register(name).pipe(
    Layer.provide(HttpRouter.serve(app, { ...serveOptions, middleware: loopbackMiddleware })),
    Layer.provideMerge(localServerLayer(server))
  )
