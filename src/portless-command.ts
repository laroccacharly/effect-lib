import { Clock, Console, DateTime, Effect, Option } from "effect"
import { Argument, Command, Flag } from "effect/cli"
import { DEFAULT_EVENTS_LIMIT } from "./portless/constants.ts"
import type { PortlessError } from "./portless/errors.ts"
import { events, list, type RegistryEvent, type ServiceEntry } from "./portless/registry.ts"

const SECONDS_PER_MINUTE = 60
const SECONDS_PER_HOUR = 3600
const SECONDS_PER_DAY = 86_400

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

const columnWidths = (headers: ReadonlyArray<string>, rows: ReadonlyArray<ReadonlyArray<string>>): ReadonlyArray<number> =>
  headers.map((header, index) => {
    let width = header.length
    for (const row of rows) {
      const cell = row[index] ?? ""
      if (cell.length > width) {
        width = cell.length
      }
    }
    return width
  })

const formatRow = (cells: ReadonlyArray<string>, widths: ReadonlyArray<number>): string =>
  cells
    .map((cell, index) => {
      if (index === cells.length - 1) {
        return cell
      }
      return cell.padEnd(widths[index] ?? cell.length)
    })
    .join("  ")

const formatTable = (headers: ReadonlyArray<string>, rows: ReadonlyArray<ReadonlyArray<string>>): string => {
  const widths = columnWidths(headers, rows)
  return [formatRow(headers, widths), ...rows.map((row) => formatRow(row, widths))].join("\n")
}

const formatServices = (entries: ReadonlyArray<ServiceEntry>, now: number): string => {
  if (entries.length === 0) {
    return "No live portless services"
  }
  const rows = entries.map((entry) => [
    entry.name,
    entry.url,
    String(entry.pid),
    formatUptime(now - entry.startedAt),
  ])
  return formatTable(["NAME", "URL", "PID", "UPTIME"], rows)
}

const formatEventJson = (event: RegistryEvent) => ({
  id: event.id,
  name: event.name,
  instanceId: event.instanceId,
  kind: event.kind,
  detail: Option.getOrNull(event.detail),
  at: event.at,
})

const formatEvents = (entries: ReadonlyArray<RegistryEvent>): string => {
  if (entries.length === 0) {
    return "No portless events"
  }
  const rows = entries.map((entry) => [
    DateTime.formatIso(DateTime.makeUnsafe(entry.at)),
    entry.name,
    entry.kind,
    Option.getOrElse(entry.detail, () => ""),
  ])
  return formatTable(["TIME", "SERVICE", "EVENT", "DETAIL"], rows)
}

const runLs: (json: boolean) => Effect.Effect<void, PortlessError> = Effect.fn("portless.ls")(function* (json: boolean) {
  const entries = yield* list()
  if (json) {
    yield* Console.log(JSON.stringify(entries, null, 2))
    return
  }
  const now = yield* Clock.currentTimeMillis
  yield* Console.log(formatServices(entries, now))
})

const fetchEvents = (name: Option.Option<string>, limit: number): Effect.Effect<ReadonlyArray<RegistryEvent>, PortlessError> => {
  if (Option.isSome(name)) {
    return events(name.value, { limit })
  }
  return events({ limit })
}

const runEvents: (name: Option.Option<string>, limit: number, json: boolean) => Effect.Effect<void, PortlessError> = Effect.fn(
  "portless.events"
)(function* (name: Option.Option<string>, limit: number, json: boolean) {
  const entries = yield* fetchEvents(name, limit)
  if (json) {
    yield* Console.log(JSON.stringify(entries.map(formatEventJson), null, 2))
    return
  }
  yield* Console.log(formatEvents(entries))
})

const jsonFlag = Flag.Boolean("json").pipe(Flag.withDefault(false), Flag.withDescription("Print machine-readable JSON"))

// `elib portless ls | events [name]`.
export const portlessCommand = Command.make("portless").pipe(
  Command.withDescription("Inspect live local servers and lifecycle events in the portless registry"),
  Command.withSubcommands([
    Command.make("ls", { json: jsonFlag }, ({ json }) => runLs(json)).pipe(
      Command.withDescription("List live registered services with URL, PID, and uptime")
    ),
    Command.make(
      "events",
      {
        name: Argument.String("name").pipe(Argument.optional, Argument.withDescription("Optional service name to filter by")),
        limit: Flag.Int("limit").pipe(
          Flag.withDefault(DEFAULT_EVENTS_LIMIT),
          Flag.withDescription("Maximum number of events to return")
        ),
        json: jsonFlag,
      },
      ({ name, limit, json }) => runEvents(name, limit, json)
    ).pipe(Command.withDescription("Show recent lifecycle and tracking events")),
  ])
)
