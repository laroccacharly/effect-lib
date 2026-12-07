import { afterEach, beforeEach, expect, test } from "bun:test"
import { mkdtemp, readFile, rm } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { BunServices } from "@effect/platform-bun"
import { type CreatedResourceState, isResourceState, State } from "alchemy/State"
import { ConfigProvider, Effect, Redacted } from "effect"
import { encryptedState } from "../src/alchemy/index.ts"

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

let directory = ""

beforeEach(async () => {
  directory = await mkdtemp(join(tmpdir(), "alchemy-state-"))
})

afterEach(async () => {
  await rm(directory, { recursive: true, force: true })
})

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
const run = <A, E>(effect: Effect.Effect<A, E, State>) =>
  effect.pipe(
    Effect.provide(encryptedState),
    Effect.provideService(ConfigProvider.ConfigProvider, ConfigProvider.fromEnvRecord({ ALCHEMY_DIR: directory, ALCHEMY_STATE_PASSPHRASE: "passphrase" })),
    Effect.provide(BunServices.layer)
  )

const stateFile = async () => await readFile(join(directory, "state", scope.stack, scope.stage, "Worker.json"), "utf8")

test("encrypts the secrets it keeps under ALCHEMY_STATE_PASSPHRASE, and reads them back", async () => {
  expect(await Effect.runPromise(run(saveThenRead))).toBe("api-key-value")
  expect(await stateFile()).not.toContain("api-key-value")
})
