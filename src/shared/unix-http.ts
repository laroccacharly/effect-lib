import { Context, Effect, Layer } from "effect"
import { FetchHttpClient, HttpClient } from "effect/http"

// Bun's fetch on a Unix socket: every request goes to `socket`, whatever the URL's host. Built here rather than taken from the
// caller, since a local vault or server on a socket is reached the same way in every app.
export const unixSocketClient = (socket: string) => directClient({ unix: socket, redirect: "manual" })

// Bun disables HTTP_PROXY only for false, not an empty proxy URL.
type DirectInit = RequestInit & ({ readonly unix: string } | { readonly proxy: false })

export const directClient = (init: DirectInit): Effect.Effect<HttpClient.HttpClient> =>
  Layer.build(FetchHttpClient.layer).pipe(
    Effect.scoped,
    Effect.map((context) =>
      Context.get(context, HttpClient.HttpClient).pipe(
        HttpClient.transform((response) => Effect.provideService(response, FetchHttpClient.RequestInit, init)),
      ),
    ),
  )
