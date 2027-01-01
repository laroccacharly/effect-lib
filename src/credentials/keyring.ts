import {
  Array,
  Context,
  type Duration,
  Effect,
  Layer,
  Option,
  Predicate,
  Record,
  Schedule,
  Schema,
  String,
} from "effect"

// One service for every app, so apps that declare the same secret name share the stored value.
export const SERVICE = "effect-lib/credentials"

export class CredentialsError extends Schema.TaggedError<CredentialsError, { readonly brand: unique symbol }>()(
  "CredentialsError",
  {
    // The secret's name, like OPENAI_API_KEY.
    secret: Schema.String,
    // missing: in neither the environment nor the keyring; invalid: does not match the schema; keyring: the OS keyring failed;
    // exists: the keyring already has it and overwriting was not asked for; locked: the keyring is locked, or refused the password to unlock it.
    reason: Schema.Literals(["missing", "invalid", "keyring", "exists", "locked"]),
    message: Schema.String,
  },
) {}

// Raw keyring access, one entry per name; get is none when the entry does not exist.
export interface Keyring {
  readonly getWithSource?: (name: string) => Effect.Effect<Option.Option<Stored>, CredentialsError>
  readonly get: (name: string) => Effect.Effect<Option.Option<string>, CredentialsError>
  readonly set: (name: string, value: string) => Effect.Effect<void, CredentialsError>
  // False when there was nothing to remove.
  readonly remove: (name: string) => Effect.Effect<boolean, CredentialsError>
}

export interface Stored {
  readonly source: "keyring" | "remote"
  readonly value: string
}

export const readStored = (keyring: Keyring, name: string) =>
  keyring.getWithSource?.(name) ??
  keyring.get(name).pipe(Effect.map(Option.map((value): Stored => ({ value, source: "keyring" }))))

// A way to reach the keyring; recovery tries each in order. Each failure is a KeyringBackendError.
export interface Backend {
  readonly get: (name: string) => Effect.Effect<Option.Option<string>, KeyringBackendError>
  readonly set: (name: string, value: string) => Effect.Effect<void, KeyringBackendError>
  readonly remove: (name: string) => Effect.Effect<boolean, KeyringBackendError>
}

export class KeyringBackendError extends Schema.TaggedError<KeyringBackendError, { readonly brand: unique symbol }>()(
  "KeyringBackendError",
  {
    message: Schema.String,
  },
) {}

const describe = <C>(cause: C) => {
  if (Predicate.isError(cause)) {
    return cause.message
  }
  return globalThis.String(cause)
}

const backendCall = <A>(run: () => Promise<A>) =>
  Effect.tryPromise({ try: run, catch: (cause) => new KeyringBackendError({ message: describe(cause) }) })

// Bun.secrets in this process. Its connection goes stale when the keyring daemon restarts.
export const inProcess = (service: string): Backend => ({
  get: (name) => backendCall(() => Bun.secrets.get({ service, name })).pipe(Effect.map(Option.fromNullOr)),
  set: (name, value) => backendCall(() => Bun.secrets.set({ service, name, value })),
  remove: (name) => backendCall(() => Bun.secrets.delete({ service, name })),
})

const freshScript = `
const { op, service, name, value } = await Bun.stdin.json()
const result = op === "get" ? await Bun.secrets.get({ service, name }) : op === "set" ? await Bun.secrets.set({ service, name, value }) : await Bun.secrets.delete({ service, name })
process.stdout.write(JSON.stringify(result ?? null))
`

const FreshRequest = Schema.fromJsonString(
  Schema.Struct({
    op: Schema.String,
    service: Schema.String,
    name: Schema.String,
    value: Schema.optionalKey(Schema.String),
  }),
)
type FreshRequest = typeof FreshRequest.Type

// AOT and trimmed binaries lack the Bun CLI. Classic builds can still run without Bun on PATH.
export const freshRuntime = (standalone: boolean, execPath: string, findBun: () => Option.Option<string>) => {
  if (!standalone) {
    return { executable: execPath }
  }
  const bun = findBun()
  if (Option.isSome(bun)) {
    return { executable: bun.value }
  }
  return { executable: execPath, env: { BUN_BE_BUN: "1" } }
}

const runFresh = (request: string) =>
  backendCall(() => {
    const runtime = freshRuntime(Bun.isStandaloneExecutable, process.execPath, () =>
      Option.fromNullOr(Bun.which("bun")),
    )
    // Keep the request on stdin so the secret never appears in argv.
    const child = Bun.spawn([runtime.executable, "-e", freshScript], {
      env: { ...process.env, ...runtime.env },
      stdin: new Blob([request]),
      stdout: "pipe",
      stderr: "pipe",
    })
    return Promise.all([new Response(child.stdout).text(), new Response(child.stderr).text(), child.exited])
  })

const fresh = Effect.fnUntraced(function* <A, I>(schema: Schema.Codec<A, I>, request: FreshRequest) {
  const encoded = yield* Schema.encodeEffect(FreshRequest)(request).pipe(
    Effect.mapError((error) => new KeyringBackendError({ message: error.message })),
  )
  const [stdout, stderr, code] = yield* runFresh(encoded)
  if (code !== 0) {
    return yield* new KeyringBackendError({ message: String.trim(stderr) || `keyring subprocess exited with ${code}` })
  }
  return yield* Schema.decodeEffect(Schema.fromJsonString(schema))(stdout).pipe(
    Effect.mapError((error) => new KeyringBackendError({ message: error.message })),
  )
})

// Bun.secrets in a new process, which opens a new keyring connection.
export const freshProcess = (service: string): Backend => ({
  get: (name) => fresh(Schema.OptionFromNullOr(Schema.String), { op: "get", service, name }),
  set: (name, value) => fresh(Schema.Null, { op: "set", service, name, value }).pipe(Effect.asVoid),
  remove: (name) => fresh(Schema.Boolean, { op: "delete", service, name }),
})

export interface RecoveryOptions {
  // Retries back off exponentially from `retryDelay`; the defaults, 3 from 200ms, wait about 1.4s in total,
  // enough for a restarted keyring daemon to come back.
  readonly retryDelay?: Duration.Input
  readonly retryTimes?: number
}

// The first backend's answer that does not fail; otherwise fails with every failure, in order.
const firstSucceeding = <A>(
  backends: ReadonlyArray<Backend>,
  run: (backend: Backend) => Effect.Effect<A, KeyringBackendError>,
) => {
  const tryFrom = (index: number, failures: ReadonlyArray<string>): Effect.Effect<A, KeyringBackendError> =>
    Option.match(Array.get(backends, index), {
      onNone: () => Effect.fail(new KeyringBackendError({ message: Array.join(failures, "; then ") })),
      onSome: (backend) => run(backend).pipe(Effect.catch((error) => tryFrom(index + 1, [...failures, error.message]))),
    })
  return tryFrom(0, [])
}

// Tries each backend in order, then retries the whole sequence on the schedule.
export const fromBackends = (backends: ReadonlyArray<Backend>, options: RecoveryOptions = {}): Keyring => {
  const attempt = <A>(name: string, action: string, run: (backend: Backend) => Effect.Effect<A, KeyringBackendError>) =>
    firstSucceeding(backends, run).pipe(
      Effect.retry({
        schedule: Schedule.exponential(options.retryDelay ?? "200 millis"),
        times: options.retryTimes ?? 3,
      }),
      Effect.mapError(
        (cause) =>
          new CredentialsError({
            secret: name,
            reason: "keyring",
            message: `could not ${action} ${name} in the OS keyring (${cause.message}); on Linux this needs a running secret service such as GNOME Keyring`,
          }),
      ),
    )

  return {
    get: (name) => attempt(name, "read", (backend) => backend.get(name)),
    set: (name, value) => attempt(name, "store", (backend) => backend.set(name, value)),
    remove: (name) => attempt(name, "delete", (backend) => backend.remove(name)),
  }
}

// The OS keyring through Bun.secrets, falling back to a fresh process and retrying while the daemon restarts.
export const bunKeyring = (service = SERVICE, options: RecoveryOptions = {}): Keyring =>
  fromBackends([inProcess(service), freshProcess(service)], options)

// An in-memory keyring for tests.
export const memoryKeyring = (initial: Readonly<Record<string, string>> = {}): Keyring => {
  const entries = new Map(Record.toEntries(initial))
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
  set: (name) =>
    Effect.fail(
      new CredentialsError({
        secret: name,
        reason: "keyring",
        message: `no keyring here: set ${name} in the environment`,
      }),
    ),
  remove: () => Effect.succeed(false),
})
