import { Clock, Console, Effect, Option } from "effect"
import { Argument, Command, Flag } from "effect/cli"
import { writeCsv } from "./csv.ts"
import { defaultCsvPath } from "./paths.ts"
import { queryReadonly } from "./query.ts"
import type { SqlCommandConfig } from "./schema.ts"
import { requireReadQuery } from "./validate.ts"

const queryArgument = Argument.String("query").pipe(
  Argument.withDescription("SQL query to run, starting with SELECT or WITH"),
)

const summary = (rowCount: number, file: string): string => {
  if (rowCount === 0) {
    return `No rows; wrote an empty file to ${file}`
  }
  return `${rowCount} rows written to ${file}`
}

// A `sql <query>` command that runs a read-only query on the app's SQLite database and writes the result as CSV.
export const sqlCommand = ({ name, filename }: SqlCommandConfig) =>
  Command.make(
    "sql",
    {
      query: queryArgument,
      output: Flag.String("output").pipe(
        Flag.withAlias("o"),
        Flag.optional,
        Flag.withDescription(`CSV file to write; defaults to a timestamped file in /tmp/${name}`),
      ),
    },
    Effect.fn("sqliteCli.sql")(function* ({ query, output }) {
      const now = yield* Clock.currentTimeMillis
      const rows = yield* queryReadonly(filename, query)
      const file = Option.getOrElse(output, () => defaultCsvPath(name, now))
      yield* writeCsv(file, rows)
      yield* Console.log(summary(rows.length, file))
    }),
  ).pipe(
    Command.validate(({ query }) => requireReadQuery(query)),
    Command.withDescription(`Run a read-only SQL query on ${filename} and write the result as CSV`),
  )
