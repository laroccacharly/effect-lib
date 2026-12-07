import { Context, type Duration, Effect, Layer, Option, Schedule, Schema } from "effect"

// One service for every app, so apps that declare the same secret name share the stored value.
export const SERVICE = "effect-lib/credentials"

export class CredentialsError extends Schema.TaggedError<CredentialsError>()("CredentialsError", {
  name: Schema.String,
  // missing: in neither the environment nor the keyring; invalid: does not match the schema; keyring: the OS keyring failed;
  // exists: the keyring already has it and overwriting was not asked for; locked: the keyring is locked, or refused the password to unlock it.
  reason: Schema.Literals(["missing", "invalid", "keyring", "exists", "locked"]),
  message: Schema.String,
}) {}

// Raw keyring access, one entry per name; get is none when the entry does not exist.
export interface Keyring {
  readonly get: (name: string) => Effect.Effect<Option.Option<string>, CredentialsError>
  readonly set: (name: string, value: string) => Effect.Effect<void, CredentialsError>
  // False when there was nothing to remove.
  readonly remove: (name: string) => Effect.Effect<boolean, CredentialsError>
}

// A way to reach the keyring; recovery tries each in order.
export interface Backend {
  readonly get: (name: string) => Promise<string | null>
  readonly set: (name: string, value: string) => Promise<void>
  readonly remove: (name: string) => Promise<boolean>
}

// Bun.secrets in this process. Its connection goes stale when the keyring daemon restarts.
export const inProcess = (service: string): Backend => ({
  get: async (name) => await Bun.secrets.get({ service, name }),
  set: async (name, value) => {
    await Bun.secrets.set({ service, name, value })
  },
  remove: async (name) => await Bun.secrets.delete({ service, name }),
})

class KeyringBackendError extends Schema.TaggedError<KeyringBackendError, { readonly brand: unique symbol }>()("KeyringBackendError", {
  message: Schema.String,
}) {}

const freshScript = `
const { op, service, name, value } = await Bun.stdin.json()
const result = op === "get" ? await Bun.secrets.get({ service, name }) : op === "set" ? await Bun.secrets.set({ service, name, value }) : await Bun.secrets.delete({ service, name })
process.stdout.write(JSON.stringify(result ?? null))
`

const fresh = async <A, I>(schema: Schema.Codec<A, I>, request: { readonly op: string; readonly service: string; readonly name: string; readonly value?: string }) => {
  // BUN_BE_BUN makes a `bun build --compile` binary act as bun. The request goes over stdin, so a value never shows in argv.
  const child = Bun.spawn([process.execPath, "-e", freshScript], {
    env: { ...process.env, BUN_BE_BUN: "1" },
    stdin: new Blob([JSON.stringify(request)]),
    stdout: "pipe",
    stderr: "pipe",
  })
  const [stdout, stderr, code] = await Promise.all([new Response(child.stdout).text(), new Response(child.stderr).text(), child.exited])
  if (code !== 0) {
    throw new KeyringBackendError({ message: stderr.trim() || `keyring subprocess exited with ${code}` })
  }
  return Schema.decodeSync(Schema.fromJsonString(schema))(stdout)
}

// Bun.secrets in a new process, which opens a new keyring connection.
export const freshProcess = (service: string): Backend => ({
  get: async (name) => await fresh(Schema.NullOr(Schema.String), { op: "get", service, name }),
  set: async (name, value) => {
    await fresh(Schema.Null, { op: "set", service, name, value })
  },
  remove: async (name) => await fresh(Schema.Boolean, { op: "delete", service, name }),
})

const describe = <C>(cause: C) => {
  if (cause instanceof Error) {
    return cause.message
  }
  return String(cause)
}

export interface RecoveryOptions {
  // Retries back off exponentially from `retryDelay`; the defaults, 3 from 200ms, wait about 1.4s in total,
  // enough for a restarted keyring daemon to come back.
  readonly retryDelay?: Duration.Input
  readonly retryTimes?: number
}

// The first backend's answer that does not throw; otherwise throws every failure, in order.
const firstSucceeding = async <A>(backends: ReadonlyArray<Backend>, run: (backend: Backend) => Promise<A>) => {
  const failures: string[] = []
  for (const backend of backends) {
    try {
      return await run(backend)
    } catch (cause) {
      failures.push(describe(cause))
    }
  }
  throw new KeyringBackendError({ message: failures.join("; then ") })
}

// Tries each backend in order, then retries the whole sequence on the schedule.
export const fromBackends = (backends: ReadonlyArray<Backend>, options: RecoveryOptions = {}): Keyring => {
  const attempt = <A>(name: string, action: string, run: (backend: Backend) => Promise<A>) =>
    Effect.tryPromise({
      try: async () => await firstSucceeding(backends, run),
      catch: (cause) =>
        new CredentialsError({
          name,
          reason: "keyring",
          message: `could not ${action} ${name} in the OS keyring (${describe(cause)}); on Linux this needs a running secret service such as GNOME Keyring`,
        }),
    }).pipe(Effect.retry({ schedule: Schedule.exponential(options.retryDelay ?? "200 millis"), times: options.retryTimes ?? 3 }))

  return {
    get: (name) => attempt(name, "read", async (backend) => await backend.get(name)).pipe(Effect.map(Option.fromNullishOr)),
    set: (name, value) => attempt(name, "store", async (backend) => await backend.set(name, value)),
    remove: (name) => attempt(name, "delete", async (backend) => await backend.remove(name)),
  }
}

// The OS keyring through Bun.secrets, falling back to a fresh process and retrying while the daemon restarts.
export const bunKeyring = (service = SERVICE, options: RecoveryOptions = {}): Keyring => fromBackends([inProcess(service), freshProcess(service)], options)

// An in-memory keyring for tests.
export const memoryKeyring = (initial: Readonly<Record<string, string>> = {}): Keyring => {
  const entries = new Map(Object.entries(initial))
  return {
    get: (name) => Effect.sync(() => Option.fromNullishOr(entries.get(name))),
    set: (name, value) => Effect.sync(() => void entries.set(name, value)),
    remove: (name) => Effect.sync(() => entries.delete(name)),
  }
}

// The keyring secrets read and write. Nothing is provided by default: provide it with `layer`.
export const Keyring: Context.Service<Keyring, Keyring> = Context.Service("effect-lib/credentials/Keyring")

export const layer = (keyring: Keyring): Layer.Layer<Keyring> => Layer.succeed(Keyring)(keyring)

// For runtimes without an OS keyring, like a Worker: every secret comes from the environment (Effect's Config),
// and login fails instead of storing.
export const envOnlyLayer: Layer.Layer<Keyring> = layer({
  get: () => Effect.succeedNone,
  set: (name) => Effect.fail(new CredentialsError({ name, reason: "keyring", message: `no keyring here: set ${name} in the environment` })),
  remove: () => Effect.succeed(false),
})
