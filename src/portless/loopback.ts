import { Effect, Option } from "effect"
import { HttpServerRequest, HttpServerResponse } from "effect/http"
import { FORBIDDEN_STATUS, LOOPBACK_HOST } from "./constants.ts"
import { CROSS_ORIGIN_MESSAGE, NON_LOOPBACK_HOST_MESSAGE } from "./errors.ts"

export type LoopbackHandler<E = never, R = never> =
  | HttpServerResponse.HttpServerResponse
  | Effect.Effect<HttpServerResponse.HttpServerResponse, E, R>
  | ((request: HttpServerRequest.HttpServerRequest) => Effect.Effect<HttpServerResponse.HttpServerResponse, E, R>)

export const isLoopbackHost = (host: string): boolean => LOOPBACK_HOST.test(host)

const forbidden = (message: string) => HttpServerResponse.jsonUnsafe({ message }, { status: FORBIDDEN_STATUS })

const rejectionFor = (request: HttpServerRequest.HttpServerRequest): Option.Option<HttpServerResponse.HttpServerResponse> => {
  if (request.headers["origin"] !== undefined) {
    return Option.some(forbidden(CROSS_ORIGIN_MESSAGE))
  }
  const host = request.headers["host"]
  if (host !== undefined && !isLoopbackHost(host)) {
    return Option.some(forbidden(NON_LOOPBACK_HOST_MESSAGE))
  }
  return Option.none()
}

const runRouteHandler = <E, R>(
  handler: LoopbackHandler<E, R>,
  request: HttpServerRequest.HttpServerRequest
): Effect.Effect<HttpServerResponse.HttpServerResponse, E, R> => {
  if (HttpServerResponse.isHttpServerResponse(handler)) {
    return Effect.succeed(handler)
  }
  if (Effect.isEffect(handler)) {
    return handler
  }
  return handler(request)
}

// Rejects requests with a browser Origin header or a non-loopback Host header with 403.
export const loopbackOnly =
  <E = never, R = never>(handler: LoopbackHandler<E, R>) =>
  (request: HttpServerRequest.HttpServerRequest): Effect.Effect<HttpServerResponse.HttpServerResponse, E, R> =>
    Option.match(rejectionFor(request), {
      onNone: () => runRouteHandler(handler, request),
      onSome: (response) => Effect.succeed(response),
    })

// `loopbackOnly` for a whole app: `HttpRouter.serve(routes, { middleware: loopbackMiddleware })`.
export const loopbackMiddleware = <E, R>(
  app: Effect.Effect<HttpServerResponse.HttpServerResponse, E, R>
): Effect.Effect<HttpServerResponse.HttpServerResponse, E, R | HttpServerRequest.HttpServerRequest> =>
  HttpServerRequest.HttpServerRequest.use(loopbackOnly(app))
