import { Config, Effect, FileSystem, Option, String as Str } from "effect"
import { ServiceNotRunning } from "./errors.ts"
import { PORTLESS_DIR_ENV } from "./constants.ts"
import { defaultDirectory, urlPath } from "./paths.ts"

export { readServiceUrl, type ServiceUrlOptions } from "./url.ts"
export { ServiceNotRunning } from "./errors.ts"

export interface DiscoverOptions {
  // A variable that, when set, names the URL instead of the file, like `STT_SERVER_URL`.
  readonly overrideEnv?: string
}

// An unset or empty variable, or a config source that cannot be read, counts as unset.
const configured = (name: string): Effect.Effect<Option.Option<string>> =>
  Config.String(name).pipe(
    Config.withDefault(""),
    Effect.orElseSucceed(() => ""),
    Effect.map((value) => Option.liftPredicate(value, Str.isNonEmpty))
  )

const overrideFrom = (options: DiscoverOptions): Effect.Effect<Option.Option<string>> => {
  if (options.overrideEnv === undefined) {
    return Effect.succeedNone
  }
  return configured(options.overrideEnv)
}

const readUrlFile = Effect.fnUntraced(function* (name: string): Effect.fn.Return<string, ServiceNotRunning, FileSystem.FileSystem> {
  const fs = yield* FileSystem.FileSystem
  const directory = yield* configured(PORTLESS_DIR_ENV)
  const path = urlPath(name, Option.getOrElse(directory, defaultDirectory))
  const notRunning = () => new ServiceNotRunning({ service: name, path })
  const url = yield* fs.readFileString(path).pipe(Effect.mapBoth({ onSuccess: Str.trim, onFailure: notRunning }))
  if (url === "") {
    return yield* notRunning()
  }
  return url
})

// The URL `name` registered at: the override variable when set, else its `~/.portless/<name>.url`, read through
// Config and FileSystem so a test provides both. Read it at each call to follow the service across restarts.
export const discover = Effect.fn("portless.discover")(function* (
  name: string,
  options: DiscoverOptions = {}
): Effect.fn.Return<string, ServiceNotRunning, FileSystem.FileSystem> {
  const override = yield* overrideFrom(options)
  if (Option.isSome(override)) {
    return override.value
  }
  return yield* readUrlFile(name)
})
