import { Clock, Effect, type Scope } from "effect"
import type { HttpServerRequest, HttpServerResponse } from "effect/http"
import { EVENT_KIND_CONNECTED, EVENT_KIND_DISCONNECTED, EVENT_KIND_REQUEST } from "./constants.ts"
import type { PortlessError } from "./errors.ts"
import { type LoopbackHandler, runRouteHandler } from "./loopback.ts"
import { recordEvent, type RecordEventOptions, type RegistryOptions } from "./registry.ts"

// Opt-in wrapper for effect/http route handlers that records each completed request in SQLite.
export const trackRequests =
  (name: string, options?: RegistryOptions) =>
  <E = never, R = never>(handler: LoopbackHandler<E, R>) =>
  (request: HttpServerRequest.HttpServerRequest): Effect.Effect<HttpServerResponse.HttpServerResponse, E, R> =>
    Effect.gen(function* () {
      const startedAt = yield* Clock.currentTimeMillis
      const response = yield* runRouteHandler(handler, request)
      const elapsedMs = (yield* Clock.currentTimeMillis) - startedAt
      const detail = `${request.method} ${request.url} ${response.status} (${elapsedMs}ms)`
      yield* recordEvent(name, EVENT_KIND_REQUEST, detail, options).pipe(Effect.ignore)
      return response
    })

// Opt-in scoped helper that records client connect/disconnect events in SQLite.
export const trackConnection: (
  name: string,
  detail?: string,
  options?: RecordEventOptions
) => Effect.Effect<void, PortlessError, Scope.Scope> = Effect.fnUntraced(function* (
  name: string,
  detail?: string,
  options?: RecordEventOptions
) {
  yield* Effect.acquireRelease(
    recordEvent(name, EVENT_KIND_CONNECTED, detail, options),
    () => recordEvent(name, EVENT_KIND_DISCONNECTED, detail, options).pipe(Effect.ignore)
  )
})
