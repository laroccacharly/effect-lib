import { Effect, FileSystem, Option, String } from "effect"
import { ServiceNotRunning } from "./errors.ts"
import { configuredDirectory, nonEmptyConfig, urlPath } from "./paths.ts"

export { readServiceUrl, type ServiceUrlOptions } from "./url.ts"
export { ServiceNotRunning } from "./errors.ts"

export interface DiscoverOptions {
  // A variable that, when set, names the URL instead of the file, like `STT_SERVER_URL`.
  readonly overrideEnv?: string
}

const overrideFrom = (options: DiscoverOptions): Effect.Effect<Option.Option<string>> => {
  if (options.overrideEnv === undefined) {
    return Effect.succeedNone
  }
  return nonEmptyConfig(options.overrideEnv)
}

const readUrlFile = Effect.fnUntraced(function* (
  name: string,
): Effect.fn.Return<string, ServiceNotRunning, FileSystem.FileSystem> {
  const fs = yield* FileSystem.FileSystem
  const directory = yield* configuredDirectory
  const path = urlPath(name, directory)
  const notRunning = () => new ServiceNotRunning({ service: name, path })
  const url = yield* fs.readFileString(path).pipe(Effect.mapBoth({ onSuccess: String.trim, onFailure: notRunning }))
  if (url === "") {
    return yield* notRunning()
  }
  return url
})

// The URL `name` registered at: the override variable when set, else its `~/.portless/<name>.url`, read through
// Config and FileSystem so a test provides both. Read it at each call to follow the service across restarts.
export const discover = Effect.fn("portless.discover")(function* (
  name: string,
  options: DiscoverOptions = {},
): Effect.fn.Return<string, ServiceNotRunning, FileSystem.FileSystem> {
  const override = yield* overrideFrom(options)
  if (Option.isSome(override)) {
    return override.value
  }
  return yield* readUrlFile(name)
})
