import { Context, Effect, Layer, Option } from "effect"
import { publicUrl, serveOnFreePort, unserveIfOurs } from "./tailscale.ts"

// The URL a server is published at on the tailnet; none when it is not published.
export class Publication extends Context.Service<Publication, { readonly url: Option.Option<string> }>()(
  "effect-lib/tailscale/publication",
) {
  static readonly none = Layer.succeed(Publication, { url: Option.none() })

  // For servers started by hand, not as a service: published on a free HTTPS port while the layer lives, so the URL can
  // change between starts. A service sets its mapping once at install instead, with ServiceConfig.tailscale.
  // Tailscale being down only leaves the server unpublished, so it never keeps the server from starting.
  static readonly onDemand = (serverPort: number) =>
    Layer.effect(
      Publication,
      publish(serverPort).pipe(
        Effect.asSome,
        Effect.catch((error) =>
          Effect.logWarning(`not published on the tailnet: ${error.message}`).pipe(Effect.as(Option.none<string>())),
        ),
        Effect.map((url) => ({ url })),
      ),
    )
}

const publish = Effect.fnUntraced(function* publish(serverPort: number) {
  const tailscalePort = yield* Effect.acquireRelease(serveOnFreePort(serverPort), (published) =>
    Effect.ignore(unserveIfOurs({ serverPort, tailscalePort: published })),
  )
  const url = yield* publicUrl(tailscalePort)
  yield* Effect.logInfo(`Published at ${url}`)
  return url
})
