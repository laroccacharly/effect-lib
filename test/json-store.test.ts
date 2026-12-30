import { expect, spyOn, test } from "bun:test"
import { Array, Effect, FileSystem, Option, Path, Schema } from "effect"
import { Command } from "effect/cli"
import { get, make, set, unset } from "../src/json-store/index.ts"
import { runTest } from "./harness.ts"

const Settings = Schema.Struct({ interval: Schema.Finite, name: Schema.optional(Schema.String) })

// A path in a fresh directory, under a folder that does not exist yet.
const temporaryPath = Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem
  const path = yield* Path.Path
  const directory = yield* fs.makeTempDirectoryScoped({ prefix: "json-store-" })
  return path.join(directory, "nested", "settings.json")
})

const temporaryStore = <A, I>(schema: Schema.Codec<A, I>) =>
  temporaryPath.pipe(Effect.map((path) => make(path, schema)))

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

test("a missing file loads as none", () =>
  runTest(
    Effect.gen(function* () {
      const store = yield* temporaryStore(Settings)
      const loaded = yield* store.load
      expect(loaded).toEqual(Option.none())
    }),
  ))

test("saves pretty-printed and private, then loads the same value", () =>
  runTest(
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem
      const store = yield* temporaryStore(Settings)
      yield* store.save({ interval: 180 })
      const text = yield* fs.readFileString(store.path)
      expect(text).toBe('{\n  "interval": 180\n}\n')
      const info = yield* fs.stat(store.path)
      expect(info.mode & 0o777).toBe(0o600)
      const loaded = yield* store.load
      expect(loaded).toEqual(Option.some({ interval: 180 }))
    }),
  ))

test("a file that does not match the schema fails to decode", () =>
  runTest(
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem
      const store = yield* temporaryStore(Settings)
      yield* store.save({ interval: 1 })
      yield* fs.writeFileString(store.path, '{ "interval": "soon" }')
      const error = yield* Effect.flip(store.load)
      expect(error.reason).toBe("decode")
    }),
  ))

const runCli = (
  store: ReturnType<typeof make<typeof Settings.Type, typeof Settings.Encoded>>,
  args: ReadonlyArray<string>,
) => Command.runWith(store.commands(), { version: "0.0.0" })(args)

test("config set checks each value against the schema, and get and list print it", () =>
  runTest(
    Effect.gen(function* () {
      const store = yield* temporaryStore(Settings)
      yield* runCli(store, ["set", "interval", "180"])
      yield* runCli(store, ["set", "name", "42"])
      const loaded = yield* store.load
      expect(loaded).toEqual(Option.some({ interval: 180, name: "42" }))
      const name = yield* captureLogs(runCli(store, ["get", "name"]))
      expect(name).toBe("42")
      const listed = yield* captureLogs(runCli(store, ["list"]))
      expect(listed).toBe('{\n  "interval": 180,\n  "name": "42"\n}')
    }),
  ))

test("config set refuses unknown keys and values that do not match, keeping the file", () =>
  runTest(
    Effect.gen(function* () {
      const store = yield* temporaryStore(Settings)
      yield* store.save({ interval: 1 })
      const unknown = yield* Effect.flip(set(store, Settings, "intervall", "2"))
      expect(unknown.reason).toBe("decode")
      const wrongType = yield* Effect.flip(set(store, Settings, "interval", "soon"))
      expect(wrongType.message).toContain("cannot set interval to soon")
      const loaded = yield* store.load
      expect(loaded).toEqual(Option.some({ interval: 1 }))
    }),
  ))

test("config unset removes optional keys only, and get fails on a key that is not set", () =>
  runTest(
    Effect.gen(function* () {
      const store = yield* temporaryStore(Settings)
      yield* store.save({ interval: 1, name: "a" })
      yield* unset(store, Settings, "name")
      const withoutName = yield* store.load
      expect(withoutName).toEqual(Option.some({ interval: 1 }))
      const missing = yield* Effect.flip(get(store, Settings, "name"))
      expect(missing.reason).toBe("missing")
      const required = yield* Effect.flip(unset(store, Settings, "interval"))
      expect(required.message).toContain("cannot unset interval")
      const kept = yield* store.load
      expect(kept).toEqual(Option.some({ interval: 1 }))
    }),
  ))

const Nested = Schema.Struct({
  sources: Schema.Record(
    Schema.String,
    Schema.Struct({ node: Schema.String, channels: Schema.optional(Schema.Finite) }),
  ),
  tags: Schema.String.pipe(Schema.Array, Schema.optional),
})

test("a dotted key reaches into nested objects for get, set and unset, still checked against the schema", () =>
  runTest(
    Effect.gen(function* () {
      const store = yield* temporaryStore(Nested)
      const expected = Option.some({ sources: { mic: { node: "b" }, cam: { node: "c" } }, tags: ["x"] })
      const failure = (
        effect: Effect.Effect<void, { readonly reason: string; readonly message: string }, FileSystem.FileSystem>,
      ) => Effect.flip(effect)
      yield* store.save({ sources: { mic: { node: "a", channels: 2 } }, tags: ["x"] })
      yield* set(store, Nested, "sources.mic.node", "b")
      yield* set(store, Nested, "sources.cam.node", "c")
      const node = yield* captureLogs(get(store, Nested, "sources.mic.node"))
      expect(node).toBe("b")
      yield* unset(store, Nested, "sources.mic.channels")
      const afterUnset = yield* store.load
      expect(afterUnset).toEqual(expected)

      const unsetChannels = yield* failure(get(store, Nested, "sources.mic.channels"))
      expect(unsetChannels.reason).toBe("missing")
      const pastALeaf = yield* failure(get(store, Nested, "sources.mic.node.deeper"))
      expect(pastALeaf.reason).toBe("missing")
      const unknownKey = yield* failure(set(store, Nested, "sources.mic.nod", "d"))
      expect(unknownKey.message).toContain("cannot set sources.mic.nod to d")
      const intoALeaf = yield* failure(set(store, Nested, "sources.mic.node.deeper", "d"))
      expect(intoALeaf.message).toContain("cannot set sources.mic.node.deeper: sources.mic.node is not an object")
      const intoAnArray = yield* failure(set(store, Nested, "tags.0", "y"))
      expect(intoAnArray.message).toContain("tags is not an object")
      const required = yield* failure(unset(store, Nested, "sources.mic.node"))
      expect(required.message).toContain("cannot unset sources.mic.node")
      const kept = yield* store.load
      expect(kept).toEqual(expected)
    }),
  ))
