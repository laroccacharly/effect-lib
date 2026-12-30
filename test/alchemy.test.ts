import { expect, test } from "bun:test"
import { type CreatedResourceState, isResourceState, State } from "alchemy/State"
import { ConfigProvider, Effect, FileSystem, Path, Redacted } from "effect"
import { encryptedState } from "../src/alchemy/index.ts"
import { runTest } from "./harness.ts"

const scope = { stack: "demo", stage: "prod" }
// A deployed Worker whose state holds a secret.
const record: CreatedResourceState = {
  resourceType: "Cloudflare.Worker",
  // oxlint-disable-next-line ts-lint/no-undefined -- alchemy's state type requires the key, undefined for a top-level resource.
  namespace: undefined,
  fqn: "Worker",
  logicalId: "Worker",
  instanceId: "instance",
  providerVersion: 0,
  status: "created",
  downstream: [],
  bindings: [],
  props: { name: "worker" },
  attr: { apiKey: Redacted.make("api-key-value") },
}

// Saves a record holding a secret, then reads the secret back through a store built again, as the next deploy would.
const saveThenRead = Effect.gen(function* () {
  // State holds the store's cached construction.
  const storeFactory = yield* State
  const store = yield* storeFactory
  yield* store.set({ ...scope, fqn: "Worker", value: record })
  const read = yield* store.get({ ...scope, fqn: "Worker" })
  if (!isResourceState(read) || read.attr === undefined) {
    return ""
  }
  return Redacted.value(read.attr.apiKey)
})

// Runs against alchemy's state in `directory`, with the passphrase in the environment, so the vault and the OS keyring
// are never asked.
const inDirectory =
  (directory: string) =>
  <A, E>(effect: Effect.Effect<A, E, State>) =>
    effect.pipe(
      Effect.provide(encryptedState),
      Effect.provideService(
        ConfigProvider.ConfigProvider,
        ConfigProvider.fromEnvRecord({ ALCHEMY_DIR: directory, ALCHEMY_STATE_PASSPHRASE: "passphrase" }),
      ),
    )

test("encrypts the secrets it keeps under ALCHEMY_STATE_PASSPHRASE, and reads them back", () =>
  runTest(
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem
      const path = yield* Path.Path
      const directory = yield* fs.makeTempDirectoryScoped({ prefix: "alchemy-state-" })

      const secret = yield* saveThenRead.pipe(inDirectory(directory))

      expect(secret).toBe("api-key-value")
      const stateFile = yield* fs.readFileString(path.join(directory, "state", scope.stack, scope.stage, "Worker.json"))
      expect(stateFile).not.toContain("api-key-value")
    }),
  ))
