import { String } from "effect"
import type { SqlValue } from "./schema.ts"

// A statement's `:name` parameters as `?`, with their values in order.

// Quoted text comes first in the alternation, so a colon inside a string or a quoted name is left alone.
const PARAMETER = /('(?:[^']|'')*'|"(?:[^"]|"")*"|`[^`]*`|\[[^\]]*\])|:([A-Za-z_][A-Za-z0-9_]*)/g

export interface Compiled {
  readonly text: string
  readonly values: ReadonlyArray<SqlValue>
}

export const compile = (query: string, params: Readonly<Record<string, SqlValue>>): Compiled => {
  const values: Array<SqlValue> = []
  let text = ""
  let copied = 0
  for (const match of String.matchAll(PARAMETER)(query)) {
    const [whole, quoted, name = ""] = match
    // matchAll always sets the index.
    const start = match.index ?? copied
    text += String.slice(copied, start)(query)
    copied = start + whole.length
    if (quoted !== undefined) {
      text += whole
      continue
    }
    values.push(params[name] ?? null)
    text += "?"
  }
  return { text: text + String.slice(copied)(query), values }
}
