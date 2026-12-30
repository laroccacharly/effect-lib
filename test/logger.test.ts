import { expect, spyOn, test } from "bun:test"
import { Array, Cause, DateTime, Effect, Exit, Fiber, FileSystem, Path, Schema, String } from "effect"
import { Command } from "effect/cli"
import { layer, logsCommand, path, withLogger } from "../src/logger/index.ts"
import { runTest } from "./harness.ts"

class CliFailure extends Schema.TaggedError<CliFailure, { readonly brand: unique symbol }>()("CliFailure", {
  message: Schema.String,
}) {}

interface Options {
  readonly name: string
  readonly directory: string
  readonly console: boolean
}

// Logs in a directory that does not exist yet, under a fresh one.
const temporaryOptions = Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem
  const paths = yield* Path.Path
  const root = yield* fs.makeTempDirectoryScoped({ prefix: "logger-" })
  const options: Options = { name: "app", directory: paths.join(root, "nested", "logs"), console: false }
  return options
})

const cli = (options: Options, args: ReadonlyArray<string>) =>
  Command.runWith(logsCommand(options), { version: "0.0.0" })(args)

// What `effect` prints with console.log, one line per call.
const captureLogs = <A, E, R>(effect: Effect.Effect<A, E, R>) =>
  Effect.acquireUseRelease(
    Effect.sync(() => {
      const lines: string[] = []
      const log = spyOn(console, "log").mockImplementation((line: string) => lines.push(line))
      return { lines, log }
    }),
    ({ lines }) => effect.pipe(Effect.map(() => Array.join(lines, "\n"))),
    ({ log }) => Effect.sync(() => log.mockRestore()),
  )

const Entry = Schema.fromJsonString(
  Schema.Struct({
    level: Schema.String,
    message: Schema.Json,
    annotations: Schema.optional(Schema.Record(Schema.String, Schema.Json)),
  }),
)
const decodeEntry = Schema.decodeEffect(Entry)

// The entries in a file of JSON lines, in order.
const entriesIn = (text: string) =>
  Effect.forEach(String.split(String.trimEnd(text), "\n"), (line) => decodeEntry(line), { concurrency: 1 })

const encodeLine = Schema.encodeEffect(Schema.fromJsonString(Schema.Record(Schema.String, Schema.String)))

// A log line as the layer writes it, stamped now.
const logLine = Effect.fn("logger.test.logLine")(function* (fields: Readonly<Record<string, string>>) {
  const now = yield* DateTime.now
  return yield* encodeLine({ timestamp: DateTime.formatIso(now), ...fields })
})

// Writes three entries through the layer, like an app would.
const threeEntries = Effect.gen(function* () {
  yield* Effect.logInfo("started").pipe(Effect.annotateLogs({ port: 3000 }))
  yield* Effect.logWarning("slow request")
  yield* Effect.logError("failed", Cause.fail(new Error("boom")))
})

const writeEntries = (options: Options) => threeEntries.pipe(Effect.provide(layer(options)))

// Runs the follow command, appends `text` to the log once it started, and returns what it printed meanwhile.
const followWhileAppending = (options: Options, args: ReadonlyArray<string>, text: string) =>
  captureLogs(
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem
      const fiber = yield* Effect.forkChild(cli(options, args))
      yield* Effect.sleep("100 millis")
      yield* fs.writeFileString(path(options), text, { flag: "a" })
      yield* Effect.sleep("700 millis")
      yield* Fiber.interrupt(fiber)
    }),
  )

const modeOf = (file: string) =>
  FileSystem.FileSystem.use((fs) => fs.stat(file)).pipe(Effect.map((info) => info.mode & 0o777))

test("appends JSON lines to <directory>/<name>.log, creating the directory", () =>
  runTest(
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem
      const paths = yield* Path.Path
      const options = yield* temporaryOptions
      const program = Effect.gen(function* () {
        yield* Effect.logInfo("started").pipe(Effect.annotateLogs({ port: 3000 }))
        yield* Effect.logError("failed")
      })
      const runOnce = program.pipe(Effect.provide(layer(options)))
      yield* runOnce
      yield* runOnce

      expect(path(options)).toBe(paths.join(options.directory, "app.log"))
      const text = yield* fs.readFileString(path(options))
      const lines = yield* entriesIn(text)
      expect(Array.map(lines, (line) => [line.level, line.message])).toEqual([
        ["INFO", "started"],
        ["ERROR", "failed"],
        ["INFO", "started"],
        ["ERROR", "failed"],
      ])
      expect(lines[0]?.annotations).toEqual({ port: 3000 })
      const modes = yield* Effect.all([modeOf(options.directory), modeOf(path(options))], { concurrency: 1 })
      expect(modes).toEqual([0o700, 0o600])
    }),
  ))

test("defaults to $XDG_STATE_HOME/<name>/<name>.log", () =>
  runTest(
    Effect.gen(function* () {
      // path reads the process's environment, like the paths of every module.
      yield* Effect.acquireRelease(
        Effect.sync(() => {
          // oxlint-disable-next-line effecttsgo/process-env-in-effect -- the default comes from the real environment
          const previous = process.env["XDG_STATE_HOME"]
          // oxlint-disable-next-line effecttsgo/process-env-in-effect -- the default comes from the real environment
          process.env["XDG_STATE_HOME"] = "/state"
          return previous
        }),
        (previous) =>
          Effect.sync(() => {
            if (previous === undefined) {
              // oxlint-disable-next-line effecttsgo/process-env-in-effect -- restores it
              delete process.env["XDG_STATE_HOME"]
              return
            }
            // oxlint-disable-next-line effecttsgo/process-env-in-effect -- restores it
            process.env["XDG_STATE_HOME"] = previous
          }),
      )
      expect(path({ name: "app" })).toBe("/state/app/app.log")
    }),
  ))

test("logs show prints the last entries, filtered by level or text, pretty or as JSON", () =>
  runTest(
    Effect.gen(function* () {
      const options = yield* temporaryOptions
      const before = yield* captureLogs(cli(options, ["show"]))
      expect(before).toBe(`${path(options)} does not exist yet`)
      yield* writeEntries(options)

      const shown = yield* captureLogs(cli(options, ["show"]))
      const all = String.split(shown, "\n")
      expect(all[0]).toMatch(/^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}\.\d{3} INFO  started port=3000$/u)
      expect(all[1]).toEndWith("WARN  slow request")
      expect(all[2]).toEndWith("ERROR failed")
      expect(all[3]).toContain("  Error: boom")

      const last = yield* captureLogs(cli(options, ["show", "-n", "1", "--json"]))
      const lastEntry = yield* decodeEntry(last)
      expect(lastEntry).toMatchObject({ level: "ERROR", message: "failed" })
      const warnings = yield* captureLogs(cli(options, ["show", "--level", "warn", "--json"]))
      const warningEntries = yield* entriesIn(warnings)
      expect(Array.map(warningEntries, (entry) => entry.message)).toEqual(["slow request", "failed"])
      const grepped = yield* captureLogs(cli(options, ["show", "--grep", "SLOW"]))
      expect(grepped).toEndWith("WARN  slow request")
    }),
  ))

test("logs show --follow prints entries appended after it started", () =>
  runTest(
    Effect.gen(function* () {
      const options = yield* temporaryOptions
      yield* writeEntries(options)
      const later = yield* logLine({ level: "INFO", message: "later" })
      const output = yield* followWhileAppending(options, ["show", "-n", "0", "--follow"], `${later}\n`)
      expect(output).toEndWith("INFO  later")
      expect(output).not.toContain("started")
    }),
  ))

test("logs path prints the file, and logs clear empties it", () =>
  runTest(
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem
      const options = yield* temporaryOptions
      const printed = yield* captureLogs(cli(options, ["path"]))
      expect(printed).toBe(path(options))
      yield* writeEntries(options)
      const cleared = yield* captureLogs(cli(options, ["clear"]))
      expect(cleared).toBe(`Cleared ${path(options)}`)
      const text = yield* fs.readFileString(path(options))
      expect(text).toBe("")
    }),
  ))

test("logs show reads a log larger than its read chunk from the end", () =>
  runTest(
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem
      const options = yield* temporaryOptions
      yield* fs.makeDirectory(options.directory, { recursive: true })
      const levels = ["INFO", "ERROR"]
      const count = 3000
      const lines = yield* Effect.forEach(
        Array.range(0, count - 1),
        (index) =>
          logLine({ level: levels[index % 2] ?? "INFO", message: `entry ${index}`, padding: String.repeat(100)("x") }),
        { concurrency: 1 },
      )
      yield* fs.writeFileString(path(options), `${Array.join(lines, "\n")}\n{"level":"INFO","mess`)

      const output = yield* captureLogs(cli(options, ["show", "-n", "1200", "--level", "error", "--json"]))
      const entries = yield* entriesIn(output)
      expect(Array.map(entries, (entry) => entry.message)).toEqual(
        Array.makeBy(1200, (index) => `entry ${count - 2400 + index * 2 + 1}`),
      )
    }),
  ))

test("logs show --follow leaves an entry still being written until it is complete", () =>
  runTest(
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem
      const options = yield* temporaryOptions
      yield* fs.makeDirectory(options.directory, { recursive: true })
      const entry = yield* logLine({ level: "INFO", message: String.repeat(100_000)("x") })
      yield* fs.writeFileString(path(options), String.takeLeft(entry, 80_000))
      const output = yield* followWhileAppending(
        options,
        ["show", "--follow", "--json"],
        `${String.slice(80_000)(entry)}\n`,
      )
      expect(output).toBe(entry)
    }),
  ))

test("withLogger flushes failures and preserves the original cause", () =>
  runTest(
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem
      const options = yield* temporaryOptions
      const exit = yield* withLogger(Effect.fail(new CliFailure({ message: "cli-failure-check" })), options).pipe(
        Effect.exit,
      )
      expect(Exit.isFailure(exit)).toBe(true)
      const text = yield* fs.readFileString(path(options))
      const lines = String.split(String.trim(text), "\n")
      expect(lines).toHaveLength(1)
      const [entry] = yield* entriesIn(text)
      expect(entry?.level).toBe("ERROR")
      expect(lines[0]).toContain("cli-failure-check")
    }),
  ))
