import { join } from "node:path"
import { configHome } from "../shared/xdg.ts"
import type { ServiceConfig } from "./schema.ts"

// serviceCommand is mounted under this name, and the unit calls its run subcommand.
export const serviceCommandName = "service"
export const runCommandName = "run"

export const startsAtLogin = <E, R>(config: ServiceConfig<E, R>): boolean => config.startAtLogin ?? true

export const unitName = <E, R>(config: ServiceConfig<E, R>): string => `${config.name}.service`

export const unitPath = <E, R>(config: ServiceConfig<E, R>): string =>
  join(config.unitDir ?? join(configHome(), "systemd", "user"), unitName(config))

// systemd expands %-specifiers in most values.
const escapeSpecifiers = (value: string) => value.replaceAll("%", "%%")

const quote = (value: string) => `"${value.replaceAll("\\", "\\\\").replaceAll('"', '\\"')}"`

// ExecStart splits on whitespace and also expands $VARIABLES.
const execArgument = (argument: string) => {
  const escaped = escapeSpecifiers(argument).replaceAll("$", "$$$$")
  if (escaped === "" || /[\s"'\\;]/u.test(escaped)) {
    return quote(escaped)
  }
  return escaped
}

const section = (title: string, directives: ReadonlyArray<readonly [string, string]>, extra: Readonly<Record<string, string>> = {}) =>
  [`[${title}]`, ...[...directives, ...Object.entries(extra)].map(([key, value]) => `${key}=${value}`)].join("\n")

const installSection = <E, R>(config: ServiceConfig<E, R>) => {
  if (!startsAtLogin(config)) {
    return []
  }
  return [section("Install", [["WantedBy", config.wantedBy ?? "default.target"]], config.extra?.install)]
}

// The deprecated script, or the CLI's run subcommand; `bun` is the runtime's absolute path, as stableBun resolves it.
export const execStart = <E, R>(config: ServiceConfig<E, R>, bun: string, main: string): readonly string[] => {
  if (config.script !== undefined) {
    return [bun, config.script, ...(config.args ?? [])]
  }
  return [bun, main, serviceCommandName, runCommandName]
}

// `execStart` is the full argv, starting with the runtime's absolute path.
export const unitFile = <E, R>(config: ServiceConfig<E, R>, execStart: readonly string[]): string =>
  `${[
    section("Unit", [["Description", escapeSpecifiers(config.description)]], config.extra?.unit),
    section(
      "Service",
      [
        ["ExecStart", execStart.map(execArgument).join(" ")],
        ...Object.entries(config.environment ?? {}).map(([key, value]): [string, string] => ["Environment", quote(escapeSpecifiers(`${key}=${value}`))]),
        ["Restart", config.restart ?? "on-failure"],
        ["RestartSec", String(config.restartSec ?? 30)],
        // Effect exits with 130 when SIGTERM interrupts it, so a stop or restart is not logged as a failure.
        ["SuccessExitStatus", "130"],
      ],
      config.extra?.service
    ),
    ...installSection(config),
  ].join("\n\n")}\n`
