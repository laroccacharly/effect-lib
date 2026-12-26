import type { SqlValue } from "../typed-sql/schema.ts"

export interface SqlCommandConfig {
  // The app's CLI name; results go to a directory of this name under /tmp unless --output is given.
  readonly name: string
  // The SQLite database file, which must already exist.
  readonly filename: string
}

// Integers are read as bigint, so none is rounded.
export type Row = Readonly<Record<string, SqlValue>>
