import { Console, Effect } from "effect"
import { Command, Flag } from "effect/cli"
import { type PluginConfigInput, resolveConfig } from "./config.ts"
import { installLines, reinstallLines, statusLines, uninstallLines } from "./format.ts"
import { install, reinstall, type Section, status, uninstall, validate } from "./plugin.ts"

const SECTIONS: ReadonlyArray<Section> = ["left", "center", "right"]

const section = Flag.Literals("section", SECTIONS).pipe(
  Flag.optional,
  Flag.withDescription("Where in the bar to put the widget"),
)

const printLines = (lines: ReadonlyArray<string>) =>
  Effect.forEach(lines, (line) => Console.log(line), { concurrency: 1, discard: true })

// A `plugin` command with install, reinstall, uninstall, status and validate subcommands.
export const pluginCommand = <E = never, R = never>(
  config: PluginConfigInput<E, R>,
  options: { readonly name?: string } = {},
) =>
  Command.make(options.name ?? "plugin").pipe(
    Command.withDescription("Manage this checkout as an omarchy-shell plugin"),
    Command.withSubcommands([
      Command.make("install", { section }, ({ section }) =>
        install(config, section).pipe(Effect.flatMap((result) => printLines(installLines(result, section)))),
      ).pipe(
        Command.withDescription(
          "Link this checkout into the plugins dir and enable the widget. Safe to run repeatedly.",
        ),
      ),
      Command.make("reinstall", {}, () =>
        reinstall(config).pipe(Effect.flatMap((result) => printLines(reinstallLines(result)))),
      ).pipe(Command.withDescription("Relink, enable and restart the shell so code changes load")),
      Command.make("uninstall", {}, () =>
        uninstall(config).pipe(Effect.flatMap((result) => printLines(uninstallLines(result)))),
      ).pipe(Command.withDescription("Disable the widget and remove the link")),
      Command.make("status", {}, () =>
        status(config).pipe(Effect.flatMap((result) => printLines(statusLines(result)))),
      ).pipe(Command.withDescription("Show the link, the shell and whether the widget is enabled")),
      Command.make("validate", {}, () =>
        resolveConfig(config).pipe(
          Effect.flatMap((resolved) =>
            validate(resolved).pipe(Effect.andThen(Console.log(`${resolved.root} is valid`))),
          ),
        ),
      ).pipe(Command.withDescription("Check manifest.json with `omarchy plugin validate`")),
    ]),
  )
