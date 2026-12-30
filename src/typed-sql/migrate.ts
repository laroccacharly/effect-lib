// Applies the migrations a database lacks, in order, and refuses a database whose applied migrations were edited.

import { Array, Effect, Option, Schema, String } from "effect"
import { SqlClient, type SqlError, SqlSchema } from "effect/sql"

export class MigrationError extends Schema.TaggedError<MigrationError, { readonly brand: unique symbol }>()(
  "MigrationError",
  {
    // edited means an applied migration's text changed, ahead means the database has migrations the code lacks.
    reason: Schema.Literals(["edited", "ahead"]),
    message: Schema.String,
  },
) {}

const Applied = Schema.Struct({
  id: Schema.Int,
  sql: Schema.String,
})
type Applied = typeof Applied.Type

// Only the ends are trimmed: whitespace inside can be part of a string literal.
const normalize = (sql: string) => String.trim(sql)

const checkApplied = (migrations: ReadonlyArray<string>, applied: ReadonlyArray<Applied>) => {
  if (applied.length > migrations.length) {
    return Effect.fail(
      new MigrationError({
        reason: "ahead",
        message: `the database has ${applied.length} migrations, the code ${migrations.length}`,
      }),
    )
  }
  const edited = Array.findFirst(applied, (row) => normalize(row.sql) !== normalize(migrations[row.id] ?? ""))
  if (Option.isSome(edited)) {
    return Effect.fail(
      new MigrationError({
        reason: "edited",
        message: `migration ${edited.value.id} changed after it was applied; add a new one instead`,
      }),
    )
  }
  return Effect.void
}

export const migrate = Effect.fn("typedSql.migrate")(function* (
  migrations: ReadonlyArray<string>,
): Effect.fn.Return<void, SqlError.SqlError | MigrationError, SqlClient.SqlClient> {
  const sql = yield* SqlClient.SqlClient
  yield* sql`CREATE TABLE IF NOT EXISTS _migrations (id INTEGER PRIMARY KEY, sql TEXT NOT NULL)`
  const findApplied = SqlSchema.findAll({
    Request: Schema.Struct({}),
    Result: Applied,
    execute: () => sql`SELECT id, sql FROM _migrations ORDER BY id`,
  })
  const applied = yield* findApplied({}).pipe(Effect.catchTag("SchemaError", Effect.die))
  yield* checkApplied(migrations, applied)
  const apply = (migration: string, offset: number) =>
    sql.withTransaction(
      sql
        .unsafe(migration)
        .pipe(Effect.andThen(sql`INSERT INTO _migrations (id, sql) VALUES (${applied.length + offset}, ${migration})`)),
    )
  yield* Effect.forEach(migrations.slice(applied.length), apply, { concurrency: 1, discard: true })
})
