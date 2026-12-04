import { Effect, Option } from "effect"
import { serve, tailnetUrl, unserveIfOurs } from "../tailscale/tailscale.ts"
import type { ServiceConfig } from "./schema.ts"

// Maps the config's HTTPS port to its server port; fails when the port serves another app, or tailscale is down.
export const publishOnTailnet = Effect.fnUntraced(function* publishOnTailnet<E, R>(config: ServiceConfig<E, R>) {
  if (config.tailscale === undefined) {
    return
  }
  yield* serve(config.tailscale)
  const url = yield* tailnetUrl(config.tailscale.tailscalePort)
  yield* Effect.logInfo(`Published ${config.name} on the tailnet at ${Option.getOrElse(url, () => `https port ${config.tailscale?.tailscalePort}`)}`)
})

// Removing the unit matters more than the mapping, which only answers 502 once the server is gone.
export const unpublishFromTailnet = Effect.fnUntraced(function* unpublishFromTailnet<E, R>(config: ServiceConfig<E, R>) {
  if (config.tailscale === undefined) {
    return
  }
  yield* unserveIfOurs(config.tailscale).pipe(
    Effect.catch((error) => Effect.logWarning(`left the tailnet mapping in place: ${error.message}`).pipe(Effect.as(false)))
  )
})

export const logTailnetUrl = Effect.fnUntraced(function* logTailnetUrl<E, R>(config: ServiceConfig<E, R>) {
  if (config.tailscale === undefined) {
    return
  }
  const url = yield* tailnetUrl(config.tailscale.tailscalePort)
  yield* Effect.logInfo(Option.match(url, { onNone: () => "Tailnet URL: unknown, tailscale is not running", onSome: (found) => `Tailnet URL: ${found}` }))
})
