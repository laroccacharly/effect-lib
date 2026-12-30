import { type Duration, Effect, type FileSystem, type Layer, Option, Schedule } from "effect"
import { WAIT_FOR_SERVICE_INTERVAL, WAIT_FOR_SERVICE_TIMEOUT } from "./constants.ts"
import { ServiceNotRunning, type UrlFileError } from "./errors.ts"
import { urlPath } from "./paths.ts"
import { layer, type Registry } from "./registry.ts"
import { readServiceUrl } from "./url.ts"
import { writeUrlFile } from "./url-file.ts"

// A portless directory of a test's own, `root`, so its services never touch the user's.
export interface TestRegistry {
  readonly directory: string
  // What a spawned service needs in its environment to register there.
  readonly env: { readonly PORTLESS_DIR: string }
  // The Registry in this directory, to look a service up or register one in process.
  readonly layer: Layer.Layer<Registry, never, FileSystem.FileSystem>
  // Where `name`'s URL file goes.
  readonly urlPath: (name: string) => string
  // The URL `name` registered at once its file appears; fails when it does not within `timeout` (5 seconds).
  readonly waitForService: (name: string, timeout?: Duration.Input) => Effect.Effect<string, ServiceNotRunning>
  // Writes `name`'s URL file as a running service would, for a client test that needs no real one.
  readonly fakeService: (name: string, url: string) => Effect.Effect<void, UrlFileError, FileSystem.FileSystem>
}

const readUrl = (name: string, directory: string) =>
  Effect.sync(() => Option.fromNullOr(readServiceUrl(name, { directory })))

const waitForServiceIn = (directory: string) =>
  Effect.fn("portless.waitForService")(function* (
    name: string,
    timeout: Duration.Input = WAIT_FOR_SERVICE_TIMEOUT,
  ): Effect.fn.Return<string, ServiceNotRunning> {
    const url = yield* readUrl(name, directory).pipe(
      Effect.repeat({ schedule: Schedule.spaced(WAIT_FOR_SERVICE_INTERVAL), until: Option.isSome }),
      Effect.timeoutOption(timeout),
    )
    const found = Option.flatten(url)
    if (Option.isNone(found)) {
      return yield* new ServiceNotRunning({ service: name, path: urlPath(name, directory) })
    }
    return found.value
  })

export const testRegistry = (directory: string): TestRegistry => ({
  directory,
  env: { PORTLESS_DIR: directory },
  layer: layer({ directory }),
  urlPath: (name) => urlPath(name, directory),
  waitForService: waitForServiceIn(directory),
  fakeService: (name, url) => writeUrlFile(urlPath(name, directory), url).pipe(Effect.asVoid),
})
