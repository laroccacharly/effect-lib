import { BunServices } from "@effect/platform-bun"
import { Config, type Duration, Effect, FileSystem, Layer, Option, Schedule, type Scope, Stream } from "effect"
import { ChildProcess, ChildProcessSpawner } from "effect/process"
import { FetchHttpClient } from "effect/http"

// What every test runs with: the platform, and fetch for HTTP.
export const TestServices = Layer.mergeAll(BunServices.layer, FetchHttpClient.layer)
export type TestServices = Layer.Success<typeof TestServices>

// Runs a test's Effect, closing its scope, and with it its temporary directories and fake servers, when it ends.
export const runTest = <A, E>(body: Effect.Effect<A, E, TestServices | Scope.Scope>): Promise<A> =>
  body.pipe(Effect.scoped, Effect.provide(TestServices), Effect.runPromise)

// A Bun server answering with `fetch` on a free port until the scope closes.
export const stubServer = (fetch: (request: Request) => Response | Promise<Response>) =>
  Effect.acquireRelease(
    Effect.sync(() => Bun.serve({ port: 0, fetch })),
    (server) => Effect.promise(() => server.stop(true)),
  )

// `bun run test:live` sets LIVE=1 for the tests that reach real services.
export const isLive = Effect.runSync(Config.String("LIVE").pipe(Config.withDefault(""))) === "1"

// True once a file exists at `path`, false when it still does not after `timeout`.
export const waitForFile = (path: string, timeout: Duration.Input) =>
  FileSystem.FileSystem.use((fs) =>
    fs
      .exists(path)
      .pipe(
        Effect.repeat({ schedule: Schedule.spaced("50 millis"), until: (exists) => exists }),
        Effect.timeoutOption(timeout),
        Effect.map(Option.getOrElse(() => false)),
      ),
  )

// `bun <args>` with `env` added to this process's environment, killed when the scope closes.
export const spawnBun = (args: ReadonlyArray<string>, env: Readonly<Record<string, string>>) =>
  ChildProcessSpawner.ChildProcessSpawner.use((spawner) =>
    spawner.spawn(
      ChildProcess.make("bun", [...args], {
        env,
        extendEnv: true,
        stdin: "ignore",
        stdout: "ignore",
        stderr: "inherit",
      }),
    ),
  )

// Runs `bun <args>` with `env` added to this process's environment, to its end.
export const runBun = (args: ReadonlyArray<string>, env: Readonly<Record<string, string>>) =>
  ChildProcessSpawner.ChildProcessSpawner.use((spawner) =>
    spawner.spawn(ChildProcess.make("bun", [...args], { env, extendEnv: true, stdin: "ignore" })).pipe(
      Effect.flatMap((handle) =>
        Effect.all(
          [
            handle.stdout.pipe(Stream.decodeText, Stream.mkString),
            handle.stderr.pipe(Stream.decodeText, Stream.mkString),
            handle.exitCode,
          ],
          { concurrency: "unbounded" },
        ),
      ),
      Effect.map(([stdout, stderr, code]) => ({ stdout, stderr, code })),
      Effect.scoped,
    ),
  )
