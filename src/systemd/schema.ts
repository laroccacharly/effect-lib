import type { Effect } from "effect"

export type Restart = "no" | "always" | "on-success" | "on-failure" | "on-abnormal" | "on-abort" | "on-watchdog"

export interface ServiceConfig<E = never, R = never> {
  // The unit is `<name>.service`.
  readonly name: string
  readonly description: string
  // What the service runs. A process systemd starts cannot receive a function, so the unit runs
  // `bun <Bun.main> service run`: the CLI that installed it, through the `run` subcommand serviceCommand adds.
  // Mount serviceCommand on the top-level command for that path to resolve.
  readonly run?: Effect.Effect<void, E, R>
  /** @deprecated Pass `run`, the Effect the service runs, instead of a script and its arguments. */
  readonly script?: string
  /** @deprecated Pass `run`, the Effect the service runs, instead of a script and its arguments. */
  readonly args?: readonly string[]
  // Added to the user manager's environment, not your shell's; only for what the service needs, e.g. a minimal PATH.
  // Keep secrets out: the unit is a plain file, so use extra.service.EnvironmentFile with a 0o600 file instead.
  readonly environment?: Readonly<Record<string, string>>
  // Defaults to on-failure, after 30 seconds.
  readonly restart?: Restart
  readonly restartSec?: number
  // Defaults to default.target, so the service starts at login.
  readonly wantedBy?: string
  // Defaults to true. When false the unit has no [Install] section: it runs only between install and uninstall.
  readonly startAtLogin?: boolean
  // Defaults to $XDG_CONFIG_HOME/systemd/user.
  readonly unitDir?: string
  // Extra directives appended to each section, e.g. { unit: { After: "network-online.target" } }.
  readonly extra?: {
    readonly unit?: Readonly<Record<string, string>>
    readonly service?: Readonly<Record<string, string>>
    readonly install?: Readonly<Record<string, string>>
  }
}
