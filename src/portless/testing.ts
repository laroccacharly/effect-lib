import { type Duration, Effect, type FileSystem, type Layer, Option, Schedule } from "effect"
import { WAIT_FOR_SERVICE_INTERVAL, WAIT_FOR_SERVICE_TIMEOUT } from "./constants.ts"
import { ServiceNotRunning, type UrlFileError } from "./errors.ts"
import { testDirectories, urlPath } from "./paths.ts"
import { layer, type Registry } from "./registry.ts"
import { readServiceUrl } from "./url.ts"
import { writeUrlFile } from "./url-file.ts"

// A registry and runtime directory of a test's own under `root`, so its services never touch the user's.
export interface TestRegistry {
  readonly stateHome: string
  readonly runtimeDir: string
  // What a spawned service needs in its environment to register there.
  readonly env: { readonly XDG_STATE_HOME: string; readonly XDG_RUNTIME_DIR: string }
  // The Registry on these directories, to look a service up or register one in process.
  readonly layer: Layer.Layer<Registry, never, FileSystem.FileSystem>
  // Where `name`'s URL file goes.
  readonly urlPath: (name: string) => string
  // The URL `name` registered at once its file appears; fails when it does not within `timeout` (5 seconds).
  readonly waitForService: (name: string, timeout?: Duration.Input) => Effect.Effect<string, ServiceNotRunning>
  // Writes `name`'s URL file as a running service would, for a client test that needs no real one.
  readonly fakeService: (name: string, url: string) => Effect.Effect<void, UrlFileError, FileSystem.FileSystem>
}

const readUrl = (name: string, runtimeDir: string) =>
  Effect.sync(() => Option.fromNullOr(readServiceUrl(name, { runtimeDir })))

const waitForServiceIn = (runtimeDir: string) =>
  Effect.fn("portless.waitForService")(function* (name: string, timeout: Duration.Input = WAIT_FOR_SERVICE_TIMEOUT): Effect.fn.Return<string, ServiceNotRunning> {
    const url = yield* readUrl(name, runtimeDir).pipe(
      Effect.repeat({ schedule: Schedule.spaced(WAIT_FOR_SERVICE_INTERVAL), until: Option.isSome }),
      Effect.timeoutOption(timeout)
    )
    const found = Option.flatten(url)
    if (Option.isNone(found)) {
      return yield* new ServiceNotRunning({ service: name, path: urlPath(name, runtimeDir) })
    }
    return found.value
  })

export const testRegistry = (root: string): TestRegistry => {
  const { stateHome, runtimeDir } = testDirectories(root)
  return {
    stateHome,
    runtimeDir,
    env: { XDG_STATE_HOME: stateHome, XDG_RUNTIME_DIR: runtimeDir },
    layer: layer({ stateHome, runtimeDir }),
    urlPath: (name) => urlPath(name, runtimeDir),
    waitForService: waitForServiceIn(runtimeDir),
    fakeService: (name, url) => writeUrlFile(urlPath(name, runtimeDir), url).pipe(Effect.asVoid),
  }
}
