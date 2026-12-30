import { Array, Effect, FileSystem, Path, type PlatformError, Record, Stream } from "effect"
import { Csv, Hex } from "effect/encoding"
import type { SqlValue } from "../typed-sql/schema.ts"
import type { Row } from "./schema.ts"

const cellText = (cell: SqlValue): string => {
  if (cell === null) {
    return ""
  }
  if (cell instanceof Uint8Array) {
    return Hex.encode(cell)
  }
  return String(cell)
}

// The client returns no column names for an empty result, so its file is empty, without a header.
export const writeCsv = Effect.fn("sqliteCli.writeCsv")(function* (
  file: string,
  rows: ReadonlyArray<Row>,
): Effect.fn.Return<void, PlatformError.PlatformError, FileSystem.FileSystem | Path.Path> {
  const fs = yield* FileSystem.FileSystem
  const path = yield* Path.Path
  yield* fs.makeDirectory(path.dirname(file), { recursive: true })
  const [first] = rows
  if (first === undefined) {
    return yield* fs.writeFileString(file, "")
  }
  yield* Stream.fromIterable(Array.map(rows, Record.map(cellText))).pipe(
    Stream.pipeThroughChannel(Csv.encode({ columns: Record.keys(first), headers: true, newline: "\n" })),
    Stream.run(fs.sink(file)),
  )
})
