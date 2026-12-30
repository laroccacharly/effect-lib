import { join } from "node:path"

const OUTPUT_ROOT = "/tmp"

export const defaultCsvPath = (name: string, timestampMillis: number): string =>
  join(OUTPUT_ROOT, name, `query-${timestampMillis}.csv`)
