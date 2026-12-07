import type { Database } from "bun:sqlite"
import { existsSync } from "node:fs"
import { Array as Arr, Clock, Context, Effect, Layer, Option, type Scope } from "effect"
import { SecureRandom } from "effect/crypto"
import { DEFAULT_EVENTS_LIMIT, EVENT_KIND_STALE, EVENT_KIND_STARTED, EVENT_KIND_STOPPED } from "./constants.ts"
import { deleteService, insertEvent, isPidAlive, selectEvents, selectService, selectServices, upsertService, withDatabase } from "./database.ts"
import type { RegistryError, UrlFileError } from "./errors.ts"
import { registryPath, urlPath } from "./paths.ts"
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
    // Registers `name` at `url` until the scope closes, and mirrors the URL to `$XDG_RUNTIME_DIR/<name>.url` for QML.
    readonly register: (name: string, url: string) => Effect.Effect<void, RegistryError | UrlFileError, Scope.Scope>
    // The URL `name` is registered at; none when it is not, or its process is gone.
    readonly lookup: (name: string) => Effect.Effect<Option.Option<string>, RegistryError>
    // The live services, by name.
    readonly list: Effect.Effect<ReadonlyArray<ServiceEntry>, RegistryError>
    // Lifecycle and custom events, newest first.
    readonly events: (filter?: EventsFilter) => Effect.Effect<ReadonlyArray<RegistryEvent>, RegistryError>
    // Records a custom event for `name`, like a config reload.
    readonly record: (name: string, kind: string, detail?: string) => Effect.Effect<void, RegistryError>
  }
>()("effect-lib/portless/registry") {}

export interface RegistryOptions {
  // Default to $XDG_STATE_HOME and $XDG_RUNTIME_DIR; tests point them at a temporary directory.
  readonly stateHome?: string
  readonly runtimeDir?: string
}

interface Registration {
  readonly entry: ServiceEntry
  readonly inode: number
}

const withoutTrailingSlash = (url: string) => url.replace(/\/+$/u, "")

const eventOf = (entry: ServiceEntry, kind: string, detail: string, at: number): Omit<RegistryEvent, "id"> => ({
  name: entry.name,
  instanceId: entry.instanceId,
  kind,
  detail: Option.some(detail),
  at,
})

const started = (db: Database, entry: ServiceEntry) =>
  db.transaction(() => {
    upsertService(db, entry)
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

export const make = (options: RegistryOptions = {}): Registry["Service"] => {
  const path = registryPath(options.stateHome)
  const urlFile = (name: string) => urlPath(name, options.runtimeDir)

  // Reading never creates the registry: a missing one has no services and no events.
  const read = Effect.fn("Registry.read")(function* <A>(empty: A, run: (db: Database) => A): Effect.fn.Return<A, RegistryError> {
    if (!existsSync(path)) {
      return empty
    }
    return yield* withDatabase(path, run)
  })

  // A crashed process leaves its row and file behind; the next reader removes both.
  const keepLive = (db: Database, entries: ReadonlyArray<ServiceEntry>, now: number): ReadonlyArray<ServiceEntry> =>
    Arr.filter(entries, (entry) => {
      if (isPidAlive(entry.pid)) {
        return true
      }
      if (pruned(db, entry, now)) {
        removeUrlFile(urlFile(entry.name))
      }
      return false
    })

  const acquire = Effect.fn("Registry.acquire")(function* (name: string, url: string): Effect.fn.Return<Registration, RegistryError | UrlFileError> {
    const startedAt = yield* Clock.currentTimeMillis
    const entry: ServiceEntry = { name, instanceId: SecureRandom.uuidV4Unsafe(), url: withoutTrailingSlash(url), pid: process.pid, startedAt }
    yield* withDatabase(path, (db) => started(db, entry))
    const inode = yield* writeUrlFile(urlFile(name), entry.url)
    return { entry, inode }
  })

  // Removes only this instance's row and file, so a replacement started meanwhile keeps both.
  const release = Effect.fn("Registry.release")(function* ({ entry, inode }: Registration): Effect.fn.Return<void> {
    const at = yield* Clock.currentTimeMillis
    yield* withDatabase(path, (db) => stopped(db, entry, at)).pipe(Effect.ignore)
    yield* Effect.sync(() => removeUrlFileIfSameInode(urlFile(entry.name), inode))
  })

  const register = (name: string, url: string) => Effect.acquireRelease(acquire(name, url), release).pipe(Effect.asVoid)

  const lookup = Effect.fn("Registry.lookup")(function* (name: string): Effect.fn.Return<Option.Option<string>, RegistryError> {
    const now = yield* Clock.currentTimeMillis
    const live = yield* read([], (db) => keepLive(db, selectService(db, name), now))
    return Option.map(Arr.head(live), (entry) => entry.url)
  })

  const list = Effect.gen(function* () {
    const now = yield* Clock.currentTimeMillis
    return yield* read([], (db) => keepLive(db, selectServices(db), now))
  }).pipe(Effect.withSpan("Registry.list"))

  const events = (filter: EventsFilter = {}) =>
    read([], (db) => selectEvents(db, Option.fromUndefinedOr(filter.name), filter.limit ?? DEFAULT_EVENTS_LIMIT))

  const record = Effect.fn("Registry.record")(function* (name: string, kind: string, detail?: string): Effect.fn.Return<void, RegistryError> {
    const at = yield* Clock.currentTimeMillis
    yield* withDatabase(path, (db) => {
      const instanceId = Option.match(Arr.head(selectService(db, name)), { onNone: () => "", onSome: (entry) => entry.instanceId })
      insertEvent(db, { name, instanceId, kind, detail: Option.fromUndefinedOr(detail), at })
    })
  })

  return Registry.of({ register, lookup, list, events, record })
}

export const layer = (options: RegistryOptions = {}): Layer.Layer<Registry> => Layer.sync(Registry, () => make(options))
