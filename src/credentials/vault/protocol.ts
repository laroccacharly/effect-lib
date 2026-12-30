// The vault protocol: a separate process that holds secrets, can be locked, and answers GET /secrets/:name on a Unix socket.
// Read-only on purpose: apps read through it, and only the vault's own commands change what it holds.

import { Config, type Duration, Effect, Option, Schema, String as Str } from "effect"
import {
  defaultEffectLibHome,
  EFFECT_LIB_HOME_ENV,
  EFFECT_LIB_VAULT_ENV,
  vaultSocketForUserHome,
  vaultSocketIn,
} from "./paths.ts"

export const VaultAnswer = Schema.TaggedUnion({
  found: { value: Schema.String },
  missing: {},
  // The vault holds the secret but is locked; the message says how to unlock it.
  locked: { message: Schema.String },
  failed: { message: Schema.String },
})
export type VaultAnswer = typeof VaultAnswer.Type

export interface VaultOptions {
  // The vault's socket; defaults to $EFFECT_LIB_VAULT, then $EFFECT_LIB_HOME/run/vault.sock, then ~/.effect-lib/run/vault.sock.
  readonly socket?: string
  // How long a client waits for the vault to answer one secret lookup.
  readonly timeout?: Duration.Input
}

export const secretPath = (name: string) => `/secrets/${encodeURIComponent(name)}`

const nonEmptyEnv = (name: string): Effect.Effect<Option.Option<string>> =>
  Config.String(name).pipe(
    Config.withDefault(""),
    Effect.orElseSucceed(() => ""),
    Effect.map((value) => Option.liftPredicate(value, (text) => Str.isNonEmpty(Str.trim(text)))),
  )

const defaultSocket: Effect.Effect<string> = Effect.gen(function* () {
  const explicit = yield* nonEmptyEnv(EFFECT_LIB_VAULT_ENV)
  if (Option.isSome(explicit)) return explicit.value
  const appHome = yield* nonEmptyEnv(EFFECT_LIB_HOME_ENV)
  if (Option.isSome(appHome)) return vaultSocketIn(appHome.value)
  const userHome = yield* nonEmptyEnv("HOME")
  if (Option.isSome(userHome)) return vaultSocketForUserHome(userHome.value)
  return vaultSocketIn(defaultEffectLibHome())
})

// Resolves the vault socket from options, $EFFECT_LIB_VAULT, $EFFECT_LIB_HOME, or ~/.effect-lib/run/vault.sock.
export const resolveVaultSocket = (options: VaultOptions = {}): Effect.Effect<string> => {
  if (options.socket !== undefined) {
    return Effect.succeed(options.socket)
  }
  return defaultSocket
}

// Public Option-returning wrapper kept for backwards compatibility with callers.
export const vaultSocket = (options: VaultOptions = {}): Effect.Effect<Option.Option<string>> =>
  resolveVaultSocket(options).pipe(Effect.asSome)
