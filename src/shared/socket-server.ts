import { BunHttpServer } from "@effect/platform-bun"
import { Duration, Effect, FileSystem, Layer, Option, Schema, type Scope } from "effect"
import { HttpClientRequest } from "effect/http"
import { parentDirectory } from "../portless/paths.ts"
import { unixSocketClient } from "./unix-http.ts"

const DEFAULT_PROBE_TIMEOUT = Duration.seconds(2)
const DIRECTORY_MODE = 0o700
const SOCKET_MODE = 0o600
// macOS limits sockaddr_un.sun_path to 104 bytes (Linux to 108), including the NUL terminator.
const MAX_SOCKET_PATH_BYTES = 103

export interface SocketServerOptions {
  // How long startup waits for an existing socket probe before treating it as a live (wedged) server.
  readonly probeTimeout?: Duration.Input
}

export class SocketServerError extends Schema.TaggedError<SocketServerError, { readonly brand: unique symbol }>()(
  "SocketServerError",
  {
    path: Schema.String,
    message: Schema.String,
  },
) {}

const failure = (path: string, action: string) => (cause: { readonly message: string }) =>
  new SocketServerError({ path, message: `could not ${action} ${path}: ${cause.message}` })

const validatePathLength = (path: string): Effect.Effect<void, SocketServerError> => {
  const bytes = Buffer.byteLength(path)
  if (bytes <= MAX_SOCKET_PATH_BYTES) return Effect.void
  return Effect.fail(
    new SocketServerError({ path, message: `socket path is too long (${bytes} bytes; max ${MAX_SOCKET_PATH_BYTES})` }),
  )
}

// Dead or missing sockets fail immediately (ECONNREFUSED/ENOENT -> false).
// An HTTP response or a stalled accept within `timeout` means a live process holds the socket (-> true).
const answers = (path: string, timeout: Duration.Duration) =>
  unixSocketClient(path).pipe(
    Effect.flatMap((client) => client.execute(HttpClientRequest.get("http://socket/"))),
    Effect.as(true),
    Effect.orElseSucceed(() => false),
    Effect.timeoutOrElse({ duration: timeout, orElse: () => Effect.succeed(true) }),
  )

// A socket file nothing answers on is left over from a crash or reboot, and replaced. Directories it creates are the user's alone.
const claim = Effect.fn("socketServer.claim")(function* (
  path: string,
  probeTimeout: Duration.Duration,
): Effect.fn.Return<void, SocketServerError, FileSystem.FileSystem> {
  yield* validatePathLength(path)
  const fs = yield* FileSystem.FileSystem
  const taken = yield* answers(path, probeTimeout)
  if (taken) {
    return yield* new SocketServerError({ path, message: `another server already answers on ${path}` })
  }
  yield* fs
    .makeDirectory(parentDirectory(path), { recursive: true, mode: DIRECTORY_MODE })
    .pipe(Effect.andThen(fs.remove(path, { force: true })), Effect.mapError(failure(path, "prepare")))
})

const inodeOf = (fs: FileSystem.FileSystem, path: string) =>
  fs.stat(path).pipe(
    Effect.map((info) => info.ino),
    Effect.orElseSucceed(() => Option.none<bigint>()),
  )

const sameInode = (a: Option.Option<bigint>, b: Option.Option<bigint>) =>
  Option.isSome(a) && Option.isSome(b) && a.value === b.value

// Only the user may connect; on close, the socket is removed unless another server has replaced it since.
const own = Effect.fn("socketServer.own")(function* (
  path: string,
): Effect.fn.Return<void, SocketServerError, FileSystem.FileSystem | Scope.Scope> {
  const fs = yield* FileSystem.FileSystem
  yield* fs.chmod(path, SOCKET_MODE).pipe(Effect.mapError(failure(path, "restrict")))
  const inode = yield* inodeOf(fs, path)
  yield* Effect.addFinalizer(() =>
    inodeOf(fs, path).pipe(
      Effect.flatMap((current) =>
        Effect.when(fs.remove(path, { force: true }).pipe(Effect.ignore), Effect.succeed(sameInode(current, inode))),
      ),
      Effect.asVoid,
    ),
  )
})

// An HttpServer on the Unix socket at `path`, which only this user can connect to. Needs a FileSystem.
export const socketServer = (path: string, options: SocketServerOptions = {}) => {
  const probeTimeout = Duration.fromInputUnsafe(options.probeTimeout ?? DEFAULT_PROBE_TIMEOUT)
  return BunHttpServer.layer({ unix: path }).pipe(
    Layer.tap(() => own(path)),
    Layer.provide(Layer.effectDiscard(claim(path, probeTimeout))),
  )
}
