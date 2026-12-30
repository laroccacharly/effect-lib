// Where `set` takes a value from: a prompt, or with --stdin a pipe, so a value never leaks into shell history or logs.

import { Effect, Redacted, Stdio, Stream, String, type Terminal } from "effect"
import { Flag, Prompt } from "effect/cli"
import { CredentialsError } from "./keyring.ts"

export const stdinFlag = Flag.Boolean("stdin").pipe(
  Flag.withDescription(
    "Read the value from standard input instead of prompting, e.g. piped from another command; one trailing newline is dropped",
  ),
  Flag.withDefault(false),
)

export interface ReadValueInput {
  readonly name: string
  readonly stdin?: boolean
}

const required = (value: string): Effect.Effect<string, string> => {
  if (String.trim(value) === "") {
    return Effect.fail("required")
  }
  return Effect.succeed(value)
}

const malformedInput = (name: string) =>
  new CredentialsError({ secret: name, reason: "invalid", message: `Standard input for ${name} is not valid UTF-8` })

const emptyInput = (name: string) =>
  new CredentialsError({ secret: name, reason: "invalid", message: `Standard input gave no value for ${name}` })

const withoutTrailingNewline = String.replace(/\r?\n$/u, "")

const concatBytes = (chunks: ReadonlyArray<Uint8Array>) => {
  let total = 0
  for (const chunk of chunks) {
    total += chunk.length
  }
  const merged = new Uint8Array(total)
  let offset = 0
  for (const chunk of chunks) {
    merged.set(chunk, offset)
    offset += chunk.length
  }
  return merged
}

const readStdin = (name: string) =>
  Stdio.Stdio.pipe(
    Effect.flatMap((stdio) => Stream.runCollect(stdio.stdin)),
    Effect.mapError(
      (cause) =>
        new CredentialsError({
          secret: name,
          reason: "invalid",
          message: `Could not read standard input for ${name}: ${cause.message}`,
        }),
    ),
  )

// Strict, and keeping a byte order mark, so a value is stored exactly as piped or not at all.
const decodeExactly = (name: string, chunks: ReadonlyArray<Uint8Array>) =>
  Effect.try({
    try: () => new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(concatBytes(chunks)),
    catch: () => malformedInput(name),
  })

const fromStdin = (name: string): Effect.Effect<string, CredentialsError, Stdio.Stdio> =>
  readStdin(name).pipe(
    Effect.flatMap((chunks) => decodeExactly(name, chunks)),
    Effect.map(withoutTrailingNewline),
    Effect.filterOrFail(
      (value) => String.trim(value) !== "",
      () => emptyInput(name),
    ),
  )

const fromPrompt = (name: string): Effect.Effect<string, Terminal.QuitError, Prompt.Environment> =>
  Prompt.run(Prompt.Password({ message: name, validate: required })).pipe(Effect.map(Redacted.value))

export const readValue = (
  input: ReadValueInput,
): Effect.Effect<string, CredentialsError | Terminal.QuitError, Prompt.Environment | Stdio.Stdio> => {
  if (input.stdin === true) {
    return fromStdin(input.name)
  }
  return fromPrompt(input.name)
}
