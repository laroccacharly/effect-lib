import { Database } from "bun:sqlite"
import { Array, Effect, Option, Predicate, Schema } from "effect"
import { REGISTRY_BUSY_TIMEOUT_MS } from "./constants.ts"
import { RegistryError } from "./errors.ts"
import { RegistryEvent, ServiceEntry } from "./schema.ts"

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
CREATE TABLE IF NOT EXISTS ports (
  name TEXT PRIMARY KEY,
  port INTEGER NOT NULL
);
`

const SERVICE_COLUMNS = "name, instance_id AS instanceId, url, pid, started_at AS startedAt"
const EVENT_COLUMNS = "id, name, instance_id AS instanceId, kind, detail, at"

const decodeServices = Schema.decodeUnknownSync(Schema.Array(ServiceEntry))
const decodeEvents = Schema.decodeUnknownSync(Schema.Array(RegistryEvent))
const decodePorts = Schema.decodeUnknownSync(Schema.Array(Schema.Struct({ port: Schema.Int })))

// The registry's directory exists by now: the registry creates it, private, before opening it.
const open = (path: string): Database => {
  const db = new Database(path, { create: true })
  try {
    db.run("PRAGMA journal_mode = WAL")
    db.run(`PRAGMA busy_timeout = ${REGISTRY_BUSY_TIMEOUT_MS}`)
    db.run(SCHEMA_SQL)
    return db
  } catch (cause) {
    db.close()
    throw cause
  }
}

const runWith = <A>(path: string, run: (db: Database) => A): A => {
  const db = open(path)
  try {
    return run(db)
  } finally {
    db.close()
  }
}

// Opens the registry for one operation; services register and look up rarely, so no connection is kept.
export const withDatabase = <A>(path: string, run: (db: Database) => A): Effect.Effect<A, RegistryError> =>
  Effect.try({
    try: () => runWith(path, run),
    catch: (cause) => new RegistryError({ path, cause: String(cause) }),
  })

export const insertEvent = (db: Database, event: Omit<RegistryEvent, "id">): void => {
  db.run("INSERT INTO events (name, instance_id, kind, detail, at) VALUES (?, ?, ?, ?, ?)", [
    event.name,
    event.instanceId,
    event.kind,
    Option.getOrNull(event.detail),
    event.at,
  ])
}

export const upsertService = (db: Database, entry: ServiceEntry): void => {
  db.run("INSERT OR REPLACE INTO services (name, instance_id, url, pid, started_at) VALUES (?, ?, ?, ?, ?)", [
    entry.name,
    entry.instanceId,
    entry.url,
    entry.pid,
    entry.startedAt,
  ])
}

// The port `name` last listened on, kept after it stops so its next start binds it again.
export const upsertPort = (db: Database, name: string, port: number): void => {
  db.run("INSERT OR REPLACE INTO ports (name, port) VALUES (?, ?)", [name, port])
}

export const selectPort = (db: Database, name: string): Option.Option<number> =>
  Option.map(Array.head(decodePorts(db.query("SELECT port FROM ports WHERE name = ?").all(name))), (row) => row.port)

// Deletes the row only while it is still this instance's, so a replacement's row survives; true when it did.
export const deleteService = (db: Database, name: string, instanceId: string): boolean =>
  db.run("DELETE FROM services WHERE name = ? AND instance_id = ?", [name, instanceId]).changes > 0

// Zero or one entry: name is the primary key.
export const selectService = (db: Database, name: string): ReadonlyArray<ServiceEntry> =>
  decodeServices(db.query(`SELECT ${SERVICE_COLUMNS} FROM services WHERE name = ?`).all(name))

export const selectServices = (db: Database): ReadonlyArray<ServiceEntry> =>
  decodeServices(db.query(`SELECT ${SERVICE_COLUMNS} FROM services ORDER BY name ASC`).all())

export const selectEvents = (
  db: Database,
  name: Option.Option<string>,
  limit: number,
): ReadonlyArray<RegistryEvent> => {
  if (Option.isNone(name)) {
    return decodeEvents(db.query(`SELECT ${EVENT_COLUMNS} FROM events ORDER BY id DESC LIMIT ?`).all(limit))
  }
  return decodeEvents(
    db.query(`SELECT ${EVENT_COLUMNS} FROM events WHERE name = ? ORDER BY id DESC LIMIT ?`).all(name.value, limit),
  )
}

const isNoSuchProcess = <C>(cause: C): boolean => Predicate.isObject(cause) && "code" in cause && cause.code === "ESRCH"

export const isPidAlive = (pid: number): boolean => {
  try {
    process.kill(pid, 0)
    return true
  } catch (cause) {
    return !isNoSuchProcess(cause)
  }
}
