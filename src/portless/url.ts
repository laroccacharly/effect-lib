import { readFileSync } from "node:fs"
import { urlPath } from "./paths.ts"

// Plain functions with no effect import, for entry points that must start fast, like a key binding's.

export interface ServiceUrlOptions {
  // A variable that, when set, names the URL instead of the file, like `STT_SERVER_URL`.
  readonly overrideEnv?: string
  // Defaults to ~/.portless, or $PORTLESS_DIR; tests point it at a temporary directory.
  readonly directory?: string
}

const nonEmpty = (value: string): string | null => {
  if (value === "") {
    return null
  }
  return value
}

const readTrimmed = (path: string): string | null => {
  try {
    return nonEmpty(readFileSync(path, "utf8").trim())
  } catch {
    return null
  }
}

const overrideFrom = (options: ServiceUrlOptions): string | null => {
  if (options.overrideEnv === undefined) {
    return null
  }
  return nonEmpty(process.env[options.overrideEnv] ?? "")
}

// The URL `name` registered at, from its `<name>.url` file; null when it is not running.
export const readServiceUrl = (name: string, options: ServiceUrlOptions = {}): string | null =>
  overrideFrom(options) ?? readTrimmed(urlPath(name, options.directory))
