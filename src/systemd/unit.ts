import { Array as Arr, Option, Record as Rec, String as Str } from "effect"
import { unitFileName, unitFilePath } from "./paths.ts"
import type { ServiceConfig } from "./schema.ts"

// serviceCommand is mounted under this name, and the unit calls its run subcommand.
export const serviceCommandName = "service"
export const runCommandName = "run"

export const startsAtLogin = <E, R>(config: ServiceConfig<E, R>): boolean => config.startAtLogin ?? true

export const unitName = <E, R>(config: ServiceConfig<E, R>): string => unitFileName(config.name)

export const unitPath = <E, R>(config: ServiceConfig<E, R>): string => unitFilePath(config.name, config.unitDir)

// systemd expands %-specifiers in most values.
const escapeSpecifiers = (value: string) => Str.replaceAll("%", "%%")(value)

const quote = (value: string) => `"${Str.replaceAll('"', '\\"')(Str.replaceAll("\\", "\\\\")(value))}"`

// ExecStart splits on whitespace and also expands $VARIABLES.
const execArgument = (argument: string) => {
  const escaped = Str.replaceAll("$", "$$$$")(escapeSpecifiers(argument))
  if (escaped === "" || /[\s"'\\;]/u.test(escaped)) {
    return quote(escaped)
  }
  return escaped
}

const section = (title: string, directives: ReadonlyArray<readonly [string, string]>, extra: Readonly<Record<string, string>> = {}) =>
  Arr.join([`[${title}]`, ...Arr.map([...directives, ...Rec.toEntries(extra)], ([key, value]) => `${key}=${value}`)], "\n")

const installSection = <E, R>(config: ServiceConfig<E, R>) => {
  if (!startsAtLogin(config)) {
    return []
  }
  return [section("Install", [["WantedBy", config.wantedBy ?? "default.target"]], config.extra?.install)]
}

// A standalone CLI needs no entrypoint, even when compiled in place from a script on disk.
export const execStart = (executable: string, main?: string): readonly string[] =>
  [executable, ...Option.toArray(Option.fromUndefinedOr(main)), serviceCommandName, runCommandName]

// `execStart` is the full argv, starting with the executable's absolute path.
export const unitFile = <E, R>(config: ServiceConfig<E, R>, execStart: readonly string[]): string =>
  `${Arr.join([
    section("Unit", [["Description", escapeSpecifiers(config.description)]], config.extra?.unit),
    section(
      "Service",
      [
        ["ExecStart", Arr.join(Arr.map(execStart, execArgument), " ")],
        ...Arr.map(Rec.toEntries(config.environment ?? {}), ([key, value]): [string, string] => ["Environment", quote(escapeSpecifiers(`${key}=${value}`))]),
        ["Restart", config.restart ?? "on-failure"],
        ["RestartSec", String(config.restartSec ?? 30)],
        // Effect exits with 130 when SIGTERM interrupts it, so a stop or restart is not logged as a failure.
        ["SuccessExitStatus", "130"],
      ],
      config.extra?.service
    ),
    ...installSection(config),
  ], "\n\n")}\n`
