import { delimiter, dirname, isAbsolute, join, sep } from "node:path"
import { Effect, FileSystem, Schema } from "effect"
import { ChildProcess, type ChildProcessSpawner } from "effect/process"
import { runToEnd } from "../shared/process.ts"
import type { TailscaleError } from "../tailscale/tailscale.ts"
import type { ServiceConfig } from "./schema.ts"
import { logServiceUrls, publishOnTailnet, unpublishFromTailnet } from "./tailnet.ts"
import { execStart, startsAtLogin, unitFile, unitName, unitPath } from "./unit.ts"

export class SystemdServiceError extends Schema.TaggedError<SystemdServiceError>()("SystemdServiceError", {
  message: Schema.String,
}) {}

type Services = FileSystem.FileSystem | ChildProcessSpawner.ChildProcessSpawner

const STDOUT = { true: "inherit", false: "ignore" } as const

// Fails on a non-zero exit unless `inherit`, which streams stdout to the terminal and returns the exit code.
const systemctl: (args: readonly string[], inherit?: boolean) => Effect.Effect<number, SystemdServiceError, ChildProcessSpawner.ChildProcessSpawner> = Effect.fn(
  "systemctl"
)(function* systemctl(args: readonly string[], inherit = false) {
  const { stderr, code } = yield* runToEnd(ChildProcess.make("systemctl", ["--user", ...args], { stdout: STDOUT[`${inherit}`], stderr: "pipe" })).pipe(
    Effect.mapError((cause) => new SystemdServiceError({ message: `could not run systemctl: ${cause.message}` }))
  )
  if (!inherit && code !== 0) {
    return yield* new SystemdServiceError({ message: stderr.trim() || `systemctl --user ${args.join(" ")} exited with ${code}` })
  }
  return code
})

export const isInstalled: <E, R>(config: ServiceConfig<E, R>) => Effect.Effect<boolean, SystemdServiceError, FileSystem.FileSystem> = Effect.fn("isInstalled")(function* isInstalled<E, R>(
  config: ServiceConfig<E, R>
) {
  const fs = yield* FileSystem.FileSystem
  return yield* fs.exists(unitPath(config)).pipe(Effect.mapError((cause) => new SystemdServiceError({ message: cause.message })))
})

// A segment like 1.4.2, bun-1.4.2, v1 or 1: the path is one installed version of bun,
// which an upgrade removes (mise, asdf, Homebrew's Cellar, nix).
const isVersioned = (path: string) => path.split(sep).some((segment) => /\d+\.\d+/u.test(segment) || /^v?\d+$/u.test(segment))

// The first `bun` on `searchPath` that is not inside a versioned install, like a mise shim, a `latest`
// symlink or /usr/bin/bun, so the unit keeps working after bun is upgraded.
export const stableBun: (searchPath?: string) => Effect.Effect<string, SystemdServiceError, FileSystem.FileSystem> = Effect.fn("stableBun")(function* stableBun(
  searchPath = process.env["PATH"] ?? ""
) {
  const fs = yield* FileSystem.FileSystem
  for (const directory of searchPath.split(delimiter)) {
    const candidate = join(directory, "bun")
    if (!isAbsolute(directory) || isVersioned(candidate)) {
      continue
    }
    const isFile = yield* fs.stat(candidate).pipe(
      Effect.map((info) => info.type === "File"),
      Effect.orElseSucceed(() => false)
    )
    if (isFile) {
      return candidate
    }
  }
  return yield* new SystemdServiceError({
    message: "no bun on PATH outside a versioned install; put a stable one first, like the mise shims directory",
  })
})

// Exactly one of run and the deprecated script.
const validateConfig = <E, R>(config: ServiceConfig<E, R>): Effect.Effect<void, SystemdServiceError> => {
  if (config.run !== undefined && config.script !== undefined) {
    return Effect.fail(new SystemdServiceError({ message: "pass run or the deprecated script, not both" }))
  }
  if (config.run === undefined && config.script === undefined) {
    return Effect.fail(new SystemdServiceError({ message: "pass run, the Effect the service runs" }))
  }
  if (config.tailscalePort !== undefined && config.port === undefined) {
    return Effect.fail(new SystemdServiceError({ message: "tailscalePort needs port, the server port it publishes" }))
  }
  if (config.script !== undefined && !isAbsolute(config.script)) {
    return Effect.fail(new SystemdServiceError({ message: `script must be an absolute path, got ${config.script}` }))
  }
  return Effect.void
}

const writeUnit: <E, R>(config: ServiceConfig<E, R>) => Effect.Effect<void, SystemdServiceError, Services> = Effect.fn("writeUnit")(function* writeUnit<E, R>(
  config: ServiceConfig<E, R>
) {
  const fs = yield* FileSystem.FileSystem
  const path = unitPath(config)
  const bun = yield* stableBun()
  yield* fs.makeDirectory(dirname(path), { recursive: true }).pipe(
    Effect.andThen(fs.writeFileString(path, unitFile(config, execStart(config, bun, Bun.main)))),
    Effect.mapError((cause) => new SystemdServiceError({ message: `could not write ${path}: ${cause.message}` }))
  )
  yield* systemctl(["daemon-reload"])
})

const startCommand = <E, R>(config: ServiceConfig<E, R>) => {
  if (startsAtLogin(config)) {
    return ["enable", "--now", unitName(config)]
  }
  return ["start", unitName(config)]
}

// Publishes it on the tailnet when configured, before the unit, so a taken port leaves nothing half installed.
// Then writes the unit and starts it, enabling it first unless startAtLogin is false; fails when it is already installed.
export const install: <E, R>(config: ServiceConfig<E, R>) => Effect.Effect<void, SystemdServiceError | TailscaleError, Services> = Effect.fn("install")(function* install<E, R>(
  config: ServiceConfig<E, R>
) {
  yield* validateConfig(config)
  if (yield* isInstalled(config)) {
    return yield* new SystemdServiceError({ message: `${unitPath(config)} already exists; reinstall instead` })
  }
  yield* publishOnTailnet(config)
  yield* writeUnit(config)
  yield* systemctl(startCommand(config))
  yield* Effect.logInfo(`Installed and started ${unitName(config)}; follow it with \`journalctl --user -u ${config.name} -f\``)
})

// Publishes it on the tailnet again when configured, which restores a removed mapping, rewrites the unit, then
// restarts it, enabling it first unless startAtLogin is false, whether or not it was installed.
export const reinstall: <E, R>(config: ServiceConfig<E, R>) => Effect.Effect<void, SystemdServiceError | TailscaleError, Services> = Effect.fn("reinstall")(function* reinstall<E, R>(
  config: ServiceConfig<E, R>
) {
  yield* validateConfig(config)
  yield* publishOnTailnet(config)
  yield* writeUnit(config)
  if (startsAtLogin(config)) {
    yield* systemctl(["enable", unitName(config)])
  }
  yield* systemctl(["restart", unitName(config)])
  yield* Effect.logInfo(`Rewrote and restarted ${unitName(config)}`)
})

// `is-active` exits non-zero for every state but active.
export const isActive: <E, R>(config: ServiceConfig<E, R>) => Effect.Effect<boolean, SystemdServiceError, ChildProcessSpawner.ChildProcessSpawner> = Effect.fn("isActive")(function* isActive<E, R>(
  config: ServiceConfig<E, R>
) {
  return (yield* systemctl(["is-active", "--quiet", unitName(config)], true)) === 0
})

// Stops, disables and removes the unit; false when it was not installed.
export const uninstall: <E, R>(config: ServiceConfig<E, R>) => Effect.Effect<boolean, SystemdServiceError, Services> = Effect.fn("uninstall")(function* uninstall<E, R>(config: ServiceConfig<E, R>) {
  if (!(yield* isInstalled(config))) {
    yield* Effect.logInfo(`${unitName(config)} is not installed`)
    return false
  }
  const fs = yield* FileSystem.FileSystem
  yield* systemctl(["disable", "--now", unitName(config)])
  yield* fs.remove(unitPath(config)).pipe(Effect.mapError((cause) => new SystemdServiceError({ message: `could not remove ${unitPath(config)}: ${cause.message}` })))
  yield* systemctl(["daemon-reload"])
  yield* unpublishFromTailnet(config)
  yield* Effect.logInfo(`Stopped and removed ${unitName(config)}`)
  return true
})

// Prints `systemctl status` with the latest log lines; false when it is not installed.
// A non-zero exit only means the service is not running.
export const status: <E, R>(config: ServiceConfig<E, R>, lines?: number) => Effect.Effect<boolean, SystemdServiceError, Services> = Effect.fn("status")(function* status<E, R>(
  config: ServiceConfig<E, R>,
  lines = 20
) {
  if (!(yield* isInstalled(config))) {
    yield* Effect.logInfo(`${unitName(config)} is not installed`)
    return false
  }
  yield* systemctl(["status", "--no-pager", `--lines=${lines}`, unitName(config)], true)
  yield* logServiceUrls(config)
  return true
})
