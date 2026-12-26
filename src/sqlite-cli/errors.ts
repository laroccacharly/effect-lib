import { CliError } from "effect/cli"
import type { SqlError } from "effect/sql"

// SQLite's own message, like "no such column: x", is the cause of the client's generic one.
const sqliteMessage = (error: SqlError.SqlError): string => {
  const { cause } = error.reason
  if (cause instanceof Error) {
    return cause.message
  }
  return error.message
}

// The CLI prints a UserError as one message, without a stack trace.
export const queryError = (filename: string, error: SqlError.SqlError): CliError.UserError =>
  new CliError.UserError({ cause: error, userMessage: `Query on ${filename} failed: ${sqliteMessage(error)}` })
