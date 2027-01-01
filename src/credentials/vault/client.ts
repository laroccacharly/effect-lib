// Apps reading secrets from a running vault, falling back to the OS keyring for the secrets the vault does not hold.

import { Duration, Effect, Option, Schema } from "effect"
import { HttpClientRequest } from "effect/http"
import { unixSocketClient } from "../../shared/unix-http.ts"
import { bunKeyring, CredentialsError, type Keyring, type Stored } from "../keyring.ts"
import { resolveVaultSocket, secretPath, VaultAnswer, type VaultOptions } from "./protocol.ts"
import { remoteVault, requestRemote } from "./remote.ts"

const DEFAULT_REQUEST_TIMEOUT = Duration.seconds(5)

const unreadable = (name: string, socket: string) => () =>
  new CredentialsError({
    secret: name,
    reason: "keyring",
    message: `the vault at ${socket} gave an unreadable answer about ${name}`,
  })

const timedOut = (name: string, socket: string, timeout: Duration.Duration) =>
  new CredentialsError({
    secret: name,
    reason: "keyring",
    message: `timed out asking the vault at ${socket} about ${name} after ${Duration.format(timeout)}`,
  })

const decodeAnswer = (name: string, socket: string, body: string) =>
  Schema.decodeEffect(Schema.fromJsonString(VaultAnswer))(body).pipe(Effect.mapError(unreadable(name, socket)))

// None when no vault listens on the socket; fails on non-2xx responses, unreadable bodies, or timeouts.
const requestBody = (
  socket: string,
  name: string,
  timeout: Duration.Duration,
): Effect.Effect<Option.Option<string>, CredentialsError> =>
  unixSocketClient(socket).pipe(
    Effect.flatMap((client) => client.execute(HttpClientRequest.get(`http://vault${secretPath(name)}`))),
    Effect.flatMap((response) => {
      if (response.status < 200 || response.status >= 300) {
        return Effect.fail(unreadable(name, socket)())
      }
      return response.text.pipe(Effect.mapError(unreadable(name, socket)))
    }),
    Effect.asSome,
    Effect.catchTag("HttpClientError", () => Effect.succeed(Option.none<string>())),
    Effect.timeoutOrElse({
      duration: timeout,
      orElse: () => Effect.fail(timedOut(name, socket, timeout)),
    }),
  )

// The vault's answer about `name`; none when there is no vault to ask.
const askVault = Effect.fn("vault.ask")(function* (
  name: string,
  options: VaultOptions,
): Effect.fn.Return<Option.Option<VaultAnswer>, CredentialsError> {
  const socket = yield* resolveVaultSocket(options)
  const timeout = Duration.fromInputUnsafe(options.timeout ?? DEFAULT_REQUEST_TIMEOUT)
  const body = yield* requestBody(socket, name, timeout)
  if (Option.isNone(body)) {
    return Option.none<VaultAnswer>()
  }
  const answer = yield* decodeAnswer(name, socket, body.value)
  return Option.some(answer)
})

const couldNotRead = (name: string, message: string) =>
  new CredentialsError({ secret: name, reason: "keyring", message: `the vault could not read ${name}: ${message}` })

// `missing` decides what a secret the vault does not hold resolves to.
const valueOf = (name: string, missing: Effect.Effect<Option.Option<string>, CredentialsError>) =>
  VaultAnswer.match({
    found: ({ value }) => Effect.succeedSome(value),
    missing: () => missing,
    locked: ({ message }) =>
      Effect.fail(
        new CredentialsError({
          secret: name,
          reason: "locked",
          message: `${name} is in the vault, which is locked: ${message}`,
        }),
      ),
    failed: ({ message }) => Effect.fail(couldNotRead(name, message)),
  })

const readOnly = (name: string) =>
  Effect.fail(
    new CredentialsError({
      secret: name,
      reason: "keyring",
      message: `the vault is read-only here: change ${name} with the vault's own commands`,
    }),
  )

// Only the vault: fails when none is running, and never writes.
export const vaultKeyring = (options: VaultOptions = {}): Keyring => {
  const notRunning = (name: string) =>
    new CredentialsError({
      secret: name,
      reason: "keyring",
      message: `no vault is running to read ${name} from; start it, or point EFFECT_LIB_VAULT at its socket`,
    })

  return {
    get: (name) =>
      askVault(name, options).pipe(
        Effect.flatMap(
          Option.match({ onNone: () => Effect.fail(notRunning(name)), onSome: valueOf(name, Effect.succeedNone) }),
        ),
      ),
    set: readOnly,
    remove: readOnly,
  }
}

const heldByVault = (name: string) =>
  new CredentialsError({
    secret: name,
    reason: "keyring",
    message: `${name} is in the vault, which would hide a change to the OS keyring: change it with the vault's own commands`,
  })

const fromRemote = Effect.fn("vault.remote")(function* (
  name: string,
  options: VaultOptions,
): Effect.fn.Return<Option.Option<Stored>, CredentialsError> {
  const url = yield* remoteVault(name)
  if (Option.isNone(url)) return Option.none<Stored>()
  const timeout = Duration.fromInputUnsafe(options.timeout ?? DEFAULT_REQUEST_TIMEOUT)
  const body = yield* requestRemote(url.value, name, timeout)
  const answer = yield* decodeAnswer(name, url.value, body)
  const remote = yield* valueOf(name, Effect.succeedNone)(answer)
  return Option.map(remote, (value): Stored => ({ value, source: "remote" }))
})

// The vault first, then `fallback` for what it does not hold, or for everything while no vault runs.
// A secret the locked vault holds fails rather than falling back, so a stale copy is never read.
// Writes go to `fallback`, except for a secret the vault holds, locked or not, whose fallback copy would never be read.
export const defaultKeyring = (options: VaultOptions & { readonly fallback?: Keyring } = {}): Keyring => {
  const fallback = options.fallback ?? bunKeyring()

  const unlessInVault = <A>(name: string, write: Effect.Effect<A, CredentialsError>) =>
    askVault(name, options).pipe(
      Effect.flatMap(
        Option.match({
          onNone: () => write,
          onSome: VaultAnswer.match({
            found: () => Effect.fail(heldByVault(name)),
            locked: () => Effect.fail(heldByVault(name)),
            missing: () => write,
            failed: ({ message }) => Effect.fail(couldNotRead(name, message)),
          }),
        }),
      ),
    )

  const getWithSource = Effect.fnUntraced(function* (name: string) {
    const answer = yield* askVault(name, options)
    const local = yield* Option.match(answer, {
      onNone: () => fallback.get(name),
      onSome: valueOf(name, fallback.get(name)),
    })
    if (Option.isSome(local)) return Option.some<Stored>({ value: local.value, source: "keyring" })
    return yield* fromRemote(name, options)
  })

  return {
    getWithSource,
    get: (name) => getWithSource(name).pipe(Effect.map(Option.map((stored) => stored.value))),
    set: (name, value) => unlessInVault(name, fallback.set(name, value)),
    remove: (name) => unlessInVault(name, fallback.remove(name)),
  }
}
