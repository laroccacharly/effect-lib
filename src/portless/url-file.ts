import { chmodSync, existsSync, mkdirSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs"
import { dirname } from "node:path"
import { URL_DIRECTORY_MODE, URL_FILE_MODE } from "./constants.ts"

export const inodeOf = (path: string): number | null => statSync(path, { throwIfNoEntry: false })?.ino ?? null

const ensureDirectory = (dir: string): void => {
  const existed = existsSync(dir)
  mkdirSync(dir, { recursive: true, mode: URL_DIRECTORY_MODE })
  if (!existed) {
    chmodSync(dir, URL_DIRECTORY_MODE)
  }
}

export const writeUrlFile = (path: string, url: string): number => {
  ensureDirectory(dirname(path))
  const temporary = `${path}.${process.pid}.${crypto.randomUUID()}.tmp`
  try {
    writeFileSync(temporary, `${url}\n`, { mode: URL_FILE_MODE, flag: "wx" })
    chmodSync(temporary, URL_FILE_MODE)
    const { ino } = statSync(temporary)
    renameSync(temporary, path)
    return ino
  } catch (cause) {
    rmSync(temporary, { force: true })
    throw cause
  }
}

export const removeUrlFileIfSameInode = (path: string, inode: number): void => {
  if (inodeOf(path) === inode) {
    rmSync(path, { force: true })
  }
}

export const removeUrlFile = (path: string): void => {
  try {
    rmSync(path, { force: true })
  } catch {
    // Best-effort cleanup of stale projection files.
  }
}
