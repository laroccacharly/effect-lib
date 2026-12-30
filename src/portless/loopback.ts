import { Effect, Option } from "effect"
import { HttpServerRequest, HttpServerResponse } from "effect/http"
import { FORBIDDEN_STATUS, LOOPBACK_HOST } from "./constants.ts"
import { CROSS_ORIGIN_MESSAGE, NON_LOOPBACK_HOST_MESSAGE } from "./errors.ts"

type LoopbackHandler<E = never, R = never> =
  | HttpServerResponse.HttpServerResponse
  | Effect.Effect<HttpServerResponse.HttpServerResponse, E, R>
  | ((request: HttpServerRequest.HttpServerRequest) => Effect.Effect<HttpServerResponse.HttpServerResponse, E, R>)

const isLoopbackHost = (host: string): boolean => LOOPBACK_HOST.test(host)

const forbidden = (message: string) => HttpServerResponse.jsonUnsafe({ message }, { status: FORBIDDEN_STATUS })

// A page the server itself served, so its UI can call its API; another site's page sends a different Origin.
const isSameOrigin = (origin: string, host: Option.Option<string>): boolean =>
  host.pipe(
    Option.map((value) => `http://${value}`),
    Option.contains(origin),
  )

const rejectionFor = (
  request: HttpServerRequest.HttpServerRequest,
): Option.Option<HttpServerResponse.HttpServerResponse> => {
  const host = Option.fromUndefinedOr(request.headers["host"])
  if (Option.isSome(host) && !isLoopbackHost(host.value)) {
    return Option.some(forbidden(NON_LOOPBACK_HOST_MESSAGE))
  }
  const origin = request.headers["origin"]
  if (origin !== undefined && !isSameOrigin(origin, host)) {
    return Option.some(forbidden(CROSS_ORIGIN_MESSAGE))
  }
  return Option.none()
}

const runRouteHandler = <E, R>(
  handler: LoopbackHandler<E, R>,
  request: HttpServerRequest.HttpServerRequest,
): Effect.Effect<HttpServerResponse.HttpServerResponse, E, R> => {
  if (HttpServerResponse.isHttpServerResponse(handler)) {
    return Effect.succeed(handler)
  }
  if (Effect.isEffect(handler)) {
    return handler
  }
  return handler(request)
}

// Rejects with 403 a cross-origin browser request, and a non-loopback Host header (DNS rebinding). Clients without an
// Origin, and the pages the server serves itself, pass.
export const loopbackOnly =
  <E = never, R = never>(handler: LoopbackHandler<E, R>) =>
  (request: HttpServerRequest.HttpServerRequest): Effect.Effect<HttpServerResponse.HttpServerResponse, E, R> =>
    Option.match(rejectionFor(request), {
      onNone: () => runRouteHandler(handler, request),
      onSome: (response) => Effect.succeed(response),
    })

// `loopbackOnly` for a whole app: `HttpRouter.serve(routes, { middleware: loopbackMiddleware })`.
export const loopbackMiddleware = <E, R>(
  app: Effect.Effect<HttpServerResponse.HttpServerResponse, E, R>,
): Effect.Effect<HttpServerResponse.HttpServerResponse, E, R | HttpServerRequest.HttpServerRequest> =>
  HttpServerRequest.HttpServerRequest.use(loopbackOnly(app))
