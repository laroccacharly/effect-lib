import { expect, test } from "bun:test"
import { BunServices } from "@effect/platform-bun"
import {
  Array,
  type Cause,
  Config,
  ConfigProvider,
  Console,
  Effect,
  Layer,
  Option,
  Queue,
  Redacted,
  Schema,
  Stdio,
  Stream,
  Terminal,
} from "effect"
import { Command } from "effect/cli"
import {
  type Backend,
  bunKeyring,
  CredentialsError,
  envOnlyLayer,
  exists,
  freshProcess,
  fromBackends,
  generate,
  type Keyring,
  KeyringBackendError,
  layer,
  make,
  memoryKeyring,
  secret,
  type Value,
} from "../src/credentials/index.ts"
import { freshRuntime } from "../src/credentials/keyring.ts"
import { keyringCommand } from "../src/keyring-command.ts"

const ApiKey = secret("TEST_API_KEY", { label: "Test API key" })
const Email = secret("TEST_EMAIL", {
  optional: true,
  sensitive: false,
  schema: Schema.String.check(Schema.isPattern(/^\S+@\S+$/u)),
})
const Port = secret("TEST_PORT", { schema: Schema.FiniteFromString })

// Runs with only `env` as the environment and `keyring` as the keyring, never the real ones.
const provided = <A, E>(
  effect: Effect.Effect<A, E, BunServices.BunServices | Keyring>,
  env: Record<string, string> = {},
  keyring: Keyring = memoryKeyring(),
) =>
  effect.pipe(
    Effect.provide(layer(keyring)),
    Effect.provideService(ConfigProvider.ConfigProvider, ConfigProvider.fromEnvRecord(env)),
    Effect.provide(BunServices.layer),
  )

const run = <A, E>(
  effect: Effect.Effect<A, E, BunServices.BunServices | Keyring>,
  env: Record<string, string> = {},
  keyring: Keyring = memoryKeyring(),
) => provided(effect, env, keyring).pipe(Effect.runPromise)

test("the environment wins over the keyring", () =>
  run(
    ApiKey.resolve.pipe(Effect.map((key) => expect(Redacted.value(key)).toBe("from-env"))),
    { TEST_API_KEY: "from-env" },
    memoryKeyring({ TEST_API_KEY: "stored" }),
  ))

test("falls back to the keyring when the environment is unset or blank, trimming the value", () =>
  run(
    ApiKey.resolve.pipe(Effect.map((key) => expect(Redacted.value(key)).toBe("stored"))),
    { TEST_API_KEY: "  " },
    memoryKeyring({ TEST_API_KEY: " stored\n" }),
  ))

test("a missing required secret fails; a missing optional one is none", () =>
  run(
    Effect.gen(function* () {
      const error = yield* Effect.flip(ApiKey.resolve)
      expect(error.reason).toBe("missing")
      expect(error.message).toContain("TEST_API_KEY")
      const email = yield* Email.resolve
      expect(email).toEqual(Option.none())
    }),
  ))

test("decodes with the schema and rejects values that do not match", () =>
  Effect.gen(function* () {
    const port = yield* provided(Port.resolve, { TEST_PORT: "8080" })
    expect(Redacted.value(port)).toBe(8080)
    const error = yield* provided(Effect.flip(Email.resolve), {}, memoryKeyring({ TEST_EMAIL: "not an email" }))
    expect(error.reason).toBe("invalid")
    expect(error.message).toContain("keyring")
  }).pipe(Effect.runPromise))

test("values are typed and branded by name", () => {
  const program = Effect.gen(function* () {
    const key: Value<"TEST_API_KEY"> = yield* ApiKey.resolve
    const email: Option.Option<Value<"TEST_EMAIL">> = yield* Email.resolve
    const port: Value<"TEST_PORT", number> = yield* Port.resolve
    // @ts-expect-error a key is not interchangeable with another secret's
    const wrong: Value<"OTHER_KEY"> = key
    return [key, email, port, wrong]
  })
  return run(program, { TEST_API_KEY: "k", TEST_PORT: "1" })
})

const stale = () => new KeyringBackendError({ message: "stale connection" })

const failing = (failures: { count: number }): Backend => ({
  get: () =>
    Effect.sync(() => {
      failures.count += 1
    }).pipe(Effect.andThen(Effect.fail(stale()))),
  set: () => Effect.fail(stale()),
  remove: () => Effect.fail(stale()),
})

const working = (entries: Map<string, string>): Backend => ({
  get: (name) => Effect.sync(() => Option.fromUndefinedOr(entries.get(name))),
  set: (name, value) => Effect.sync(() => void entries.set(name, value)),
  remove: (name) => Effect.sync(() => entries.delete(name)),
})

test("recovers through the next backend when the first fails", () => {
  const failures = { count: 0 }
  const keyring = fromBackends([failing(failures), working(new Map([["TEST_API_KEY", "recovered"]]))], {
    retryDelay: "1 millis",
  })
  return run(
    ApiKey.resolve.pipe(
      Effect.map((key) => {
        expect(Redacted.value(key)).toBe("recovered")
        expect(failures.count).toBe(1)
      }),
    ),
    {},
    keyring,
  )
})

test("retries while the keyring comes back, then reports every backend's failure", () => {
  const entries = new Map([["TEST_API_KEY", "back"]])
  let down = 2
  const flaky: Backend = {
    ...working(entries),
    get: Effect.fn("credentials.test.flakyGet")(function* (name: string) {
      if (down > 0) {
        down -= 1
        return yield* new KeyringBackendError({ message: "daemon restarting" })
      }
      return Option.fromUndefinedOr(entries.get(name))
    }),
  }
  const failures = { count: 0 }
  const dead = fromBackends([failing(failures), failing(failures)], { retryDelay: "1 millis", retryTimes: 2 })
  return Effect.gen(function* () {
    const key = yield* provided(ApiKey.resolve, {}, fromBackends([flaky], { retryDelay: "1 millis" }))
    expect(Redacted.value(key)).toBe("back")

    const error = yield* provided(Effect.flip(ApiKey.resolve), {}, dead)
    expect(error.reason).toBe("keyring")
    expect(error.message).toContain("stale connection; then stale connection")
    expect(failures.count).toBe(6)
  }).pipe(Effect.runPromise)
})

test("login --from-env stores the environment, keeps what is stored, and lists required secrets it lacks", () => {
  const keyring = memoryKeyring({ TEST_PORT: "1" })
  return Effect.gen(function* () {
    yield* provided(make([ApiKey, Port, Email]).login({ fromEnv: true }), { TEST_API_KEY: "new" }, keyring)
    const stored = yield* Effect.all([keyring.get("TEST_API_KEY"), keyring.get("TEST_PORT")], { concurrency: 1 })
    expect(stored).toEqual([Option.some("new"), Option.some("1")])

    const error = yield* provided(Effect.flip(make([ApiKey, Port]).login({ fromEnv: true })), {}, memoryKeyring())
    expect(error.message).toContain("TEST_API_KEY, TEST_PORT")
  }).pipe(Effect.runPromise)
})

test("login --force without a terminal keeps what is stored", () => {
  const keyring = memoryKeyring({ TEST_API_KEY: "stored" })
  return run(
    Effect.gen(function* () {
      yield* make([ApiKey]).login({ fromEnv: true, force: true })
      const stored = yield* keyring.get("TEST_API_KEY")
      expect(stored).toEqual(Option.some("stored"))
    }),
    {},
    keyring,
  )
})

test("login keeps a secret the locked vault holds instead of failing", () => {
  const locked: Keyring = {
    get: (name) =>
      Effect.fail(
        new CredentialsError({ secret: name, reason: "locked", message: `${name} is in the vault, which is locked` }),
      ),
    set: () => Effect.void,
    remove: () => Effect.succeed(false),
  }
  return run(make([ApiKey]).login({ fromEnv: true, force: true }), {}, locked)
})

test("login refuses an environment value that does not match the schema", () =>
  run(
    Effect.flip(make([Port]).login({ fromEnv: true })).pipe(
      Effect.map((error) => expect(Schema.is(CredentialsError)(error) && error.reason).toBe("invalid")),
    ),
    { TEST_PORT: "eighty" },
  ))

test("lookup tells the environment from the keyring", () =>
  run(
    Effect.gen(function* () {
      const found = yield* Effect.all([ApiKey.lookup, Port.lookup, Email.lookup], { concurrency: 1 })
      expect(
        Array.map(
          found,
          Option.map((entry) => entry.source),
        ),
      ).toEqual([Option.some("env"), Option.some("keyring"), Option.none()])
    }),
    { TEST_API_KEY: "from-env" },
    memoryKeyring({ TEST_API_KEY: "stored", TEST_PORT: "1" }),
  ))

test("logout removes stored secrets", () => {
  const keyring = memoryKeyring({ TEST_API_KEY: "k" })
  return run(
    Effect.gen(function* () {
      yield* make([ApiKey, Email]).logout
      const stored = yield* keyring.get("TEST_API_KEY")
      expect(stored).toEqual(Option.none())
    }),
    {},
    keyring,
  )
})

test("generate stores a random key and replaces a stored one only when asked", () => {
  const keyring = memoryKeyring()
  const stored = keyring.get("TEST_API_KEY").pipe(Effect.map(Option.getOrElse(() => "")))
  return run(
    Effect.gen(function* () {
      yield* generate("TEST_API_KEY")
      const first = yield* stored
      expect(first).toMatch(/^[\w-]{43}$/u)

      const error = yield* Effect.flip(generate("TEST_API_KEY"))
      expect(error.reason).toBe("exists")
      const kept = yield* stored
      expect(kept).toBe(first)

      yield* generate("TEST_API_KEY", { overwrite: true })
      const second = yield* stored
      expect(second).toMatch(/^[\w-]{43}$/u)
      expect(second).not.toBe(first)
    }),
    {},
    keyring,
  )
})

test("exists finds a stored key and fails with missing for another, reading the keyring only", () =>
  run(
    Effect.gen(function* () {
      yield* exists("TEST_API_KEY")
      const error = yield* Effect.flip(exists("TEST_EMAIL"))
      expect(error.reason).toBe("missing")
    }),
    { TEST_EMAIL: "me@example.com" },
    memoryKeyring({ TEST_API_KEY: "stored" }),
  ))

test("envOnlyLayer reads the environment only and refuses to store", () => {
  const resolveEnvOnly = <A, E>(effect: Effect.Effect<A, E, Keyring>, env: Record<string, string>) =>
    effect.pipe(
      Effect.provide(envOnlyLayer),
      Effect.provideService(ConfigProvider.ConfigProvider, ConfigProvider.fromEnvRecord(env)),
    )
  return Effect.gen(function* () {
    const key = yield* resolveEnvOnly(ApiKey.resolve, { TEST_API_KEY: "from-env" })
    expect(Redacted.value(key)).toBe("from-env")
    const missing = yield* resolveEnvOnly(Effect.flip(ApiKey.resolve), {})
    expect(missing.reason).toBe("missing")
    const refused = yield* resolveEnvOnly(Effect.flip(ApiKey.save("k")), {})
    expect(refused.message).toContain("set TEST_API_KEY in the environment")
  }).pipe(Effect.runPromise)
})

const piped = (input: string | Uint8Array): Layer.Layer<Stdio.Stdio> => {
  if (typeof input === "string") {
    return piped(new TextEncoder().encode(input))
  }
  return Stdio.layerTest({ stdin: Stream.make(input) })
}

const charInput = (char: string): Terminal.UserInput => ({
  input: Option.some(char),
  key: { name: char, ctrl: false, meta: false, shift: false },
})

const returnKey: Terminal.UserInput = {
  input: Option.some("\r"),
  key: { name: "return", ctrl: false, meta: false, shift: false },
}

const typedInputs = (lines: ReadonlyArray<string>): ReadonlyArray<Terminal.UserInput> =>
  Array.flatMap(lines, (line) => [...Array.map(globalThis.Array.from(line), charInput), returnKey])

// Mock terminal that replays keypresses and captures everything rendered by prompts.
const testTerminal = (inputs: ReadonlyArray<Terminal.UserInput>, displayed: string[]): Layer.Layer<Terminal.Terminal> =>
  Layer.succeed(
    Terminal.Terminal,
    Terminal.make({
      columns: Effect.succeed(80),
      rows: Effect.succeed(24),
      size: Effect.gen(function* () {
        const queue = yield* Queue.sliding<Terminal.Size, Cause.Done>(1)
        yield* Queue.offer(queue, { columns: 80, rows: 24 })
        return queue
      }),
      readInput: Effect.gen(function* () {
        const queue = yield* Queue.unbounded<Terminal.UserInput, Cause.Done>()
        yield* Queue.offerAll(queue, inputs)
        yield* Queue.end(queue)
        return queue
      }),
      readLine: Effect.fail(new Terminal.QuitError({})),
      display: (text) =>
        Effect.sync(() => {
          displayed.push(text)
        }),
    }),
  )

test("`elib keyring set` prompts without echoing the secret and rejects blank answers", () => {
  const keyring = memoryKeyring()
  const displayed: string[] = []
  const cli = Command.runWith(keyringCommand, { version: "test" })
  const program = Effect.gen(function* () {
    yield* cli(["set", "MY_API_KEY"])
    const stored = yield* keyring.get("MY_API_KEY")
    const rendered = Array.join(displayed, "")
    expect(stored).toEqual(Option.some("super-secret-value"))
    expect(rendered).not.toContain("super-secret-value")
    expect(rendered).toContain("MY_API_KEY")
    expect(rendered).toContain("required")
  })
  const testLayer = Layer.mergeAll(
    layer(keyring),
    testTerminal(typedInputs(["", "super-secret-value"]), displayed),
  ).pipe(Layer.provideMerge(BunServices.layer))
  return program.pipe(Effect.provide(testLayer), Effect.runPromise)
})

test("`elib keyring set --stdin` and `remove` store piped values, validate input, and delete entries", () => {
  const keyring = memoryKeyring()
  const lines: string[] = []
  const captureConsole = {
    ...globalThis.console,
    log: (...args: ReadonlyArray<string>) => void lines.push(Array.join(args, " ")),
  }
  const cli = Command.runWith(keyringCommand, { version: "test" })
  const runCli = (args: ReadonlyArray<string>, stdin: string | Uint8Array = "") => {
    const testLayer = Layer.mergeAll(piped(stdin), layer(keyring), Layer.succeed(Console.Console, captureConsole)).pipe(
      Layer.provideMerge(BunServices.layer),
    )
    return cli(args).pipe(Effect.provide(testLayer))
  }

  return Effect.gen(function* () {
    yield* runCli(["set", "PIPED_KEY", "--stdin"], "from-a-pipe\n")
    const first = yield* keyring.get("PIPED_KEY")
    expect(first).toEqual(Option.some("from-a-pipe"))

    yield* runCli(["set", "PIPED_KEY", "--stdin"], "\uFEFFupdated-secret\r\n")
    const updated = yield* keyring.get("PIPED_KEY")
    expect(updated).toEqual(Option.some("\uFEFFupdated-secret"))
    expect(Array.join(lines, "\n")).not.toContain("from-a-pipe")
    expect(Array.join(lines, "\n")).not.toContain("updated-secret")

    const empty = yield* Effect.flip(runCli(["set", "EMPTY", "--stdin"], "\n"))
    expect(Schema.is(CredentialsError)(empty) && empty.reason).toBe("invalid")

    const malformed = yield* Effect.flip(runCli(["set", "MALFORMED", "--stdin"], new Uint8Array([0xff])))
    expect(Schema.is(CredentialsError)(malformed) && malformed.reason).toBe("invalid")

    yield* runCli(["remove", "PIPED_KEY"])
    const removed = yield* keyring.get("PIPED_KEY")
    expect(removed).toEqual(Option.none())
    expect(lines).toContain("Removed PIPED_KEY from the keyring")

    yield* runCli(["remove", "PIPED_KEY"])
    expect(lines).toContain("PIPED_KEY was not in the keyring")
  }).pipe(Effect.runPromise)
})

test("fresh processes use the current Bun unless the app is standalone", () => {
  expect(freshRuntime(false, "/opt/bun", () => Option.some("/bin/bun"))).toEqual({ executable: "/opt/bun" })
  expect(freshRuntime(true, "/opt/app", () => Option.some("/bin/bun"))).toEqual({ executable: "/bin/bun" })
})

test("classic standalone builds can use their embedded CLI without Bun on PATH", () => {
  expect(freshRuntime(true, "/opt/app", () => Option.none())).toEqual({
    executable: "/opt/app",
    env: { BUN_BE_BUN: "1" },
  })
})

// Touches the real OS keyring, under its own service: CREDENTIALS_SMOKE=1 bun test credentials
const smoke = Effect.runSync(Config.String("CREDENTIALS_SMOKE").pipe(Config.withDefault(""))) === "1"

test.skipIf(!smoke)("round-trips through Bun.secrets, in process and in a fresh process", () => {
  const service = "effect-lib/credentials-smoke"
  const keyring = bunKeyring(service)
  return run(
    Effect.gen(function* () {
      yield* keyring.set("SMOKE", "value")
      const fresh = yield* fromBackends([freshProcess(service)]).get("SMOKE")
      expect(fresh).toEqual(Option.some("value"))
      const removed = yield* keyring.remove("SMOKE")
      expect(removed).toBe(true)
      const gone = yield* keyring.get("SMOKE")
      expect(gone).toEqual(Option.none())
    }),
  )
})
