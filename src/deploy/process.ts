import { Array, Effect, Option, Record, type Redacted, Schema, String } from "effect"
import { ChildProcess, ChildProcessSpawner } from "effect/process"

/** A deploy step that failed, said in one line. */
export class DeployError extends Schema.TaggedError<DeployError, { readonly brand: unique symbol }>()("DeployError", {
  message: Schema.String,
}) {}

/** A command and its arguments, like `["bun", "run", "build"]`. */
export type CommandLine = readonly [string, ...ReadonlyArray<string>]

/** The whole environment a child process runs with; nothing else is inherited. */
export type Environment = Readonly<Record<string, string | Redacted.Redacted<string>>>

/** Runs a command in this terminal with exactly `env`, failing unless it exits with 0. */
export const runInTerminal: (
  commandLine: CommandLine,
  env: Environment,
) => Effect.Effect<void, DeployError, ChildProcessSpawner.ChildProcessSpawner> = Effect.fnUntraced(
  function* runInTerminal(commandLine: CommandLine, env: Environment) {
    const [command, ...args] = commandLine
    const spawner = yield* ChildProcessSpawner.ChildProcessSpawner
    const child = ChildProcess.make(command, args, { env, stdin: "inherit", stdout: "inherit", stderr: "inherit" })
    const exitCode = yield* spawner
      .exitCode(child)
      .pipe(Effect.mapError((error) => new DeployError({ message: `could not run ${command}: ${error.message}` })))
    if (exitCode !== ChildProcessSpawner.ExitCode(0)) {
      return yield* new DeployError({ message: `${Array.join(commandLine, " ")} exited with ${exitCode}` })
    }
  },
)

/** The variables of `record` that hold a value. */
export const definedVariables = (
  record: Partial<Readonly<Record<string, string>>>,
): ReadonlyArray<readonly [string, string]> =>
  Array.getSomes(
    Array.map(Record.toEntries(record), ([name, value]) =>
      Option.map(Option.fromUndefinedOr(value), (text) => [name, text] as const),
    ),
  )

/** Alchemy must not discover ambient Cloudflare credentials ahead of explicitly bound ones. */
export const shellEnvironment = (): Readonly<Record<string, string>> =>
  Record.fromEntries(Array.filter(definedVariables(process.env), ([name]) => !String.startsWith("CLOUDFLARE_")(name)))
