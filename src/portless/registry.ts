import { Database } from "bun:sqlite"
import { chmodSync, existsSync, mkdirSync } from "node:fs"
import { dirname } from "node:path"
import { Clock, Effect, Option, Predicate, type Scope } from "effect"
import {
  DEFAULT_EVENTS_LIMIT,
  EVENT_KIND_STALE,
  EVENT_KIND_STARTED,
  EVENT_KIND_STOPPED,
  REGISTRY_BUSY_TIMEOUT_MS,
  REGISTRY_DIRECTORY_MODE,
  REGISTRY_FILE_MODE,
} from "./constants.ts"
import { type PortlessError, portlessFailure } from "./errors.ts"
import { registryPath, urlPath } from "./paths.ts"
import { removeUrlFile, removeUrlFileIfSameInode, writeUrlFile } from "./url-file.ts"

export interface RegistryOptions {
  readonly stateDir?: string
  readonly runtimeDir?: string
}

export interface EventsOptions extends RegistryOptions {
  readonly limit?: number
}

export interface RecordEventOptions extends RegistryOptions {
  readonly instanceId?: string
}

export interface ServiceEntry {
  readonly name: string
  readonly instanceId: string
  readonly url: string
  readonly pid: number
  readonly startedAt: number
}

export interface RegistryEvent {
  readonly id: number
  readonly name: string
  readonly instanceId: string
  readonly kind: string
  readonly detail: Option.Option<string>
  readonly at: number
}

interface ServiceRow {
  readonly name: string
  readonly instance_id: string
  readonly url: string
  readonly pid: number
  readonly started_at: number
}

interface EventRow {
  readonly id: number
  readonly name: string
  readonly instance_id: string
  readonly kind: string
  readonly detail: string | null
  readonly at: number
}

interface RegistrationHandle {
  readonly dbPath: string
  readonly filePath: string
  readonly name: string
  readonly instanceId: string
  readonly url: string
  readonly inode: number
}

const SCHEMA_SQL = `
CREATE TABLE IF NOT EXISTS services (
  name TEXT PRIMARY KEY,
  instance_id TEXT NOT NULL,
  url TEXT NOT NULL,
  pid INTEGER NOT NULL,
  started_at INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS events (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  name TEXT NOT NULL,
  instance_id TEXT NOT NULL,
  kind TEXT NOT NULL,
  detail TEXT,
  at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS events_name_id_idx ON events (name, id DESC);
`

const ensurePrivateDirectory = (dir: string): void => {
  const existed = existsSync(dir)
  mkdirSync(dir, { recursive: true, mode: REGISTRY_DIRECTORY_MODE })
  if (!existed) {
    chmodSync(dir, REGISTRY_DIRECTORY_MODE)
  }
}

const openDatabase = (dbPath: string): Database => {
  ensurePrivateDirectory(dirname(dbPath))
  const db = new Database(dbPath, { create: true })
  try {
    chmodSync(dbPath, REGISTRY_FILE_MODE)
    db.run("PRAGMA journal_mode = WAL")
    db.run(`PRAGMA busy_timeout = ${REGISTRY_BUSY_TIMEOUT_MS}`)
    db.run(SCHEMA_SQL)
    return db
  } catch (cause) {
    db.close()
    throw cause
  }
}

const withDatabase = <A>(dbPath: string, action: string, run: (db: Database) => A): Effect.Effect<A, PortlessError> =>
  Effect.try({
    try: () => {
      const db = openDatabase(dbPath)
      try {
        return run(db)
      } finally {
        db.close()
      }
    },
    catch: portlessFailure(dbPath, action),
  })

const isNoSuchProcess = <C>(cause: C): boolean =>
  Predicate.isObject(cause) && "code" in cause && cause.code === "ESRCH"

const isPidAlive = (pid: number): boolean => {
  if (!Number.isInteger(pid) || pid <= 0) {
    return false
  }
  try {
    process.kill(pid, 0)
    return true
  } catch (cause) {
    return !isNoSuchProcess(cause)
  }
}

const toServiceEntry = (row: ServiceRow): ServiceEntry => ({
  name: row.name,
  instanceId: row.instance_id,
  url: row.url,
  pid: row.pid,
  startedAt: row.started_at,
})

const toRegistryEvent = (row: EventRow): RegistryEvent => ({
  id: row.id,
  name: row.name,
  instanceId: row.instance_id,
  kind: row.kind,
  detail: Option.fromNullOr(row.detail),
  at: row.at,
})

const insertEvent = (
  db: Database,
  name: string,
  instanceId: string,
  kind: string,
  detail: string | null,
  at: number
): void => {
  db.run(
    "INSERT INTO events (name, instance_id, kind, detail, at) VALUES (?, ?, ?, ?, ?)",
    [name, instanceId, kind, detail, at]
  )
}

const deleteInstance = (db: Database, name: string, instanceId: string): number =>
  db.run("DELETE FROM services WHERE name = ? AND instance_id = ?", [name, instanceId]).changes

const pruneIfDead = (db: Database, row: ServiceRow, now: number, runtimeDir?: string): boolean => {
  if (isPidAlive(row.pid)) {
    return false
  }
  const pruned = db.transaction(() => {
    const removed = deleteInstance(db, row.name, row.instance_id)
    if (removed > 0) {
      insertEvent(db, row.name, row.instance_id, EVENT_KIND_STALE, `pid=${row.pid} url=${row.url}`, now)
    }
    return removed > 0
  })()
  if (pruned) {
    removeUrlFile(urlPath(row.name, runtimeDir))
  }
  return true
}

const registerRow = (db: Database, name: string, instanceId: string, url: string, pid: number, startedAt: number): void => {
  db.transaction(() => {
    db.run(
      "INSERT OR REPLACE INTO services (name, instance_id, url, pid, started_at) VALUES (?, ?, ?, ?, ?)",
      [name, instanceId, url, pid, startedAt]
    )
    insertEvent(db, name, instanceId, EVENT_KIND_STARTED, url, startedAt)
  })()
}

const rollbackRegistration = (dbPath: string, name: string, instanceId: string): void => {
  try {
    const db = openDatabase(dbPath)
    try {
      deleteInstance(db, name, instanceId)
    } finally {
      db.close()
    }
  } catch {
    // Best-effort rollback if the projection file failed to write.
  }
}

const closeRegistryEntry = (handle: RegistrationHandle, stoppedAt: number): void => {
  if (!existsSync(handle.dbPath)) {
    return
  }
  const db = openDatabase(handle.dbPath)
  try {
    db.transaction(() => {
      deleteInstance(db, handle.name, handle.instanceId)
      insertEvent(db, handle.name, handle.instanceId, EVENT_KIND_STOPPED, handle.url, stoppedAt)
    })()
  } finally {
    db.close()
  }
}

const releaseRegistration = (handle: RegistrationHandle, stoppedAt: number): void => {
  try {
    closeRegistryEntry(handle, stoppedAt)
  } catch {
    // Never throw from a scope finalizer.
  }
  try {
    removeUrlFileIfSameInode(handle.filePath, handle.inode)
  } catch {
    // Never throw from a scope finalizer.
  }
}

// Registers `name` at `url` in SQLite and mirrors `$XDG_RUNTIME_DIR/<name>.url` for the current scope.
export const register: (
  name: string,
  url: string,
  options?: RegistryOptions
) => Effect.Effect<void, PortlessError, Scope.Scope> = Effect.fnUntraced(function* (
  name: string,
  url: string,
  options?: RegistryOptions
) {
  const dbPath = registryPath(options?.stateDir)
  const filePath = urlPath(name, options?.runtimeDir)
  yield* Effect.acquireRelease(
    Effect.gen(function* () {
      const startedAt = yield* Clock.currentTimeMillis
      const instanceId = crypto.randomUUID()
      yield* withDatabase(dbPath, "register", (db) => {
        registerRow(db, name, instanceId, url, process.pid, startedAt)
      })
      const inode = yield* Effect.try({
        try: () => writeUrlFile(filePath, url),
        catch: (cause) => {
          rollbackRegistration(dbPath, name, instanceId)
          return portlessFailure(filePath, "write")(cause)
        },
      })
      return { dbPath, filePath, name, instanceId, url, inode }
    }),
    (handle) =>
      Clock.currentTimeMillis.pipe(
        Effect.tap((stoppedAt) => Effect.sync(() => releaseRegistration(handle, stoppedAt))),
        Effect.asVoid
      )
  )
})

// Looks up `name` in the SQLite registry, pruning dead PIDs before returning None.
export const readUrl: (
  name: string,
  options?: RegistryOptions
) => Effect.Effect<Option.Option<string>, PortlessError> = Effect.fnUntraced(function* (
  name: string,
  options?: RegistryOptions
) {
  const dbPath = registryPath(options?.stateDir)
  if (!existsSync(dbPath)) {
    return Option.none()
  }
  const now = yield* Clock.currentTimeMillis
  return yield* withDatabase(dbPath, "read", (db) => {
    const row = db
      .query<ServiceRow, [string]>("SELECT name, instance_id, url, pid, started_at FROM services WHERE name = ?")
      .get(name)
    if (row === null) {
      return Option.none()
    }
    if (pruneIfDead(db, row, now, options?.runtimeDir)) {
      return Option.none()
    }
    return Option.some(row.url)
  })
})

// Returns all live registered services, pruning dead PIDs first.
export const list: (
  options?: RegistryOptions
) => Effect.Effect<ReadonlyArray<ServiceEntry>, PortlessError> = Effect.fnUntraced(function* (
  options?: RegistryOptions
) {
  const dbPath = registryPath(options?.stateDir)
  if (!existsSync(dbPath)) {
    return []
  }
  const now = yield* Clock.currentTimeMillis
  return yield* withDatabase(dbPath, "list", (db) => {
    const rows = db
      .query<ServiceRow, []>("SELECT name, instance_id, url, pid, started_at FROM services ORDER BY name ASC")
      .all()
    const live: Array<ServiceEntry> = []
    for (const row of rows) {
      if (!pruneIfDead(db, row, now, options?.runtimeDir)) {
        live.push(toServiceEntry(row))
      }
    }
    return live
  })
})

const queryEvents = (db: Database, name: Option.Option<string>, limit: number): ReadonlyArray<RegistryEvent> => {
  if (Option.isSome(name)) {
    return db
      .query<EventRow, [string, number]>(
        "SELECT id, name, instance_id, kind, detail, at FROM events WHERE name = ? ORDER BY id DESC LIMIT ?"
      )
      .all(name.value, limit)
      .map(toRegistryEvent)
  }
  return db
    .query<EventRow, [number]>("SELECT id, name, instance_id, kind, detail, at FROM events ORDER BY id DESC LIMIT ?")
    .all(limit)
    .map(toRegistryEvent)
}

const parseEventsArgs = (
  nameOrOptions?: string | EventsOptions,
  maybeOptions?: EventsOptions
): { readonly name: Option.Option<string>; readonly options?: EventsOptions } => {
  if (Predicate.isString(nameOrOptions)) {
    return { name: Option.some(nameOrOptions), options: maybeOptions }
  }
  return { name: Option.none(), options: nameOrOptions }
}

// Queries recent lifecycle and tracking events, newest first, optionally filtered by service name.
export function events(options?: EventsOptions): Effect.Effect<ReadonlyArray<RegistryEvent>, PortlessError>
export function events(name: string, options?: EventsOptions): Effect.Effect<ReadonlyArray<RegistryEvent>, PortlessError>
export function events(
  nameOrOptions?: string | EventsOptions,
  maybeOptions?: EventsOptions
): Effect.Effect<ReadonlyArray<RegistryEvent>, PortlessError> {
  const { name, options } = parseEventsArgs(nameOrOptions, maybeOptions)
  return Effect.gen(function* () {
    const dbPath = registryPath(options?.stateDir)
    if (!existsSync(dbPath)) {
      return []
    }
    const limit = options?.limit ?? DEFAULT_EVENTS_LIMIT
    return yield* withDatabase(dbPath, "query events from", (db) => queryEvents(db, name, limit))
  })
}

const resolveInstanceId = (db: Database, name: string, explicit?: string): string => {
  if (explicit !== undefined) {
    return explicit
  }
  const row = db.query<{ readonly instance_id: string }, [string]>("SELECT instance_id FROM services WHERE name = ?").get(name)
  return row?.instance_id ?? ""
}

// Records a custom lifecycle, connection, or request event in the SQLite registry.
export const recordEvent: (
  name: string,
  kind: string,
  detail?: string,
  options?: RecordEventOptions
) => Effect.Effect<void, PortlessError> = Effect.fnUntraced(function* (
  name: string,
  kind: string,
  detail?: string,
  options?: RecordEventOptions
) {
  const dbPath = registryPath(options?.stateDir)
  const at = yield* Clock.currentTimeMillis
  yield* withDatabase(dbPath, "record event in", (db) => {
    const instanceId = resolveInstanceId(db, name, options?.instanceId)
    insertEvent(db, name, instanceId, kind, detail ?? null, at)
  })
})
