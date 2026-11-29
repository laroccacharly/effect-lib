import { Command } from "effect/cli"
import type { ServiceConfig } from "./schema.ts"
import { install, reinstall, status, uninstall } from "./service.ts"
import { runCommandName, serviceCommandName, unitName } from "./unit.ts"

// What the unit runs; the deprecated script config has nothing to run here.
const runCommand = <E, R>(config: ServiceConfig<E, R>) => {
  const run = config.run
  if (run === undefined) {
    return []
  }
  return [Command.make(runCommandName, {}, () => run).pipe(Command.withDescription("Run the service in the foreground, as its unit does"))]
}

// A `service` command with install, reinstall, uninstall, status and run subcommands.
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
      ...runCommand(config),
    ])
  )
}
