import { Array, Console, Effect, Match, Option, Predicate, Redacted, type Stdio, String, type Terminal } from "effect"
import { Command, Flag, Prompt } from "effect/cli"
import { CredentialsError, Keyring, readStored } from "./keyring.ts"
import type { Found, SecretEntry } from "./secret.ts"
import { readValue } from "./value-input.ts"

export interface LoginOptions {
  // Never prompt: store what the environment has and fail listing the required secrets it lacks.
  readonly fromEnv?: boolean
  // Prompt again for secrets the keyring already has, e.g. to rotate a key; empty keeps the stored value.
  readonly force?: boolean
}

const promptMessage = (entry: SecretEntry, stored: boolean) => {
  const details: string[] = []
  if (entry.label !== entry.name) {
    details.push(entry.name)
  }
  if (stored) {
    details.push("empty to keep")
  } else if (entry.optional) {
    details.push("empty to skip")
  }
  if (details.length === 0) {
    return entry.label
  }
  return `${entry.label} (${Array.join(details, ", ")})`
}

// `stored` lets an empty answer keep the value the keyring already has.
const promptFor = (entry: SecretEntry, stored: boolean) => {
  const options = {
    message: promptMessage(entry, stored),
    validate: (value: string): Effect.Effect<string, string> => {
      const trimmed = String.trim(value)
      if (trimmed === "" && (entry.optional || stored)) {
        return Effect.succeed("")
      }
      if (trimmed === "") {
        return Effect.fail("required")
      }
      return entry.validate(trimmed).pipe(Effect.as(trimmed))
    },
  }
  if (entry.sensitive) {
    return Prompt.run(Prompt.Password(options)).pipe(Effect.map(Redacted.value))
  }
  return Prompt.run(Prompt.String(options))
}

const promptAndSave = Effect.fnUntraced(function* (entry: SecretEntry, stored: boolean) {
  const text = yield* promptFor(entry, stored)
  if (text === "" && stored) {
    return yield* Console.log(`Kept the stored ${entry.name}`)
  }
  if (text === "") {
    return yield* Console.log(`Skipped ${entry.name}`)
  }
  yield* entry.save(text)
  yield* Console.log(`Stored ${entry.name}`)
})

type LoginAction =
  | { readonly _tag: "StoreFromEnv"; readonly text: string }
  | { readonly _tag: "Keep" }
  | { readonly _tag: "Locked" }
  | { readonly _tag: "Prompt"; readonly stored: boolean }
  | { readonly _tag: "Skip" }
  | { readonly _tag: "Missing" }

const loginAction = (
  entry: SecretEntry,
  found: Option.Option<Found>,
  options: LoginOptions,
  interactive: boolean,
): LoginAction => {
  if (Option.isSome(found) && found.value.source === "env") {
    return { _tag: "StoreFromEnv", text: Redacted.value(found.value.text) }
  }
  if (Option.isSome(found) && (options.force !== true || !interactive)) {
    return { _tag: "Keep" }
  }
  if (interactive) {
    return { _tag: "Prompt", stored: Option.isSome(found) }
  }
  if (entry.optional) {
    return { _tag: "Skip" }
  }
  return { _tag: "Missing" }
}

const runLoginAction = (entry: SecretEntry, action: LoginAction) =>
  Match.value(action).pipe(
    Match.tagsExhaustive({
      StoreFromEnv: ({ text }) =>
        entry.save(text).pipe(Effect.andThen(Console.log(`Stored ${entry.name} from the environment`))),
      Keep: () => Console.log(`${entry.name} is already stored`),
      Locked: () => Console.log(`${entry.name} is already stored, in the locked vault`),
      Prompt: ({ stored }) => promptAndSave(entry, stored),
      Skip: () => Effect.void,
      Missing: () => Effect.void,
    }),
  )

// A secret the locked vault holds is stored: login keeps it, as the vault refuses writes to it anyway.
const lookupAction = (entry: SecretEntry, options: LoginOptions, interactive: boolean) =>
  entry.lookup.pipe(
    Effect.map((found): LoginAction => loginAction(entry, found, options, interactive)),
    Effect.catchIf(
      (error) => error.reason === "locked",
      (): Effect.Effect<LoginAction> => Effect.succeed({ _tag: "Locked" }),
    ),
  )

const loginEntry = Effect.fnUntraced(function* loginEntry(
  entry: SecretEntry,
  options: LoginOptions,
  interactive: boolean,
) {
  const action = yield* lookupAction(entry, options, interactive)
  yield* runLoginAction(entry, action)
  return action
})

// Stores each secret the environment has, keeps what the keyring already has, and prompts for the rest.
// Without a terminal it behaves as `fromEnv`.
export const login = Effect.fn("credentials.login")(function* login(
  secrets: ReadonlyArray<SecretEntry>,
  options: LoginOptions = {},
): Effect.fn.Return<void, CredentialsError | Terminal.QuitError, Prompt.Environment | Keyring> {
  const interactive = options.fromEnv !== true && process.stdin.isTTY
  const actions = yield* Effect.forEach(secrets, (entry) => loginEntry(entry, options, interactive), { concurrency: 1 })
  const missingEntries = Array.filter(Array.zip(secrets, actions), ([, action]) =>
    Predicate.isTagged(action, "Missing"),
  )
  const missing = Array.join(
    Array.map(missingEntries, ([entry]) => entry.name),
    ", ",
  )
  if (missing !== "") {
    return yield* new CredentialsError({
      secret: missing,
      reason: "missing",
      message: `not set: ${missing}; export them, or run login in a terminal to be prompted`,
    })
  }
})

// Removes each secret from the keyring. Other apps that declare the same names lose them too.
export const logout = Effect.fn("credentials.logout")(function* logout(
  secrets: ReadonlyArray<SecretEntry>,
): Effect.fn.Return<void, CredentialsError, Keyring> {
  for (const entry of secrets) {
    if (yield* entry.remove) {
      yield* Console.log(`Removed ${entry.name}`)
      continue
    }
    yield* Console.log(`No stored ${entry.name}`)
  }
})

export interface SetOptions {
  // Read the value from standard input instead of prompting; one trailing newline is dropped.
  readonly stdin?: boolean
}

// Stores a secret under `name` in the keyring, prompting without echoing it, or reading from stdin.
export const set = Effect.fn("credentials.set")(function* set(
  name: string,
  options: SetOptions = {},
): Effect.fn.Return<void, CredentialsError | Terminal.QuitError, Keyring | Prompt.Environment | Stdio.Stdio> {
  const value = yield* readValue({ name, stdin: options.stdin ?? false })
  const keyring = yield* Keyring
  yield* keyring.set(name, value)
  yield* Console.log(`Stored ${name} in the keyring`)
})

// Removes `name` from the keyring, reporting whether it was there.
export const remove = Effect.fn("credentials.remove")(function* remove(
  name: string,
): Effect.fn.Return<void, CredentialsError, Keyring> {
  const keyring = yield* Keyring
  if (!(yield* keyring.remove(name))) {
    return yield* Console.log(`${name} was not in the keyring`)
  }
  yield* Console.log(`Removed ${name} from the keyring`)
})

export interface GenerateOptions {
  // Replace a key the keyring already has.
  readonly overwrite?: boolean
}

// 32 random bytes, base64url: 43 characters, safe in a header, a URL or an environment variable.
const randomKey = () =>
  crypto.getRandomValues(new Uint8Array(32)).toBase64({ alphabet: "base64url", omitPadding: true })

// Stores a new random key under `name` in the keyring. Refuses to replace a stored one unless `overwrite`.
export const generate = Effect.fn("credentials.generate")(function* generate(
  name: string,
  options: GenerateOptions = {},
): Effect.fn.Return<void, CredentialsError, Keyring> {
  const keyring = yield* Keyring
  const stored = yield* keyring.get(name)
  if (Option.isSome(stored) && options.overwrite !== true) {
    return yield* new CredentialsError({
      secret: name,
      reason: "exists",
      message: `${name} is already in the keyring; pass --yes to replace it`,
    })
  }
  yield* keyring.set(name, randomKey())
  if (Option.isSome(stored)) {
    return yield* Console.log(`Replaced ${name} with a new key`)
  }
  yield* Console.log(`Stored a new key as ${name}`)
})

// Says whether the keyring has an entry `name`, never its value; fails with "missing" when it hasn't. The environment isn't read.
export const exists = Effect.fn("credentials.exists")(function* exists(
  name: string,
): Effect.fn.Return<void, CredentialsError, Keyring> {
  const keyring = yield* Keyring
  const stored = yield* readStored(keyring, name)
  if (Option.isNone(stored)) {
    return yield* new CredentialsError({ secret: name, reason: "missing", message: `${name} is not in the keyring` })
  }
  if (stored.value.source === "remote") return yield* Console.log(`${name} is in the remote vault`)
  yield* Console.log(`${name} is in the keyring`)
})

const preview = (entry: SecretEntry, text: string) => {
  if (!entry.sensitive) {
    return text
  }
  if (text.length < 16) {
    return "••••"
  }
  return `${String.takeLeft(text, 4)}…${String.takeRight(text, 4)}`
}

const unset = (entry: SecretEntry) => {
  if (entry.optional) {
    return "not set (optional)"
  }
  return "missing"
}

// Prints where each secret comes from, with a masked preview; a keyring failure is printed, not raised.
export const status = Effect.fn("credentials.status")(function* status(
  secrets: ReadonlyArray<SecretEntry>,
): Effect.fn.Return<void, never, Keyring> {
  const width = Array.reduce(secrets, 0, (max, entry) => Math.max(max, entry.name.length))
  for (const entry of secrets) {
    const line = yield* entry.lookup.pipe(
      Effect.map(
        Option.match({
          onNone: () => unset(entry),
          onSome: ({ source, text }) => `${String.padEnd(7)(source)} ${preview(entry, Redacted.value(text))}`,
        }),
      ),
      Effect.catch((error) => Effect.succeed(`error   ${error.message}`)),
    )
    yield* Console.log(`${String.padEnd(width)(entry.name)}  ${line}`)
  }
})

const loginCommand = (secrets: ReadonlyArray<SecretEntry>, description: string) =>
  Command.make(
    "login",
    {
      fromEnv: Flag.Boolean("from-env").pipe(
        Flag.withDefault(false),
        Flag.withDescription("Never prompt; store only what the environment has"),
      ),
      force: Flag.Boolean("force").pipe(
        Flag.withDefault(false),
        Flag.withDescription("Prompt again for secrets that are already stored; empty keeps them"),
      ),
    },
    (options) => login(secrets, options),
  ).pipe(Command.withDescription(description))

// `auth login | logout | status` for these secrets, plus a top-level `login` shortcut for `auth login`.
// Spread both into the root command: `Command.withSubcommands([...commands(secrets), ...])`.
export const commands = (secrets: ReadonlyArray<SecretEntry>) => {
  const names = Array.join(
    Array.map(secrets, (entry) => entry.name),
    ", ",
  )
  const auth = Command.make("auth").pipe(
    Command.withDescription(`Manage ${names}: environment first, then the OS keyring`),
    Command.withSubcommands([
      loginCommand(secrets, `Store ${names} in the OS keyring, from the environment or prompts`),
      Command.make("logout", {}, () => logout(secrets)).pipe(
        Command.withDescription(`Remove ${names} from the OS keyring; other apps using these names lose them too`),
      ),
      Command.make("status", {}, () => status(secrets)).pipe(
        Command.withDescription(`Show where ${names} come from: environment, keyring, remote or missing`),
      ),
    ]),
  )
  return [auth, loginCommand(secrets, "Shortcut for `auth login`")] as const
}
