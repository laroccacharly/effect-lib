import { Duration, Effect, Option, Predicate, Schema } from "effect"
import { directClient } from "../../shared/unix-http.ts"
import { CredentialsError } from "../keyring.ts"
import { configIn } from "./paths.ts"
import { effectLibHome, secretPath } from "./protocol.ts"

const Origin = Schema.URLFromString.check(
  Schema.makeFilter((url) => (url.protocol === "http:" || url.protocol === "https:") && url.href === `${url.origin}/`),
)
const Config = Schema.fromJsonString(Schema.Struct({ remoteVault: Schema.optionalKey(Origin) }))

const failure = (secret: string, message: string) => new CredentialsError({ secret, reason: "keyring", message })

// A missing file opts out; a broken config must not turn a failed read into a missing secret.
export const remoteVault = Effect.fnUntraced(function* (name: string) {
  const home = yield* effectLibHome
  const path = configIn(home)
  const text = yield* Effect.tryPromise({
    try: () => Bun.file(path).text(),
    catch: (cause) => Predicate.hasProperty(cause, "code") && cause.code === "ENOENT",
  }).pipe(
    Effect.catch((absent) => {
      if (absent) return Effect.succeed("{}")
      return Effect.fail(failure(name, `could not read remote vault config at ${path}`))
    }),
  )
  const config = yield* Schema.decodeEffect(Config)(text).pipe(
    Effect.mapError(() => failure(name, `invalid remote vault config at ${path}: expected an HTTP(S) origin`)),
  )
  return Option.map(Option.fromNullishOr(config.remoteVault), (url) => url.origin)
})

export const requestRemote = (url: string, name: string, timeout: Duration.Duration) => {
  const target = `remote vault at ${url}`
  const unreachable = () => failure(name, `could not reach the ${target} to read ${name}`)
  return directClient({ redirect: "manual", proxy: false }).pipe(
    Effect.flatMap((client) => client.get(`${url}${secretPath(name)}`)),
    Effect.mapError(unreachable),
    Effect.flatMap((response) => {
      if (response.status !== 200) {
        return Effect.fail(failure(name, `the ${target} returned HTTP ${response.status} for ${name}`))
      }
      return response.text.pipe(Effect.mapError(unreachable))
    }),
    Effect.timeoutOrElse({
      duration: timeout,
      orElse: () =>
        Effect.fail(failure(name, `timed out asking the ${target} about ${name} after ${Duration.format(timeout)}`)),
    }),
  )
}
