import { Console, Effect, Redacted } from "effect"
import { Argument, Command, Flag } from "effect/cli"
import type { ChildProcessSpawner } from "effect/process"
import { type ClipboardError, copyToClipboard } from "./clipboard.ts"
import { exists, generate, remove, set } from "./credentials/commands.ts"
import type { CredentialsError, Keyring } from "./credentials/keyring.ts"
import { secret } from "./credentials/secret.ts"
import { stdinFlag } from "./credentials/value-input.ts"

// Copies the secret `name` to the clipboard: the environment first, then the keyring, like any app reading it.
const copyKey = Effect.fn("keyring.cp")(function* copyKey(
  name: string,
): Effect.fn.Return<void, CredentialsError | ClipboardError, Keyring | ChildProcessSpawner.ChildProcessSpawner> {
  const value = yield* secret(name).resolve
  yield* value.pipe(Redacted.value, copyToClipboard)
  yield* Console.log(`Copied ${name} to the clipboard`)
})

const nameArgument = Argument.String("name").pipe(Argument.withDescription("Key name, like MY_API_KEY"))

// `elib keyring set | cp | exists | generate | remove`.
export const keyringCommand = Command.make("keyring").pipe(
  Command.withDescription("Manage OS keyring entries shared by effect-lib apps (reads check the vault first)"),
  Command.withSubcommands([
    Command.make("set", { name: nameArgument, stdin: stdinFlag }, ({ name, stdin }) => set(name, { stdin })).pipe(
      Command.withDescription(
        "Store a secret in the keyring, prompting for its value without echoing it, or with --stdin reading it from standard input",
      ),
    ),
    Command.make("cp", { name: nameArgument }, ({ name }) => copyKey(name)).pipe(
      Command.withDescription("Copy a key from the keyring to the clipboard"),
    ),
    Command.make("exists", { name: nameArgument }, ({ name }) => exists(name)).pipe(
      Command.withDescription("Say whether the keyring has a key, without showing it; fails when it hasn't"),
    ),
    Command.make(
      "generate",
      {
        name: nameArgument,
        yes: Flag.Boolean("yes").pipe(
          Flag.withDefault(false),
          Flag.withDescription("Replace the key if the keyring already has it"),
        ),
      },
      ({ name, yes }) => generate(name, { overwrite: yes }),
    ).pipe(Command.withDescription("Store a new random key in the keyring; never replaces one without --yes")),
    Command.make("remove", { name: nameArgument }, ({ name }) => remove(name)).pipe(
      Command.withDescription("Remove a key from the keyring"),
    ),
  ]),
)
