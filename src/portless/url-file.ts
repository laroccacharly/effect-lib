import { chmodSync, existsSync, mkdirSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs"
import { dirname } from "node:path"
import { Effect } from "effect"
import { URL_DIRECTORY_MODE, URL_FILE_MODE } from "./constants.ts"
import { UrlFileError } from "./errors.ts"

const inodeOf = (path: string): number | null => statSync(path, { throwIfNoEntry: false })?.ino ?? null

const ensureDirectory = (dir: string): void => {
  const existed = existsSync(dir)
  mkdirSync(dir, { recursive: true, mode: URL_DIRECTORY_MODE })
  if (!existed) {
    chmodSync(dir, URL_DIRECTORY_MODE)
  }
}

// Temp file and rename, so a watcher never reads a half-written URL; returns the inode for the cleanup check.
const writeAtomically = (path: string, url: string): number => {
  ensureDirectory(dirname(path))
  const temporary = `${path}.${process.pid}.tmp`
  try {
    writeFileSync(temporary, `${url}\n`, { mode: URL_FILE_MODE })
    chmodSync(temporary, URL_FILE_MODE)
    const { ino } = statSync(temporary)
    renameSync(temporary, path)
    return ino
  } catch (cause) {
    rmSync(temporary, { force: true })
    throw cause
  }
}

export const writeUrlFile = (path: string, url: string): Effect.Effect<number, UrlFileError> =>
  Effect.try({
    try: () => writeAtomically(path, url),
    catch: (cause) => new UrlFileError({ path, cause: String(cause) }),
  })

export const removeUrlFileIfSameInode = (path: string, inode: number): void => {
  if (inodeOf(path) === inode) {
    rmSync(path, { force: true })
  }
}

export const removeUrlFile = (path: string): void => {
  rmSync(path, { force: true })
}
