import { type Effect, Option } from "effect"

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
  // The port the service's server listens on at 127.0.0.1; adds the url subcommand, and status prints the URL.
  readonly port?: number
  // Publishes the server on the tailnet at this HTTPS port; needs port. Install and reinstall map it to the server port,
  // uninstall removes the mapping, and url and status print the tailnet URL instead of the local one. Tailscale keeps the
  // mapping across restarts of either side, so the service itself never touches Tailscale and starts whether or not it is up.
  readonly tailscalePort?: number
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

// The deprecated script and its arguments, which the library still honors until consumers pass run.
export const deprecatedScript = <E, R>(config: ServiceConfig<E, R>): Option.Option<readonly [string, ReadonlyArray<string>]> =>
  // oxlint-disable-next-line typescript/no-deprecated -- the one place the library reads its own deprecated option
  Option.map(Option.fromUndefinedOr(config.script), (script) => [script, config.args ?? []] as const)
