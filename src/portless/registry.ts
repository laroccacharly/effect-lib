import type { Database } from "bun:sqlite"
import { Array, Clock, Context, Effect, FileSystem, Layer, Option, type Scope, String } from "effect"
import { SecureRandom } from "effect/crypto"
import {
  DEFAULT_EVENTS_LIMIT,
  EVENT_KIND_STALE,
  EVENT_KIND_STARTED,
  EVENT_KIND_STOPPED,
  PORTLESS_DIRECTORY_MODE,
  REGISTRY_FILE_MODE,
} from "./constants.ts"
import {
  deleteService,
  insertEvent,
  isPidAlive,
  selectEvents,
  selectPort,
  selectService,
  selectServices,
  upsertPort,
  upsertService,
  withDatabase,
} from "./database.ts"
import { RegistryError, type UrlFileError } from "./errors.ts"
import { configuredDirectory, parentDirectory, registryPath, urlPath } from "./paths.ts"
import type { RegistryEvent, ServiceEntry } from "./schema.ts"
import { removeUrlFile, removeUrlFileIfSameInode, writeUrlFile } from "./url-file.ts"

export interface EventsFilter {
  // Only this service's events; every service's when omitted.
  readonly name?: string
  readonly limit?: number
}

// Where local servers register their URL, so CLIs find them and `elib portless` lists them.
export class Registry extends Context.Service<
  Registry,
  {
    // Registers `name` at `url` until the scope closes, and mirrors the URL to `~/.portless/<name>.url` for clients.
    readonly register: (name: string, url: string) => Effect.Effect<void, RegistryError | UrlFileError, Scope.Scope>
    // The URL `name` is registered at; none when it is not, or its process is gone.
    readonly lookup: (name: string) => Effect.Effect<Option.Option<string>, RegistryError>
    // The port `name` last registered on, alive or not; none when it never registered on one.
    readonly lastPort: (name: string) => Effect.Effect<Option.Option<number>, RegistryError>
    // The live services, by name.
    readonly list: Effect.Effect<ReadonlyArray<ServiceEntry>, RegistryError>
    // Lifecycle and custom events, newest first.
    readonly events: (filter?: EventsFilter) => Effect.Effect<ReadonlyArray<RegistryEvent>, RegistryError>
    // Records a custom event for `name`, like a config reload.
    readonly record: (name: string, kind: string, detail?: string) => Effect.Effect<void, RegistryError>
  }
>()("effect-lib/portless/registry") {}

export interface RegistryOptions {
  // Defaults to ~/.portless, or $PORTLESS_DIR; tests point it at a temporary directory.
  readonly directory?: string
}

interface Registration {
  readonly entry: ServiceEntry
  readonly inode: Option.Option<bigint>
}

const withoutTrailingSlash = (url: string) => String.replace(/\/+$/u, "")(url)

const eventOf = (entry: ServiceEntry, kind: string, detail: string, at: number): Omit<RegistryEvent, "id"> => ({
  name: entry.name,
  instanceId: entry.instanceId,
  kind,
  detail: Option.some(detail),
  at,
})

// The URL's explicit port; none for a URL on its scheme's default port.
const portOf = (url: string): Option.Option<number> => {
  const port = URL.parse(url)?.port ?? ""
  return Option.map(Option.liftPredicate(port, String.isNonEmpty), Number)
}

const started = (db: Database, entry: ServiceEntry) =>
  db.transaction(() => {
    upsertService(db, entry)
    const port = portOf(entry.url)
    if (Option.isSome(port)) {
      upsertPort(db, entry.name, port.value)
    }
    insertEvent(db, eventOf(entry, EVENT_KIND_STARTED, entry.url, entry.startedAt))
  })()

const stopped = (db: Database, entry: ServiceEntry, at: number) =>
  db.transaction(() => {
    deleteService(db, entry.name, entry.instanceId)
    insertEvent(db, eventOf(entry, EVENT_KIND_STOPPED, entry.url, at))
  })()

// True when this call removed the row; another reader may have pruned it first.
const pruned = (db: Database, entry: ServiceEntry, at: number): boolean =>
  db.transaction(() => {
    if (!deleteService(db, entry.name, entry.instanceId)) {
      return false
    }
    insertEvent(db, eventOf(entry, EVENT_KIND_STALE, `pid=${entry.pid} url=${entry.url}`, at))
    return true
  })()

interface Liveness {
  readonly live: ReadonlyArray<ServiceEntry>
  // Rows this read removed, whose URL files go too.
  readonly pruned: ReadonlyArray<ServiceEntry>
}

export const make = (fs: FileSystem.FileSystem, options: RegistryOptions = {}): Registry["Service"] => {
  const path = registryPath(options.directory)
  const urlFile = (name: string) => urlPath(name, options.directory)
  const failed = (cause: { readonly message: string }) => new RegistryError({ path, cause: cause.message })

  // Directories it creates are the user's alone, and so is the database.
  const ensureDirectory = Effect.gen(function* () {
    const dir = parentDirectory(path)
    const existed = yield* fs.exists(dir)
    if (!existed) {
      yield* fs.makeDirectory(dir, { recursive: true, mode: PORTLESS_DIRECTORY_MODE })
      yield* fs.chmod(dir, PORTLESS_DIRECTORY_MODE)
    }
  }).pipe(Effect.mapError(failed))

  const write = <A>(run: (db: Database) => A): Effect.Effect<A, RegistryError> =>
    ensureDirectory.pipe(
      Effect.andThen(withDatabase(path, run)),
      Effect.tap(() => fs.chmod(path, REGISTRY_FILE_MODE).pipe(Effect.mapError(failed))),
    )

  // Reading never creates the registry: a missing one has no services and no events.
  const read = Effect.fn("Registry.read")(function* <A>(
    empty: A,
    run: (db: Database) => A,
  ): Effect.fn.Return<A, RegistryError> {
    const exists = yield* fs.exists(path).pipe(Effect.mapError(failed))
    if (!exists) {
      return empty
    }
    return yield* withDatabase(path, run)
  })

  // A crashed process leaves its row behind; the reader that notices removes it.
  const sortByLiveness = (db: Database, entries: ReadonlyArray<ServiceEntry>, now: number): Liveness => {
    const live = Array.filter(entries, (entry) => isPidAlive(entry.pid))
    const dead = Array.filter(entries, (entry) => !isPidAlive(entry.pid))
    return { live, pruned: Array.filter(dead, (entry) => pruned(db, entry, now)) }
  }

  // The live entries among what `select` reads; the dead ones lose their row and their URL file.
  const keepLive = Effect.fnUntraced(function* (select: (db: Database) => ReadonlyArray<ServiceEntry>) {
    const now = yield* Clock.currentTimeMillis
    const liveness = yield* read<Liveness>({ live: [], pruned: [] }, (db) => sortByLiveness(db, select(db), now))
    yield* Effect.forEach(
      liveness.pruned,
      (entry) => removeUrlFile(urlFile(entry.name)).pipe(Effect.provideService(FileSystem.FileSystem, fs)),
      { concurrency: 1, discard: true },
    )
    return liveness.live
  })

  const acquire = Effect.fn("Registry.acquire")(function* (
    name: string,
    url: string,
  ): Effect.fn.Return<Registration, RegistryError | UrlFileError> {
    const startedAt = yield* Clock.currentTimeMillis
    const entry: ServiceEntry = {
      name,
      instanceId: SecureRandom.uuidV4Unsafe(),
      url: withoutTrailingSlash(url),
      pid: process.pid,
      startedAt,
    }
    yield* write((db) => started(db, entry))
    const inode = yield* writeUrlFile(urlFile(name), entry.url).pipe(Effect.provideService(FileSystem.FileSystem, fs))
    return { entry, inode }
  })

  // Removes only this instance's row and file, so a replacement started meanwhile keeps both.
  const release = Effect.fn("Registry.release")(function* ({ entry, inode }: Registration): Effect.fn.Return<void> {
    const at = yield* Clock.currentTimeMillis
    yield* withDatabase(path, (db) => stopped(db, entry, at)).pipe(Effect.ignore)
    yield* removeUrlFileIfSameInode(urlFile(entry.name), inode).pipe(Effect.provideService(FileSystem.FileSystem, fs))
  })

  const register = (name: string, url: string) => Effect.acquireRelease(acquire(name, url), release).pipe(Effect.asVoid)

  const lookup = Effect.fn("Registry.lookup")(function* (
    name: string,
  ): Effect.fn.Return<Option.Option<string>, RegistryError> {
    const live = yield* keepLive((db) => selectService(db, name))
    return Option.map(Array.head(live), (entry) => entry.url)
  })

  const lastPort = (name: string) =>
    read(Option.none<number>(), (db) => selectPort(db, name)).pipe(Effect.withSpan("Registry.lastPort"))

  const list = keepLive(selectServices).pipe(Effect.withSpan("Registry.list"))

  const events = (filter: EventsFilter = {}) =>
    read([], (db) => selectEvents(db, Option.fromUndefinedOr(filter.name), filter.limit ?? DEFAULT_EVENTS_LIMIT))

  const record = Effect.fn("Registry.record")(function* (
    name: string,
    kind: string,
    detail?: string,
  ): Effect.fn.Return<void, RegistryError> {
    const at = yield* Clock.currentTimeMillis
    yield* write((db) => {
      const instanceId = Option.match(Array.head(selectService(db, name)), {
        onNone: () => "",
        onSome: (entry) => entry.instanceId,
      })
      insertEvent(db, { name, instanceId, kind, detail: Option.fromUndefinedOr(detail), at })
    })
  })

  return Registry.of({ register, lookup, lastPort, list, events, record })
}

const directoryFrom = (options: RegistryOptions): Effect.Effect<string> => {
  if (options.directory === undefined) {
    return configuredDirectory
  }
  return Effect.succeed(options.directory)
}

// Needs a FileSystem, for the URL files and the registry's private directory; reads $PORTLESS_DIR through Config.
export const layer = (options: RegistryOptions = {}): Layer.Layer<Registry, never, FileSystem.FileSystem> =>
  Layer.effect(
    Registry,
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem
      const directory = yield* directoryFrom(options)
      return make(fs, { directory })
    }),
  )
