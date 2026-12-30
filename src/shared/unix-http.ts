import { Context, Effect, Layer } from "effect"
import { FetchHttpClient, HttpClient } from "effect/http"

// Bun's fetch on a Unix socket: every request goes to `socket`, whatever the URL's host. Built here rather than taken from the
// caller, since a local vault or server on a socket is reached the same way in every app.
export const unixSocketClient = (socket: string): Effect.Effect<HttpClient.HttpClient> => {
  const init: BunFetchRequestInit = { unix: socket, redirect: "manual" }
  return Layer.build(FetchHttpClient.layer).pipe(
    Effect.scoped,
    Effect.map((context) =>
      Context.get(context, HttpClient.HttpClient).pipe(
        HttpClient.transform((response) => Effect.provideService(response, FetchHttpClient.RequestInit, init)),
      ),
    ),
  )
}
