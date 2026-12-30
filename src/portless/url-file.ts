import { Effect, FileSystem, Option } from "effect"
import { PORTLESS_DIRECTORY_MODE, URL_FILE_MODE } from "./constants.ts"
import { UrlFileError } from "./errors.ts"
import { parentDirectory } from "./paths.ts"

// The file's inode, none when it does not exist; tells a file this process wrote from a replacement's.
const inodeOf = (fs: FileSystem.FileSystem, path: string) =>
  fs.stat(path).pipe(
    Effect.map((info) => info.ino),
    Effect.orElseSucceed(() => Option.none<bigint>()),
  )

// Directories it creates are the user's alone.
const ensureDirectory = Effect.fnUntraced(function* (fs: FileSystem.FileSystem, dir: string) {
  const existed = yield* fs.exists(dir)
  if (existed) {
    return
  }
  yield* fs.makeDirectory(dir, { recursive: true, mode: PORTLESS_DIRECTORY_MODE })
  yield* fs.chmod(dir, PORTLESS_DIRECTORY_MODE)
})

// Temp file and rename, so a watcher never reads a half-written URL; returns the inode for the cleanup check.
export const writeUrlFile = Effect.fn("portless.writeUrlFile")(function* (
  path: string,
  url: string,
): Effect.fn.Return<Option.Option<bigint>, UrlFileError, FileSystem.FileSystem> {
  const fs = yield* FileSystem.FileSystem
  const temporary = `${path}.${process.pid}.tmp`
  const failed = (cause: { readonly message: string }) => new UrlFileError({ path, cause: cause.message })
  return yield* Effect.gen(function* () {
    yield* ensureDirectory(fs, parentDirectory(path))
    yield* fs.writeFileString(temporary, `${url}\n`, { mode: URL_FILE_MODE })
    yield* fs.chmod(temporary, URL_FILE_MODE)
    const inode = yield* inodeOf(fs, temporary)
    yield* fs.rename(temporary, path)
    return inode
  }).pipe(
    Effect.tapError(() => fs.remove(temporary, { force: true }).pipe(Effect.ignore)),
    Effect.mapError(failed),
  )
})

// Removes the file only while it is still the one with `inode`, so a replacement's file survives.
export const removeUrlFileIfSameInode = Effect.fn("portless.removeUrlFileIfSameInode")(function* (
  path: string,
  inode: Option.Option<bigint>,
): Effect.fn.Return<void, never, FileSystem.FileSystem> {
  const fs = yield* FileSystem.FileSystem
  const current = yield* inodeOf(fs, path)
  if (Option.isSome(current) && Option.isSome(inode) && current.value === inode.value) {
    yield* fs.remove(path, { force: true }).pipe(Effect.ignore)
  }
})

export const removeUrlFile = (path: string): Effect.Effect<void, never, FileSystem.FileSystem> =>
  FileSystem.FileSystem.use((fs) => fs.remove(path, { force: true }).pipe(Effect.ignore))
