import { expect, test } from "bun:test"
import { Effect, FileSystem, Layer, Option, Path } from "effect"
import { defaultKeyring, memoryKeyring, vaultKeyring } from "../src/credentials/index.ts"
import { VaultAnswer, vaultServer } from "../src/credentials/vault/index.ts"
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
      const [vault, other, absent] = yield* withVault(socket, Effect.all([keyring.get("VAULT_KEY"), keyring.get("OTHER_KEY"), keyring.get("ABSENT_KEY")]))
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
    })
  ))

test("a secret in the locked vault fails as locked instead of reading the fallback's copy", () =>
  runTest(
    Effect.gen(function* () {
      const socket = yield* freshSocket
      const keyring = defaultKeyring({ socket, fallback: memoryKeyring({ LOCKED_KEY: "stale" }) })
      const error = yield* withVault(socket, Effect.flip(keyring.get("LOCKED_KEY")))
      expect(error.reason).toBe("locked")
      expect(error.message).toContain("unlock it with Face ID")
    })
  ))

test("with no vault running, everything comes from the fallback", () =>
  runTest(
    Effect.gen(function* () {
      const socket = yield* freshSocket
      const keyring = defaultKeyring({ socket, fallback: memoryKeyring({ VAULT_KEY: "from-fallback" }) })
      const value = yield* keyring.get("VAULT_KEY")
      expect(value).toEqual(Option.some("from-fallback"))
    })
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
    })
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
    })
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
    })
  ))
