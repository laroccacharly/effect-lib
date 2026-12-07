import { chmodSync, mkdirSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs"
import { dirname, join } from "node:path"
import { Context, Effect, Layer, Option, Predicate, type Scope } from "effect"
import * as xdg from "../shared/xdg.ts"
import { URL_DIRECTORY_MODE, URL_EXTENSION, URL_FILE_MODE } from "./constants.ts"
import { type PortlessError, portlessFailure } from "./errors.ts"
import { layer, LocalServer } from "./server.ts"

export interface UrlFileOptions {
  readonly runtimeDir?: string
}

export const urlPath = (name: string, runtimeDir?: string): string =>
  join(runtimeDir ?? xdg.runtimeDir(), `${name}${URL_EXTENSION}`)

const inodeOf = (path: string) => statSync(path, { throwIfNoEntry: false })?.ino

const writeAtomic = (path: string, content: string): number => {
  mkdirSync(dirname(path), { recursive: true, mode: URL_DIRECTORY_MODE })
  const temporary = `${path}.${process.pid}.${crypto.randomUUID()}.tmp`
  try {
    writeFileSync(temporary, content, { mode: URL_FILE_MODE, flag: "wx" })
    chmodSync(temporary, URL_FILE_MODE)
    const { ino } = statSync(temporary)
    renameSync(temporary, path)
    return ino
  } catch (cause) {
    rmSync(temporary, { force: true })
    throw cause
  }
}

const removeIfSameInode = (path: string, inode: number) =>
  Effect.sync(() => {
    if (inodeOf(path) === inode) {
      rmSync(path, { force: true })
    }
  })

const isMissingFile = <C>(cause: C): boolean =>
  Predicate.isObject(cause) && "code" in cause && cause.code === "ENOENT"

const readOptionalFile = (path: string): Option.Option<string> => {
  try {
    return Option.some(readFileSync(path, "utf8"))
  } catch (cause) {
    if (isMissingFile(cause)) {
      return Option.none()
    }
    throw cause
  }
}

const parseUrl = (text: string): Option.Option<string> => {
  const trimmed = text.trim()
  if (trimmed.length === 0) {
    return Option.none()
  }
  return Option.some(trimmed)
}

// Writes `url` atomically to `path` with mode 0600 and removes it on scope close unless replaced since.
export const announceUrl: (url: string, path: string) => Effect.Effect<void, PortlessError, Scope.Scope> =
  Effect.fnUntraced(function* (url: string, path: string) {
    yield* Effect.acquireRelease(
      Effect.try({
        try: () => writeAtomic(path, `${url}\n`),
        catch: portlessFailure(path, "write"),
      }),
      (inode) => removeIfSameInode(path, inode)
    )
  })

// Publishes the running LocalServer's URL to `$XDG_RUNTIME_DIR/<name>.url` for the current scope.
export const announce: (
  name: string,
  options?: UrlFileOptions
) => Effect.Effect<void, PortlessError, LocalServer | Scope.Scope> = Effect.fnUntraced(function* (
  name: string,
  options?: UrlFileOptions
) {
  const local = yield* LocalServer
  yield* announceUrl(local.url, urlPath(name, options?.runtimeDir))
})

// Binds 127.0.0.1:0, writes `$XDG_RUNTIME_DIR/<name>.url`, and removes it on exit unless replaced since.
export const published = (name: string, options?: UrlFileOptions) =>
  layer().pipe(Layer.tap((context) => announceUrl(Context.get(context, LocalServer).url, urlPath(name, options?.runtimeDir))))

// Reads and trims `$XDG_RUNTIME_DIR/<name>.url`; returns None when absent or empty.
export const readUrl = (name: string, options?: UrlFileOptions): Effect.Effect<Option.Option<string>, PortlessError> => {
  const path = urlPath(name, options?.runtimeDir)
  return Effect.try({
    try: () => Option.flatMap(readOptionalFile(path), parseUrl),
    catch: portlessFailure(path, "read"),
  })
}
