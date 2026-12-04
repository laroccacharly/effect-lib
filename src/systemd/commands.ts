import { Command, Flag } from "effect/cli"
import type { ServiceConfig } from "./schema.ts"
import { install, reinstall, status, uninstall } from "./service.ts"
import { printServiceUrl } from "./tailnet.ts"
import { runCommandName, serviceCommandName, unitName } from "./unit.ts"

// What the unit runs; the deprecated script config has nothing to run here.
const runCommand = <E, R>(config: ServiceConfig<E, R>) => {
  const run = config.run
  if (run === undefined) {
    return []
  }
  return [Command.make(runCommandName, {}, () => run).pipe(Command.withDescription("Run the service in the foreground, as its unit does"))]
}

const qrFlag = Flag.Boolean("qr").pipe(Flag.withDefault(true), Flag.withDescription("Also draw the URL as a QR code; --no-qr prints only the URL"))

// Only for a service with a server port.
const urlCommand = <E, R>(config: ServiceConfig<E, R>) => {
  const port = config.port
  if (port === undefined) {
    return []
  }
  return [
    Command.make("url", { qr: qrFlag }, ({ qr }) => printServiceUrl(config, port, qr)).pipe(
      Command.withDescription(`Print ${config.name}'s URL, on the tailnet when published there, with a QR code`)
    ),
  ]
}

// A `service` command with install, reinstall, uninstall, status and run subcommands, and url when it has a port.
// Mount it on the top-level command: the unit calls `bun <Bun.main> service run`.
export const serviceCommand = <E, R>(config: ServiceConfig<E, R>) => {
  const unit = unitName(config)
  return Command.make(serviceCommandName).pipe(
    Command.withDescription(`Manage ${unit} as a systemd user service`),
    Command.withSubcommands([
      Command.make("install", {}, () => install(config)).pipe(Command.withDescription(`Install ${unit} and start it`)),
      Command.make("reinstall", {}, () => reinstall(config)).pipe(Command.withDescription(`Rewrite ${unit} with the current settings and restart it`)),
      Command.make("uninstall", {}, () => uninstall(config)).pipe(Command.withDescription(`Stop, disable and remove ${unit}`)),
      Command.make("status", {}, () => status(config)).pipe(Command.withDescription(`Show whether ${unit} is running, with its latest log lines`)),
      ...urlCommand(config),
      ...runCommand(config),
    ])
  )
}
