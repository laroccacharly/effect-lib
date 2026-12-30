import {
  Array,
  Console,
  DateTime,
  Effect,
  FileSystem,
  Option,
  type PlatformError,
  Predicate,
  Record,
  Schema,
  String,
} from "effect"
import { Command, Flag } from "effect/cli"
import { path, type FileLogOptions } from "./file.ts"

const Entry = Schema.Struct({
  level: Schema.String,
  timestamp: Schema.String,
  message: Schema.Json,
  cause: Schema.optional(Schema.String),
  annotations: Schema.optional(Schema.Record(Schema.String, Schema.Json)),
  spans: Schema.optional(Schema.Record(Schema.String, Schema.Finite)),
})
type Entry = typeof Entry.Type

const decodeEntry = Schema.decodeUnknownOption(Schema.fromJsonString(Entry))

const LEVELS = ["trace", "debug", "info", "warn", "error", "fatal"] as const
type Level = (typeof LEVELS)[number]

interface Filter {
  readonly level: Option.Option<Level>
  readonly grep: Option.Option<string>
}

const isLevel = Schema.is(Schema.Literals(LEVELS))

// Effect writes levels in capitals, like INFO; an unknown level ranks below every known one.
const levelRank = (level: string) => {
  const lower = String.toLowerCase(level)
  if (!isLevel(lower)) {
    return -1
  }
  return LEVELS.indexOf(lower)
}

// Lines that are not entries, like a line cut by a crash, only pass when no level is asked for.
const isAtLevel = (filter: Filter, entry: Option.Option<Entry>) =>
  Option.match(filter.level, {
    onNone: () => true,
    onSome: (level) => Option.exists(entry, (found) => levelRank(found.level) >= LEVELS.indexOf(level)),
  })

const containsText = (filter: Filter, line: string) =>
  Option.match(filter.grep, {
    onNone: () => true,
    onSome: (text) => String.includes(String.toLowerCase(text))(String.toLowerCase(line)),
  })

const matches = (filter: Filter, line: string, entry: Option.Option<Entry>) =>
  isAtLevel(filter, entry) && containsText(filter, line)

const pad = (value: number, length = 2) => String.padStart(length, "0")(globalThis.String(value))

const localZone = DateTime.zoneMakeLocal()

// Local time, like 2026-11-04 14:24:06.764; a timestamp that is not one is shown as written.
const localTime = (timestamp: string) =>
  Option.match(DateTime.makeZoned(timestamp, { timeZone: localZone }), {
    onNone: () => timestamp,
    onSome: (zoned) => {
      const at = DateTime.toParts(zoned)
      return `${at.year}-${pad(at.month)}-${pad(at.day)} ${pad(at.hour)}:${pad(at.minute)}:${pad(at.second)}.${pad(at.millisecond, 3)}`
    },
  })

const encodeJson = Schema.encodeSync(Schema.fromJsonString(Schema.Json))

const text = (value: Schema.Json) => {
  if (Predicate.isString(value)) {
    return value
  }
  return encodeJson(value)
}

// `Effect.log("a", 1)` stores ["a", 1], printed as `a 1`.
const isJsonArray = Schema.is(Schema.Array(Schema.Json))

const messageText = (message: Schema.Json) => {
  if (isJsonArray(message)) {
    return Array.join(Array.map(message, text), " ")
  }
  return text(message)
}

// `<time> <LEVEL> <message> key=value span=12ms`, then the cause, indented.
const pretty = (entry: Entry) => {
  const fields = [
    ...Array.map(Record.toEntries(entry.annotations ?? {}), ([key, value]) => `${key}=${text(value)}`),
    ...Array.map(Record.toEntries(entry.spans ?? {}), ([label, millis]) => `${label}=${millis}ms`),
  ]
  const head = Array.join(
    [localTime(entry.timestamp), String.padEnd(5)(entry.level), messageText(entry.message), ...fields],
    " ",
  )
  if (entry.cause === undefined) {
    return head
  }
  return `${head}\n${String.replace(/^/gmu, "  ")(entry.cause)}`
}

// The matching lines among `lines`, as JSON or pretty-printed.
const render = (lines: ReadonlyArray<string>, filter: Filter, json: boolean) =>
  Array.flatMap(lines, (line) => {
    const entry = decodeEntry(line)
    if (line === "" || !matches(filter, line, entry)) {
      return []
    }
    if (json) {
      return [line]
    }
    return [Option.match(entry, { onNone: () => line, onSome: pretty })]
  })

const printAll = (lines: ReadonlyArray<string>) => {
  if (lines.length === 0) {
    return Effect.void
  }
  return Console.log(Array.join(lines, "\n"))
}

const fileSize = (fs: FileSystem.FileSystem, file: string) =>
  fs.stat(file).pipe(
    Effect.map((info) => Number(info.size)),
    Effect.orElseSucceed(() => 0),
  )

type Read = (from: number, to: number) => Effect.Effect<Uint8Array, PlatformError.PlatformError>

const readRange =
  (handle: FileSystem.File): Read =>
  (from, to) =>
    handle.readAlloc(to - from, { position: BigInt(from) }).pipe(Effect.map(Option.getOrElse(() => new Uint8Array())))

// Up to and including the last newline.
const completeText = (chunk: string) =>
  Option.match(String.lastIndexOf("\n")(chunk), {
    onNone: () => "",
    onSome: (index) => String.slice(0, index + 1)(chunk),
  })

// Prints what is appended after byte `offset` every half second, until interrupted; starts over when the file is cleared.
const follow = Effect.fnUntraced(function* follow(file: string, offset: number, filter: Filter, json: boolean) {
  const fs = yield* FileSystem.FileSystem
  const decoder = new TextDecoder()
  let position = offset
  for (;;) {
    yield* Effect.sleep("500 millis")
    const size = yield* fileSize(fs, file)
    if (size < position) {
      position = 0
    }
    if (size === position) {
      continue
    }
    const from = position
    const bytes = yield* fs.open(file, { flag: "r" }).pipe(
      Effect.flatMap((handle) => readRange(handle)(from, size)),
      Effect.scoped,
    )
    // Keeps a line still being written for the next read.
    const complete = completeText(decoder.decode(bytes))
    position += new TextEncoder().encode(complete).length
    yield* printAll(render(String.split(complete, "\n"), filter, json))
  }
})

const CHUNK = 64 * 1024
const NEWLINE = 10

const concat = (head: Uint8Array, tail: Uint8Array) => {
  const bytes = new Uint8Array(head.length + tail.length)
  bytes.set(head)
  bytes.set(tail, head.length)
  return bytes
}

// After the last newline before `size`; 0 when no line is complete yet. A line still being written is left for `follow`.
const endOfLastLine = Effect.fnUntraced(function* endOfLastLine(read: Read, size: number) {
  for (let to = size; to > 0; to = Math.max(0, to - CHUNK)) {
    const from = Math.max(0, to - CHUNK)
    const bytes = yield* read(from, to)
    const lastNewline = bytes.lastIndexOf(NEWLINE)
    if (lastNewline !== -1) {
      return from + lastNewline + 1
    }
  }
  return 0
})

// A chunk's first line may have begun in the chunk before it, unless the chunk starts the file.
const completeLinesStart = (bytes: Uint8Array, startsFile: boolean) => {
  if (startsFile) {
    return 0
  }
  const firstNewline = bytes.indexOf(NEWLINE)
  if (firstNewline === -1) {
    return bytes.length
  }
  return firstNewline + 1
}

// The last `count` rendered lines before byte `end`, read backwards in chunks so a large log is never loaded whole.
const lastRendered = Effect.fnUntraced(function* lastRendered(
  read: Read,
  end: number,
  count: number,
  renderLines: (lines: ReadonlyArray<string>) => ReadonlyArray<string>,
) {
  const decoder = new TextDecoder()
  let start = end
  let carry: Uint8Array = new Uint8Array()
  let found: ReadonlyArray<string> = []
  while (start > 0 && found.length < count) {
    const from = Math.max(0, start - CHUNK)
    const chunk = yield* read(from, start)
    const bytes = concat(chunk, carry)
    start = from
    const cut = completeLinesStart(bytes, start === 0)
    carry = bytes.subarray(0, cut)
    found = Array.takeRight([...renderLines(String.split(decoder.decode(bytes.subarray(cut)), "\n")), ...found], count)
  }
  return found
})

// The last `count` matching entries, and where the last complete line ends.
const lastEntries = Effect.fnUntraced(function* lastEntries(
  file: string,
  count: number,
  filter: Filter,
  json: boolean,
) {
  const fs = yield* FileSystem.FileSystem
  const size = yield* fileSize(fs, file)
  return yield* Effect.gen(function* () {
    const handle = yield* fs.open(file, { flag: "r" })
    const read = readRange(handle)
    const end = yield* endOfLastLine(read, size)
    const entries = yield* lastRendered(read, end, count, (lines) => render(lines, filter, json))
    return { entries, end }
  }).pipe(Effect.scoped)
})

const show = Effect.fnUntraced(function* show(
  file: string,
  options: Filter & { readonly lines: number; readonly json: boolean; readonly follow: boolean },
) {
  const fs = yield* FileSystem.FileSystem
  const exists = yield* fs.exists(file)
  if (!exists && !options.follow) {
    return yield* Console.log(`${file} does not exist yet`)
  }
  let end = 0
  if (exists) {
    const last = yield* lastEntries(file, options.lines, options, options.json)
    yield* printAll(last.entries)
    end = last.end
  }
  if (options.follow) {
    return yield* follow(file, end, options, options.json)
  }
})

const clear = Effect.fnUntraced(function* clear(file: string) {
  const fs = yield* FileSystem.FileSystem
  const exists = yield* fs.exists(file)
  if (!exists) {
    return yield* Console.log(`${file} does not exist yet`)
  }
  yield* fs.truncate(file)
  yield* Console.log(`Cleared ${file}`)
})

// A `logs` command with show, path and clear subcommands for the file `layer(options)` writes; add it to the root command's subcommands.
export const logsCommand = (options: FileLogOptions, command: { readonly name?: string } = {}) => {
  const file = path(options)
  return Command.make(command.name ?? "logs").pipe(
    Command.withDescription(`Read ${file}`),
    Command.withSubcommands([
      Command.make(
        "show",
        {
          lines: Flag.Int("lines").pipe(
            Flag.withAlias("n"),
            Flag.withDefault(50),
            Flag.withDescription("How many of the last matching entries to print"),
          ),
          level: Flag.Literals("level", LEVELS).pipe(
            Flag.optional,
            Flag.withDescription("Only entries at this level or above"),
          ),
          grep: Flag.String("grep").pipe(
            Flag.withAlias("g"),
            Flag.optional,
            Flag.withDescription("Only entries containing this text, ignoring case"),
          ),
          follow: Flag.Boolean("follow").pipe(
            Flag.withAlias("f"),
            Flag.withDefault(false),
            Flag.withDescription("Keep printing new entries until Ctrl-C"),
          ),
          json: Flag.Boolean("json").pipe(
            Flag.withDefault(false),
            Flag.withDescription("Print the entries as stored, one JSON object per line"),
          ),
        },
        (flags) => show(file, flags),
      ).pipe(Command.withDescription(`Print the latest entries of ${file}`)),
      Command.make("path", {}, () => Console.log(file)).pipe(Command.withDescription("Print the log file's path")),
      Command.make("clear", {}, () => clear(file)).pipe(Command.withDescription(`Empty ${file}`)),
    ]),
  )
}
