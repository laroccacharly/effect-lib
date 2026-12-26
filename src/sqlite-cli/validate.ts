import { Effect } from "effect"
import { CliError } from "effect/cli"

// Only the first statement of the text runs, so its first word decides.
const READ_QUERY = /^\s*(?:select|with)\b/iu

// A read-only connection is not enough: it still lets `VACUUM INTO` write a new file.
export const requireReadQuery = (query: string): Effect.Effect<void, CliError.ValidationError> => {
  if (READ_QUERY.test(query)) {
    return Effect.void
  }
  return Effect.fail(new CliError.ValidationError({ message: "The query must start with SELECT or WITH." }))
}
