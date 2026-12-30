import { Console, Effect, Option } from "effect"
import { terminalQrCode } from "../tailscale/qr.ts"
import { publicUrl, serve, tailnetUrl, unserveIfOurs, type Ports } from "../tailscale/tailscale.ts"
import type { ServiceConfig } from "./schema.ts"

// Both ports when the service is published on the tailnet.
export const tailnetPorts = <E, R>(config: ServiceConfig<E, R>): Option.Option<Ports> => {
  if (config.port === undefined || config.tailscalePort === undefined) {
    return Option.none()
  }
  return Option.some({ serverPort: config.port, tailscalePort: config.tailscalePort })
}

export const localUrl = (port: number) => `http://127.0.0.1:${port}`

// Maps the config's HTTPS port to its server port; fails when the port serves another app, or tailscale is down.
export const publishOnTailnet = Effect.fnUntraced(function* publishOnTailnet<E, R>(config: ServiceConfig<E, R>) {
  const ports = tailnetPorts(config)
  if (Option.isNone(ports)) {
    return
  }
  yield* serve(ports.value)
  const url = yield* tailnetUrl(ports.value.tailscalePort)
  yield* Effect.logInfo(
    `Published ${config.name} on the tailnet at ${Option.getOrElse(url, () => `https port ${ports.value.tailscalePort}`)}`,
  )
})

// Removing the unit matters more than the mapping, which only answers 502 once the server is gone.
export const unpublishFromTailnet = Effect.fnUntraced(function* unpublishFromTailnet<E, R>(
  config: ServiceConfig<E, R>,
) {
  const ports = tailnetPorts(config)
  if (Option.isNone(ports)) {
    return
  }
  yield* unserveIfOurs(ports.value).pipe(
    Effect.catch((error) =>
      Effect.logWarning(`left the tailnet mapping in place: ${error.message}`).pipe(Effect.as(false)),
    ),
  )
})

// The tailnet URL when published, else the local one; fails when published but tailscale is down.
const serviceUrl = <E, R>(config: ServiceConfig<E, R>, port: number) =>
  Option.match(tailnetPorts(config), {
    onNone: () => Effect.succeed(localUrl(port)),
    onSome: (ports) => publicUrl(ports.tailscalePort),
  })

// The URL alone on the first line, so a script can read it, then the QR code to open it on a phone.
export const printServiceUrl = Effect.fnUntraced(function* printServiceUrl<E, R>(
  config: ServiceConfig<E, R>,
  port: number,
  qr: boolean,
) {
  const url = yield* serviceUrl(config, port)
  yield* Console.log(url)
  if (qr) {
    const code = yield* terminalQrCode(url)
    yield* Console.log(code)
  }
})

export const logServiceUrls = Effect.fnUntraced(function* logServiceUrls<E, R>(config: ServiceConfig<E, R>) {
  if (config.port === undefined) {
    return
  }
  yield* Effect.logInfo(`Local URL: ${localUrl(config.port)}`)
  const ports = tailnetPorts(config)
  if (Option.isNone(ports)) {
    return
  }
  const url = yield* tailnetUrl(ports.value.tailscalePort)
  yield* url.pipe(
    Option.match({
      onNone: () => "Tailnet URL: unknown, tailscale is not running",
      onSome: (found) => `Tailnet URL: ${found}`,
    }),
    Effect.logInfo,
  )
})
