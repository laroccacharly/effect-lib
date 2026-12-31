import { Array, Clock, Console, DateTime, Effect, Option, Schema, String } from "effect"
import { Argument, Command, Flag } from "effect/cli"
import { DEFAULT_EVENTS_LIMIT } from "./portless/constants.ts"
import type { RegistryError } from "./portless/errors.ts"
import { Registry } from "./portless/registry.ts"
import { RegistryEvent, ServiceEntry } from "./portless/schema.ts"

const SECONDS_PER_MINUTE = 60
const SECONDS_PER_HOUR = 3600
const SECONDS_PER_DAY = 86_400

const encodeServicesJson = Schema.encodeSync(Schema.fromJsonString(Schema.Array(ServiceEntry), { space: 2 }))
const encodeEventsJson = Schema.encodeSync(Schema.fromJsonString(Schema.Array(RegistryEvent), { space: 2 }))

const formatUptime = (elapsedMs: number): string => {
  const totalSeconds = Math.floor(Math.max(0, elapsedMs) / 1000)
  if (totalSeconds < 1) {
    return "<1s"
  }
  if (totalSeconds < SECONDS_PER_MINUTE) {
    return `${totalSeconds}s`
  }
  const minutes = Math.floor(totalSeconds / SECONDS_PER_MINUTE)
  if (totalSeconds < SECONDS_PER_HOUR) {
    return `${minutes}m ${totalSeconds % SECONDS_PER_MINUTE}s`
  }
  const hours = Math.floor(totalSeconds / SECONDS_PER_HOUR)
  if (totalSeconds < SECONDS_PER_DAY) {
    return `${hours}h ${Math.floor((totalSeconds % SECONDS_PER_HOUR) / SECONDS_PER_MINUTE)}m`
  }
  const days = Math.floor(totalSeconds / SECONDS_PER_DAY)
  return `${days}d ${Math.floor((totalSeconds % SECONDS_PER_DAY) / SECONDS_PER_HOUR)}h`
}

const columnWidths = (
  headers: ReadonlyArray<string>,
  rows: ReadonlyArray<ReadonlyArray<string>>,
): ReadonlyArray<number> =>
  Array.map(headers, (header, index) => Math.max(header.length, ...Array.map(rows, (row) => (row[index] ?? "").length)))

// The last column is not padded, so lines carry no trailing spaces.
const formatCell = (
  cell: string,
  index: number,
  cells: ReadonlyArray<string>,
  widths: ReadonlyArray<number>,
): string => {
  if (index === cells.length - 1) {
    return cell
  }
  return String.padEnd(widths[index] ?? cell.length)(cell)
}

const formatRow = (cells: ReadonlyArray<string>, widths: ReadonlyArray<number>): string =>
  Array.join(
    Array.map(cells, (cell, index) => formatCell(cell, index, cells, widths)),
    "  ",
  )

const formatTable = (headers: ReadonlyArray<string>, rows: ReadonlyArray<ReadonlyArray<string>>): string => {
  const widths = columnWidths(headers, rows)
  return Array.join([formatRow(headers, widths), ...Array.map(rows, (row) => formatRow(row, widths))], "\n")
}

const formatServices = (entries: ReadonlyArray<ServiceEntry>, now: number): string => {
  if (entries.length === 0) {
    return "No live portless services"
  }
  const rows = Array.map(entries, (entry) => [
    entry.name,
    entry.url,
    globalThis.String(entry.pid),
    formatUptime(now - entry.startedAt),
  ])
  return formatTable(["NAME", "URL", "PID", "UPTIME"], rows)
}

const formatEvents = (entries: ReadonlyArray<RegistryEvent>): string => {
  if (entries.length === 0) {
    return "No portless events"
  }
  const rows = Array.map(entries, (entry) => [
    DateTime.formatIso(DateTime.makeUnsafe(entry.at)),
    entry.name,
    entry.kind,
    Option.getOrElse(entry.detail, () => ""),
  ])
  return formatTable(["TIME", "SERVICE", "EVENT", "DETAIL"], rows)
}

const runLs = Effect.fn("portless.ls")(function* (json: boolean): Effect.fn.Return<void, RegistryError, Registry> {
  const registry = yield* Registry
  const entries = yield* registry.list
  if (json) {
    return yield* Console.log(encodeServicesJson(entries))
  }
  const now = yield* Clock.currentTimeMillis
  yield* Console.log(formatServices(entries, now))
})

const runEvents = Effect.fn("portless.events")(function* (
  name: Option.Option<string>,
  limit: number,
  json: boolean,
): Effect.fn.Return<void, RegistryError, Registry> {
  const registry = yield* Registry
  const filter = Option.match(name, {
    onNone: () => ({ limit }),
    onSome: (name) => ({ name, limit }),
  })
  const entries = yield* registry.events(filter)
  if (json) {
    return yield* Console.log(encodeEventsJson(entries))
  }
  yield* Console.log(formatEvents(entries))
})

const jsonFlag = Flag.Boolean("json").pipe(Flag.withDefault(false), Flag.withDescription("Print machine-readable JSON"))

// `elib portless ls | events [name]`.
export const portlessCommand = Command.make("portless").pipe(
  Command.withDescription("Inspect live local servers and lifecycle events in the portless registry"),
  Command.withSubcommands([
    Command.make("ls", { json: jsonFlag }, ({ json }) => runLs(json)).pipe(
      Command.withDescription("List live registered services with URL, PID, and uptime"),
    ),
    Command.make(
      "events",
      {
        name: Argument.String("name").pipe(
          Argument.optional,
          Argument.withDescription("Optional service name to filter by"),
        ),
        limit: Flag.Int("limit").pipe(
          Flag.withDefault(DEFAULT_EVENTS_LIMIT),
          Flag.withDescription("Maximum number of events to return"),
        ),
        json: jsonFlag,
      },
      ({ name, limit, json }) => runEvents(name, limit, json),
    ).pipe(Command.withDescription("Show recent lifecycle and custom events")),
  ]),
)
