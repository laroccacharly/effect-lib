import { expect, test } from "bun:test"
import { ConfigProvider, Effect, FileSystem, Layer, Option, Path, String } from "effect"
import { defaultKeyring, memoryKeyring, vaultKeyring } from "../src/credentials/index.ts"
import { VaultAnswer, vaultServer, vaultSocket } from "../src/credentials/vault/index.ts"
import { socketServer } from "../src/shared/socket-server.ts"
import { runTest } from "./harness.ts"

// A socket path no vault has used yet.
const freshSocket = Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem
  const path = yield* Path.Path
  const directory = yield* fs.makeTempDirectoryScoped({ prefix: "vault-test-" })
  return path.join(directory, "vault.sock")
})

// A vault holding VAULT_KEY, and LOCKED_KEY behind its lock.
const lookup = (name: string) => {
  if (name === "VAULT_KEY") {
    return Effect.succeed(VaultAnswer.cases.found.make({ value: "from-vault" }))
  }
  if (name === "LOCKED_KEY") {
    return Effect.succeed(VaultAnswer.cases.locked.make({ message: "unlock it with Face ID" }))
  }
  return Effect.succeed(VaultAnswer.cases.missing.make({}))
}

// Runs `effect` while a vault serves on `socket`.
const withVault = <A, E, R>(socket: string, effect: Effect.Effect<A, E, R>) =>
  Layer.build(vaultServer(lookup, { socket })).pipe(Effect.andThen(effect), Effect.scoped)

test("reads what the vault holds and falls back for the rest; writes only to the fallback, never for what the vault holds", () =>
  runTest(
    Effect.gen(function* () {
      const socket = yield* freshSocket
      const fallback = memoryKeyring({ VAULT_KEY: "stale", OTHER_KEY: "from-fallback" })
      const keyring = defaultKeyring({ socket, fallback })
      const [vault, other, absent] = yield* withVault(
        socket,
        Effect.all([keyring.get("VAULT_KEY"), keyring.get("OTHER_KEY"), keyring.get("ABSENT_KEY")], { concurrency: 1 }),
      )
      expect(vault).toEqual(Option.some("from-vault"))
      expect(other).toEqual(Option.some("from-fallback"))
      expect(absent).toEqual(Option.none())

      yield* withVault(socket, keyring.set("OTHER_KEY", "written"))
      const written = yield* fallback.get("OTHER_KEY")
      expect(written).toEqual(Option.some("written"))
      for (const name of ["VAULT_KEY", "LOCKED_KEY"]) {
        const set = yield* withVault(socket, Effect.flip(keyring.set(name, "hidden")))
        expect(set.message).toContain("is in the vault")
        const removed = yield* withVault(socket, Effect.flip(keyring.remove(name)))
        expect(removed.message).toContain("is in the vault")
      }
      const kept = yield* fallback.get("VAULT_KEY")
      expect(kept).toEqual(Option.some("stale"))
    }),
  ))

test("a secret in the locked vault fails as locked instead of reading the fallback's copy", () =>
  runTest(
    Effect.gen(function* () {
      const socket = yield* freshSocket
      const keyring = defaultKeyring({ socket, fallback: memoryKeyring({ LOCKED_KEY: "stale" }) })
      const error = yield* withVault(socket, Effect.flip(keyring.get("LOCKED_KEY")))
      expect(error.reason).toBe("locked")
      expect(error.message).toContain("unlock it with Face ID")
    }),
  ))

test("with no vault running, everything comes from the fallback", () =>
  runTest(
    Effect.gen(function* () {
      const socket = yield* freshSocket
      const keyring = defaultKeyring({ socket, fallback: memoryKeyring({ VAULT_KEY: "from-fallback" }) })
      const value = yield* keyring.get("VAULT_KEY")
      expect(value).toEqual(Option.some("from-fallback"))
    }),
  ))

test("vaultKeyring reads only the vault, fails without one, and never writes", () =>
  runTest(
    Effect.gen(function* () {
      const socket = yield* freshSocket
      const keyring = vaultKeyring({ socket })
      const held = yield* withVault(socket, keyring.get("VAULT_KEY"))
      expect(held).toEqual(Option.some("from-vault"))
      const absent = yield* withVault(socket, keyring.get("ABSENT_KEY"))
      expect(absent).toEqual(Option.none())
      const noVault = yield* Effect.flip(keyring.get("VAULT_KEY"))
      expect(noVault.message).toContain("no vault is running")
      const write = yield* Effect.flip(keyring.set("VAULT_KEY", "x"))
      expect(write.message).toContain("read-only")
    }),
  ))

test("a second vault on a live socket fails, and a left-over socket file is replaced", () =>
  runTest(
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem
      const socket = yield* freshSocket
      const second = Layer.build(vaultServer(lookup, { socket })).pipe(Effect.scoped)
      const error = yield* withVault(socket, Effect.flip(second))
      expect(error).toMatchObject({ _tag: "SocketServerError" })

      yield* fs.writeFileString(socket, "")
      const held = yield* withVault(socket, vaultKeyring({ socket }).get("VAULT_KEY"))
      expect(held).toEqual(Option.some("from-vault"))
    }),
  ))

test("the socket only lets its user connect, and is gone once the vault stops", () =>
  runTest(
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem
      const socket = yield* freshSocket
      const info = yield* withVault(socket, fs.stat(socket))
      expect(info.mode & 0o777).toBe(0o600)
      const kept = yield* fs.exists(socket)
      expect(kept).toBe(false)
    }),
  ))

const withEnv = (env: Record<string, string>) =>
  Layer.succeed(ConfigProvider.ConfigProvider, ConfigProvider.fromEnvRecord(env))

test("vaultSocket resolves from options, EFFECT_LIB_VAULT, EFFECT_LIB_HOME, then HOME/.effect-lib/run/vault.sock", () =>
  runTest(
    Effect.gen(function* () {
      const fromOption = yield* vaultSocket({ socket: "/custom/vault.sock" }).pipe(
        Effect.provide(withEnv({ EFFECT_LIB_VAULT: "/env/vault.sock", EFFECT_LIB_HOME: "/app", HOME: "/user" })),
      )
      expect(fromOption).toEqual(Option.some("/custom/vault.sock"))

      const fromVaultEnv = yield* vaultSocket().pipe(
        Effect.provide(withEnv({ EFFECT_LIB_VAULT: "/env/vault.sock", EFFECT_LIB_HOME: "/app", HOME: "/user" })),
      )
      expect(fromVaultEnv).toEqual(Option.some("/env/vault.sock"))

      const fromAppHome = yield* vaultSocket().pipe(
        Effect.provide(withEnv({ EFFECT_LIB_VAULT: "   ", EFFECT_LIB_HOME: "/app", HOME: "/user" })),
      )
      expect(fromAppHome).toEqual(Option.some("/app/run/vault.sock"))

      const fromHome = yield* vaultSocket().pipe(
        Effect.provide(
          withEnv({ EFFECT_LIB_VAULT: "", EFFECT_LIB_HOME: "", HOME: "/user", XDG_RUNTIME_DIR: "/run/user/1000" }),
        ),
      )
      expect(fromHome).toEqual(Option.some("/user/.effect-lib/run/vault.sock"))
    }),
  ))

const neverRespond = () => Effect.runPromise(Effect.never)

// A raw Unix HTTP server answering with `fetch` until the scope closes.
const rawSocketServer = (socket: string, fetch: (request: Request) => Response | Promise<Response>) =>
  Effect.acquireRelease(
    Effect.sync(() => Bun.serve({ unix: socket, fetch })),
    (server) => Effect.promise(() => server.stop(true)),
  )

test("a stalled or non-2xx vault fails as a keyring error instead of hanging or reading the fallback", () =>
  runTest(
    Effect.gen(function* () {
      const stalled = yield* freshSocket
      yield* rawSocketServer(stalled, neverRespond)
      const stalledKeyring = defaultKeyring({
        socket: stalled,
        timeout: "100 millis",
        fallback: memoryKeyring({ VAULT_KEY: "stale" }),
      })
      const timeoutError = yield* Effect.flip(stalledKeyring.get("VAULT_KEY"))
      expect(timeoutError.reason).toBe("keyring")
      expect(timeoutError.message).toContain("timed out")

      const broken = yield* freshSocket
      yield* rawSocketServer(broken, () => new Response("server error", { status: 500 }))
      const brokenKeyring = defaultKeyring({ socket: broken, fallback: memoryKeyring({ VAULT_KEY: "stale" }) })
      const statusError = yield* Effect.flip(brokenKeyring.get("VAULT_KEY"))
      expect(statusError.reason).toBe("keyring")
      expect(statusError.message).toContain("unreadable")

      const redirected = yield* freshSocket
      yield* rawSocketServer(redirected, (request) => {
        if (new URL(request.url).pathname === "/target") {
          return Response.json({ _tag: "found", value: "redirected" })
        }
        return Response.redirect("http://vault/target", 302)
      })
      const redirectKeyring = defaultKeyring({ socket: redirected, fallback: memoryKeyring({ VAULT_KEY: "stale" }) })
      const redirectError = yield* Effect.flip(redirectKeyring.get("VAULT_KEY"))
      expect(redirectError.reason).toBe("keyring")
      expect(redirectError.message).toContain("unreadable")
    }),
  ))

test("socketServer fails fast on a stalled server, preserves existing parent perms, creates new dirs 0700, and rejects overly long paths", () =>
  runTest(
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem
      const path = yield* Path.Path
      const directory = yield* fs.makeTempDirectoryScoped({ prefix: "sock-hard-" })

      // Stalled existing server: probe times out instead of hanging or replacing the live socket.
      const stalled = path.join(directory, "stalled.sock")
      yield* rawSocketServer(stalled, neverRespond)
      const takenError = yield* socketServer(stalled, { probeTimeout: "100 millis" }).pipe(
        Layer.build,
        Effect.scoped,
        Effect.flip,
      )
      expect(takenError).toMatchObject({ _tag: "SocketServerError" })

      // Pre-existing caller-managed directory keeps its permissions, while the socket itself stays 0600.
      const existingDir = path.join(directory, "existing")
      yield* fs.makeDirectory(existingDir, { mode: 0o755 })
      yield* fs.chmod(existingDir, 0o755)
      const existingSocket = path.join(existingDir, "vault.sock")
      yield* withVault(
        existingSocket,
        Effect.gen(function* () {
          const dirInfo = yield* fs.stat(existingDir)
          const sockInfo = yield* fs.stat(existingSocket)
          expect(dirInfo.mode & 0o777).toBe(0o755)
          expect(sockInfo.mode & 0o777).toBe(0o600)
        }),
      )

      // Newly created parent directory is restricted to 0700.
      const createdDir = path.join(directory, "created")
      const createdSocket = path.join(createdDir, "vault.sock")
      yield* withVault(
        createdSocket,
        Effect.gen(function* () {
          const dirInfo = yield* fs.stat(createdDir)
          expect(dirInfo.mode & 0o777).toBe(0o700)
        }),
      )

      // Path longer than Unix sun_path limit fails cleanly before bind().
      const tooLong = path.join(directory, `${String.repeat(110)("a")}.sock`)
      const lengthError = yield* socketServer(tooLong).pipe(Layer.build, Effect.scoped, Effect.flip)
      expect(lengthError).toMatchObject({ _tag: "SocketServerError" })
      expect(lengthError.message).toContain("too long")
    }),
  ))
