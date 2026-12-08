import { BunHttpServer } from "@effect/platform-bun"
import { Effect, FileSystem, Layer, Option, Schema, type Scope } from "effect"
import { HttpClientRequest } from "effect/http"
import { parentDirectory } from "../portless/paths.ts"
import { unixSocketClient } from "./unix-http.ts"

export class SocketServerError extends Schema.TaggedError<SocketServerError, { readonly brand: unique symbol }>()("SocketServerError", {
  path: Schema.String,
  message: Schema.String,
}) {}

const failure =
  (path: string, action: string) =>
  (cause: { readonly message: string }) =>
    new SocketServerError({ path, message: `could not ${action} ${path}: ${cause.message}` })

const answers = (path: string) =>
  unixSocketClient(path).pipe(
    Effect.flatMap((client) => client.execute(HttpClientRequest.get("http://socket/"))),
    Effect.isSuccess
  )

// A socket file nothing answers on is left over from a crash, and replaced. Directories it creates are the user's alone.
const claim = Effect.fn("socketServer.claim")(function* (path: string): Effect.fn.Return<void, SocketServerError, FileSystem.FileSystem> {
  const fs = yield* FileSystem.FileSystem
  const taken = yield* answers(path)
  if (taken) {
    return yield* new SocketServerError({ path, message: `another server already answers on ${path}` })
  }
  yield* fs.makeDirectory(parentDirectory(path), { recursive: true, mode: 0o700 }).pipe(
    Effect.andThen(fs.remove(path, { force: true })),
    Effect.mapError(failure(path, "prepare"))
  )
})

const inodeOf = (fs: FileSystem.FileSystem, path: string) =>
  fs.stat(path).pipe(
    Effect.map((info) => info.ino),
    Effect.orElseSucceed(() => Option.none<bigint>())
  )

const sameInode = (a: Option.Option<bigint>, b: Option.Option<bigint>) => Option.isSome(a) && Option.isSome(b) && a.value === b.value

// Only the user may connect; on close, the socket is removed unless another server has replaced it since.
const own = Effect.fn("socketServer.own")(function* (path: string): Effect.fn.Return<void, SocketServerError, FileSystem.FileSystem | Scope.Scope> {
  const fs = yield* FileSystem.FileSystem
  yield* fs.chmod(path, 0o600).pipe(Effect.mapError(failure(path, "restrict")))
  const inode = yield* inodeOf(fs, path)
  yield* Effect.addFinalizer(() =>
    inodeOf(fs, path).pipe(
      Effect.flatMap((current) => Effect.when(fs.remove(path, { force: true }).pipe(Effect.ignore), Effect.succeed(sameInode(current, inode)))),
      Effect.asVoid
    )
  )
})

// An HttpServer on the Unix socket at `path`, which only this user can connect to. Needs a FileSystem.
export const socketServer = (path: string) => Layer.unwrap(claim(path).pipe(Effect.as(BunHttpServer.layer({ unix: path }).pipe(Layer.tap(() => own(path))))))
