import { SqliteClient } from "@effect/sql-sqlite-bun"
import { Effect } from "effect"
import type { CliError } from "effect/cli"
import { Reactivity } from "effect/reactivity"
import { SqlClient } from "effect/sql"
import { queryError } from "./errors.ts"
import type { Row } from "./schema.ts"

// The query comes straight from the user, so it only ever runs on a read-only connection opened here.
export const queryReadonly = Effect.fn("sqliteCli.queryReadonly")(function* (
  filename: string,
  query: string,
): Effect.fn.Return<ReadonlyArray<Row>, CliError.UserError> {
  return yield* SqliteClient.make({ filename, readonly: true }).pipe(
    Effect.flatMap((sql) => sql.unsafe<Row>(query)),
    Effect.provideService(SqlClient.SafeIntegers, true),
    Effect.provideServiceEffect(Reactivity.Reactivity, Reactivity.make),
    Effect.scoped,
    Effect.mapError((error) => queryError(filename, error)),
  )
})
