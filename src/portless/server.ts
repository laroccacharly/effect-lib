import { BunHttpServer } from "@effect/platform-bun"
import { Context, Effect, Layer, Option } from "effect"
import { HttpRouter, HttpServer } from "effect/http"
import type { SocketAddress } from "effect/net/NetAddress"
import { ANY_PORT, LOCAL_HOST } from "./constants.ts"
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

// Bun options a daemon may tune. The hostname and port stay the library's: 127.0.0.1 at the service's own port.
export interface ServerOptions {
  readonly maxRequestBodySize?: number
  readonly idleTimeout?: number
}

const bunServer = (server: ServerOptions, port: number) =>
  BunHttpServer.layer({ ...server, hostname: LOCAL_HOST, port })

// The port `name` used last, so its URL survives a restart; a port the OS picks on its first start, or when another
// process took the old one meanwhile (Bun.serve dies on a taken port, so any failure to bind it falls back).
const stableHttpServer = (name: string, server: ServerOptions) =>
  // oxlint-disable-next-line ts-lint/no-layer-unwrap -- chooses between reusing the last port with fallback and picking any port.
  Layer.unwrap(
    Effect.gen(function* () {
      const registry = yield* Registry
      const lastPort = yield* registry.lastPort(name)
      return Option.match(lastPort, {
        onNone: () => bunServer(server, ANY_PORT),
        onSome: (port) => bunServer(server, port).pipe(Layer.catchCause(() => bunServer(server, ANY_PORT))),
      })
    }),
  )

// An HttpServer on 127.0.0.1 at `name`'s stable port, and its URL.
const localServerLayer = (name: string, server: ServerOptions) =>
  Layer.effect(
    LocalServer,
    Effect.gen(function* () {
      const server = yield* HttpServer.HttpServer
      return LocalServer.of({
        address: server.address,
        url: HttpServer.formatAddress(server.address),
      })
    }),
  ).pipe(Layer.provideMerge(stableHttpServer(name, server)))

// Registers the running LocalServer as `name` for the layer's lifetime.
const register = (name: string): Layer.Layer<never, RegistryError | UrlFileError, LocalServer | Registry> =>
  Layer.effectDiscard(
    Effect.gen(function* () {
      const server = yield* LocalServer
      const registry = yield* Registry
      yield* registry.register(name, server.url)
    }).pipe(Effect.withSpan("portless.register")),
  )

export interface ServeAppOptions {
  readonly disableLogger?: boolean
  readonly disableListenLog?: boolean
  readonly server?: ServerOptions
}

// Serves `app` (an `HttpRouter` or `HttpApiBuilder` layer) on 127.0.0.1, behind `loopbackMiddleware`, registered as `name`.
// It binds the port `name` used last, so a browser tab or bookmark on its URL keeps working across restarts.
// The URL file appears once the routes answer and goes before the server drains, so a client never finds a dead or
// half-mounted server. Provides LocalServer and HttpServer; the app provides the Registry.
export const serveApp = <A, E, R>(
  name: string,
  app: Layer.Layer<A, E, R>,
  { server = {}, ...serveOptions }: ServeAppOptions = {},
) =>
  register(name).pipe(
    Layer.provide(HttpRouter.serve(app, { ...serveOptions, middleware: loopbackMiddleware })),
    Layer.provideMerge(localServerLayer(name, server)),
  )
