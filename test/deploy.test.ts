import { afterAll, afterEach, beforeEach, expect, test } from "bun:test"
import { BunServices } from "@effect/platform-bun"
import { Array, ConfigProvider, Effect, FileSystem, Option, Record, Schema, type Scope, String } from "effect"
import { Command } from "effect/cli"
import { layer, memoryKeyring, secret } from "../src/credentials/index.ts"
import {
  type AppSecret,
  Cloudflare,
  commitVersion,
  type DeployOptions,
  make,
  type Settings,
  workerVersion,
} from "../src/deploy/index.ts"
import { runTest, type TestServices } from "./harness.ts"

const EmailAuthSecret = secret("EMAIL_AUTH_SECRET")
const PushToken = secret("PUSH_TOKEN", { optional: true })
const DeploySettings = Schema.Struct({ PUBLIC_URL: Schema.optionalKey(Schema.String) })
const workerHealth = Cloudflare.workerHealth("DEMO_URL")
const workerSecrets = (...secrets: ReadonlyArray<AppSecret>) => [...Cloudflare.deploySecrets(), ...secrets]

test("rejects removed deploy options instead of silently skipping secrets or verification", () => {
  const legacy = { app: "demo", secrets: [], credentials: [], url: "DEMO_URL", cloudflare: false }
  expect(() => make(legacy)).toThrow(
    "Removed deploy options: url, credentials, cloudflare. Use secrets and verification instead",
  )
  const legacyVerification = { app: "demo", secrets: [], verification: { credentials: [], wait: () => Effect.void } }
  expect(() => make(legacyVerification)).toThrow("Removed verification option: credentials. Use secrets instead.")
})

// The deployed Worker: /health answers `served`, or a 503 when it is none.
let served = Option.none<string>()
let healthChecks = 0
const worker = Bun.serve({
  port: 0,
  routes: {
    "/health": () => {
      healthChecks++
      if (Option.isNone(served)) {
        return new Response("starting", { status: 503 })
      }
      return Response.json({ status: "ok", version: served.value })
    },
  },
})

afterAll(() => worker.stop(true))

const stored = {
  WORKER_CLOUDFLARE_API_TOKEN: "worker-token",
  CLOUDFLARE_ACCOUNT_ID: "account",
  ALCHEMY_STATE_PASSPHRASE: "state-passphrase",
  DEMO_URL: worker.url.origin,
}

// A project whose node_modules/.bin/alchemy records its arguments and environment instead of deploying.
const fakeAlchemy = `#!/bin/sh
printf '%s\\n' "$@" > alchemy-args
env > alchemy-env
exit \${FAKE_ALCHEMY_EXIT:-0}
`

// deploy reads the shell's environment and runs in the current directory, as `bun run deploy` does; tests set both.
const originalDirectory = process.cwd()
// oxlint-disable-next-line effecttsgo/process-env -- the shell environment deploy reads, restored after each test
const originalEnv = { ...process.env }

// Exports `name` in the shell deploy reads, until the test ends.
const exportInShell = (name: string, value: string) => {
  // oxlint-disable-next-line effecttsgo/process-env -- the shell environment deploy reads
  process.env[name] = value
}

let project = ""

const inProject = (name: string) => `${project}/${name}`

const git = (...args: ReadonlyArray<string>) =>
  Bun.spawnSync(["git", "-c", "user.name=test", "-c", "user.email=test@example.com", ...args], { cwd: project })

// Read when it runs, since each test has its own project.
const projectVersion = Effect.sync(() => project).pipe(Effect.flatMap((directory) => commitVersion(directory)))

// A git checkout with one commit and the fake alchemy.
const makeProject = Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem
  project = yield* fs.makeTempDirectory({ prefix: "deploy-" })
  yield* fs.writeFileString(inProject("worker.ts"), "export default {}\n")
  git("init", "-q")
  git("add", "worker.ts")
  git("commit", "-qm", "first")
  yield* fs.makeDirectory(inProject("node_modules/.bin"), { recursive: true })
  yield* fs.writeFileString(inProject("node_modules/.bin/alchemy"), fakeAlchemy)
  yield* fs.chmod(inProject("node_modules/.bin/alchemy"), 0o755)
  process.chdir(project)
  exportInShell("XDG_CONFIG_HOME", inProject("config"))
  const version = yield* projectVersion
  served = Option.some(version)
  healthChecks = 0
})

beforeEach(() => runTest(makeProject))

afterEach(() => {
  process.chdir(originalDirectory)
  // oxlint-disable-next-line effecttsgo/process-env -- restores the shell environment deploy reads
  process.env = { ...originalEnv }
  return runTest(FileSystem.FileSystem.use((fs) => fs.remove(project, { recursive: true, force: true })))
})

// `bun run deploy <args>` with `env` as the secrets' environment and `keyring` in the keyring, never the real ones.
const deploy = <S extends Settings>(
  options: DeployOptions<S>,
  args: ReadonlyArray<string>,
  env: Record<string, string> = {},
  keyring: Record<string, string> = stored,
) =>
  Command.runWith(make(options).command, { version: "0.0.0" })(args).pipe(
    Effect.provide(layer(memoryKeyring(keyring))),
    Effect.provideService(ConfigProvider.ConfigProvider, ConfigProvider.fromEnvRecord(env)),
    Effect.provide(BunServices.layer),
  )

// What a failed deploy says.
const deployFailure = <S extends Settings>(...args: Parameters<typeof deploy<S>>) =>
  deploy(...args).pipe(
    Effect.flip,
    Effect.map((error) => error.message),
  )

const run = <A, E>(body: Effect.Effect<A, E, TestServices | Scope.Scope>) => runTest(body)

// A file of `NAME=value` lines the fakes wrote, by name.
const readEnvFile = (name: string) =>
  FileSystem.FileSystem.use((fs) => fs.readFileString(inProject(name))).pipe(
    Effect.map((text) =>
      Record.fromEntries(
        Array.map(String.split(String.trim(text), "\n"), (line): readonly [string, string] => {
          const [key, value = ""] = String.split(line, /=(.*)/su)
          return [key, value]
        }),
      ),
    ),
  )

const alchemyArgs = FileSystem.FileSystem.use((fs) => fs.readFileString(inProject("alchemy-args"))).pipe(
  Effect.map((text) => String.split(String.trim(text), "\n")),
)

const exists = (name: string) => FileSystem.FileSystem.use((fs) => fs.exists(inProject(name)))

// The Worker serves `version` after `delay`, as a deploy rolling out would.
const serveLater = (delay: number, version: Option.Option<string>) =>
  Effect.forkChild(Effect.sleep(delay).pipe(Effect.andThen(Effect.sync(() => (served = version)))))

const recordBuildEnv = ["sh", "-c", 'env > "$0"', "build-env"] as const

test("builds with the settings but no secret, then deploys with the keyring's token, the secrets and the settings", () =>
  run(
    Effect.gen(function* () {
      const options = {
        app: "demo",
        secrets: workerSecrets(EmailAuthSecret, PushToken),
        verification: workerHealth,
        settings: DeploySettings,
        build: recordBuildEnv,
        stage: "prod",
      }
      yield* deploy(options, ["config", "set", "PUBLIC_URL", "https://demo.example.com"])
      exportInShell("CLOUDFLARE_API_TOKEN", "shell-token")
      yield* deploy(options, [], { EMAIL_AUTH_SECRET: "signing-secret" })

      const built = yield* readEnvFile("build-env")
      expect(built["PUBLIC_URL"]).toBe("https://demo.example.com")
      expect(built["CLOUDFLARE_API_TOKEN"]).toBeUndefined()
      expect(built["EMAIL_AUTH_SECRET"]).toBeUndefined()
      expect(built["ALCHEMY_STATE_PASSPHRASE"]).toBeUndefined()
      expect(built["DEMO_URL"]).toBe(worker.url.origin)
      expect(built["CLOUDFLARE_ACCOUNT_ID"]).toBe("account")

      const args = yield* alchemyArgs
      expect(args).toEqual(["deploy", "--yes", "--stage", "prod"])
      const deployed = yield* readEnvFile("alchemy-env")
      const version = yield* projectVersion
      expect(deployed["CLOUDFLARE_API_TOKEN"]).toBe("worker-token")
      expect(deployed["CLOUDFLARE_ACCOUNT_ID"]).toBe("account")
      expect(deployed["EMAIL_AUTH_SECRET"]).toBe("signing-secret")
      expect(deployed["ALCHEMY_STATE_PASSPHRASE"]).toBe("state-passphrase")
      expect(deployed["PUSH_TOKEN"]).toBeUndefined()
      expect(deployed["PUBLIC_URL"]).toBe("https://demo.example.com")
      expect(deployed["DEMO_URL"]).toBe(worker.url.origin)
      expect(deployed["DEPLOY_VERSION"]).toBe(version)
    }),
  ))

test("the deployed version is the commit, -dirty with uncommitted changes", () =>
  run(
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem
      const commit = String.trim(git("rev-parse", "--short", "HEAD").stdout.toString())
      const clean = yield* projectVersion
      expect(clean).toBe(commit)
      yield* fs.writeFileString(inProject("worker.ts"), "export default { changed: true }\n")
      served = Option.some(`${commit}-dirty`)
      yield* deploy({ app: "demo", secrets: workerSecrets(), verification: workerHealth }, [])
      const deployed = yield* readEnvFile("alchemy-env")
      expect(deployed["DEPLOY_VERSION"]).toBe(`${commit}-dirty`)
    }),
  ))

test("a Worker's version is DEPLOY_VERSION, the commit where it is unset", () =>
  run(
    Effect.gen(function* () {
      const versionWith = (env: Record<string, string>) =>
        workerVersion(project).pipe(
          Effect.provideService(ConfigProvider.ConfigProvider, ConfigProvider.fromUnknown(env)),
        )
      const set = yield* versionWith({ DEPLOY_VERSION: "abc1234" })
      expect(set).toBe("abc1234")
      const unset = yield* versionWith({})
      const commit = yield* projectVersion
      expect(unset).toBe(commit)
    }),
  ))

test("deploy waits until /health answers the version just deployed", () =>
  run(
    Effect.gen(function* () {
      const deployed = served
      served = Option.none()
      yield* serveLater(200, Option.some("0000000"))
      yield* serveLater(600, deployed)
      yield* deploy({ app: "demo", secrets: workerSecrets(), verification: workerHealth }, [])
      expect(healthChecks).toBeGreaterThan(1)
    }),
  ))

test(
  "deploy fails when /health still answers another version after 10 seconds",
  () =>
    run(
      Effect.gen(function* () {
        served = Option.some("04a40f3")
        const error = yield* deployFailure({ app: "demo", secrets: workerSecrets(), verification: workerHealth }, [])
        const version = yield* projectVersion
        expect(error).toContain(`${worker.url.origin}/health still answers 04a40f3, not ${version}`)
      }),
    ),
  15_000,
)

test("check waits for /health to answer this checkout's version, with only the url and no alchemy", () =>
  run(
    Effect.gen(function* () {
      const deployedVersion = yield* projectVersion
      served = Option.none()
      yield* serveLater(300, Option.some(deployedVersion))
      yield* deploy(
        { app: "demo", secrets: workerSecrets(EmailAuthSecret), verification: workerHealth, build: recordBuildEnv },
        ["check"],
        {},
        { DEMO_URL: worker.url.origin },
      )
      expect(healthChecks).toBeGreaterThan(1)
      const outputs = yield* Effect.all([exists("build-env"), exists("alchemy-args")], { concurrency: 1 })
      expect(outputs).toEqual([false, false])
    }),
  ))

test("a url that is no https origin fails before building", () =>
  run(
    Effect.gen(function* () {
      const error = yield* deployFailure(
        { app: "demo", secrets: workerSecrets(), verification: workerHealth, build: recordBuildEnv },
        [],
        {},
        { ...stored, DEMO_URL: "http://demo.example.com" },
      )
      expect(error).toContain("DEMO_URL")
      const built = yield* exists("build-env")
      expect(built).toBe(false)
    }),
  ))

test("a checkout outside git fails before building", () =>
  run(
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem
      yield* fs.remove(inProject(".git"), { recursive: true })
      const error = yield* deployFailure(
        { app: "demo", secrets: workerSecrets(), verification: workerHealth, build: recordBuildEnv },
        [],
      )
      expect(error).toContain("git describe failed")
      const built = yield* exists("build-env")
      expect(built).toBe(false)
    }),
  ))

test("an app can deploy with another token, such as CLOUDFLARE_API_TOKEN", () =>
  run(
    Effect.gen(function* () {
      yield* deploy(
        { app: "demo", secrets: Cloudflare.deploySecrets("CLOUDFLARE_API_TOKEN"), verification: workerHealth },
        [],
        {},
        { ...stored, CLOUDFLARE_API_TOKEN: "app-token" },
      )
      const deployed = yield* readEnvFile("alchemy-env")
      expect(deployed["CLOUDFLARE_API_TOKEN"]).toBe("app-token")
    }),
  ))

test("does not inherit an optional credential's alias when its source is absent", () =>
  run(
    Effect.gen(function* () {
      exportInShell("NUMBER_ALIAS", "not a number")
      const optionalNumber = secret("OPTIONAL_NUMBER", {
        optional: true,
        schema: Schema.String.check(Schema.isPattern(/^\d+$/u)),
        sensitive: false,
        exportAs: "NUMBER_ALIAS",
      })
      yield* deploy({ app: "demo", secrets: [optionalNumber], build: recordBuildEnv }, [])
      const deployed = yield* readEnvFile("alchemy-env")
      expect(deployed["NUMBER_ALIAS"]).toBeUndefined()
      const built = yield* readEnvFile("build-env")
      expect(built["NUMBER_ALIAS"]).toBeUndefined()
    }),
  ))

test("rejects conflicting source and destination definitions before exposing auth commands", () => {
  const publicEmail = secret("EMAIL_AUTH_SECRET", { sensitive: false })
  const verification = { secrets: [publicEmail], wait: () => Effect.void }
  expect(() => make({ app: "demo", secrets: [EmailAuthSecret], verification })).toThrow(
    "Conflicting definitions for deploy secret EMAIL_AUTH_SECRET",
  )
  const pushAsEmail = secret("PUSH_TOKEN", { optional: true, exportAs: "EMAIL_AUTH_SECRET" })
  expect(() => make({ app: "demo", secrets: [EmailAuthSecret, pushAsEmail] })).toThrow(
    "Multiple deploy secrets export as EMAIL_AUTH_SECRET",
  )
})

test("the build never sees a sensitive secret, even one exported in the shell", () =>
  run(
    Effect.gen(function* () {
      exportInShell("EMAIL_AUTH_SECRET", "shell-secret")
      exportInShell("WORKER_CLOUDFLARE_API_TOKEN", "shell-worker-token")
      yield* deploy(
        { app: "demo", secrets: workerSecrets(EmailAuthSecret), verification: workerHealth, build: recordBuildEnv },
        [],
        { EMAIL_AUTH_SECRET: "shell-secret" },
      )
      const built = yield* readEnvFile("build-env")
      expect(built["EMAIL_AUTH_SECRET"]).toBeUndefined()
      expect(built["WORKER_CLOUDFLARE_API_TOKEN"]).toBeUndefined()
      const deployed = yield* readEnvFile("alchemy-env")
      expect(deployed["EMAIL_AUTH_SECRET"]).toBe("shell-secret")
    }),
  ))

test("a variable in the shell wins over the saved setting", () =>
  run(
    Effect.gen(function* () {
      const options = { app: "demo", secrets: workerSecrets(), verification: workerHealth, settings: DeploySettings }
      yield* deploy(options, ["config", "set", "PUBLIC_URL", "https://saved.example.com"])
      exportInShell("PUBLIC_URL", "https://shell.example.com")
      yield* deploy(options, [])
      const deployed = yield* readEnvFile("alchemy-env")
      expect(deployed["PUBLIC_URL"]).toBe("https://shell.example.com")
    }),
  ))

test("a missing secret fails before building", () =>
  run(
    Effect.gen(function* () {
      const error = yield* deployFailure(
        { app: "demo", secrets: workerSecrets(EmailAuthSecret), verification: workerHealth, build: recordBuildEnv },
        [],
      )
      expect(error).toContain("EMAIL_AUTH_SECRET")
      const outputs = yield* Effect.all([exists("build-env"), exists("alchemy-args")], { concurrency: 1 })
      expect(outputs).toEqual([false, false])
    }),
  ))

const recordPreflightEnv = ["sh", "-c", 'env > "$0"', "preflight-env"] as const

test("preflight checks run first, without secrets, then build and deploy", () =>
  run(
    Effect.gen(function* () {
      yield* deploy(
        {
          app: "demo",
          secrets: workerSecrets(EmailAuthSecret),
          verification: workerHealth,
          preflight: [recordPreflightEnv, ["true"]],
          build: recordBuildEnv,
        },
        [],
        { EMAIL_AUTH_SECRET: "shell-secret" },
      )
      const checked = yield* readEnvFile("preflight-env")
      expect(checked["EMAIL_AUTH_SECRET"]).toBeUndefined()
      expect(checked["WORKER_CLOUDFLARE_API_TOKEN"]).toBeUndefined()
      const built = yield* exists("build-env")
      expect(built).toBe(true)
      const args = yield* alchemyArgs
      expect(args).toEqual(["deploy", "--yes"])
    }),
  ))

test("a failing preflight check stops the deploy before the secrets, the build and alchemy", () =>
  run(
    Effect.gen(function* () {
      const error = yield* deployFailure(
        {
          app: "demo",
          secrets: workerSecrets(EmailAuthSecret),
          verification: workerHealth,
          preflight: [["false"], recordPreflightEnv],
          build: recordBuildEnv,
        },
        ["plan"],
        {},
        {},
      )
      expect(error).toContain("false exited with 1")
      const outputs = yield* Effect.all([exists("preflight-env"), exists("build-env"), exists("alchemy-args")], {
        concurrency: 1,
      })
      expect(outputs).toEqual([false, false, false])
    }),
  ))

test("plan --adopt runs alchemy plan with the version, with no build when none is wired, and never asks /health", () =>
  run(
    Effect.gen(function* () {
      yield* deploy({ app: "demo", secrets: workerSecrets(), verification: workerHealth }, ["plan", "--adopt"])
      const args = yield* alchemyArgs
      expect(args).toEqual(["plan", "--adopt"])
      const deployed = yield* readEnvFile("alchemy-env")
      const version = yield* projectVersion
      expect(deployed["DEPLOY_VERSION"]).toBe(version)
      expect(healthChecks).toBe(0)
    }),
  ))

test("destroy leaves alchemy to ask before deleting", () =>
  run(
    Effect.gen(function* () {
      yield* deploy({ app: "demo", secrets: workerSecrets(), verification: workerHealth, build: recordBuildEnv }, [
        "destroy",
      ])
      const args = yield* alchemyArgs
      expect(args).toEqual(["destroy"])
      const built = yield* exists("build-env")
      expect(built).toBe(false)
      expect(healthChecks).toBe(0)
    }),
  ))

test("an app off Cloudflare, without a url, deploys with its own secrets only and waits for no /health", () =>
  run(
    Effect.gen(function* () {
      const ProjectId = secret("PROJECT_ID", { sensitive: false })
      const options = { app: "demo", secrets: [ProjectId, EmailAuthSecret], build: recordBuildEnv }
      served = Option.none()
      exportInShell("CLOUDFLARE_API_TOKEN", "ambient-token")
      yield* deploy(options, [], { EMAIL_AUTH_SECRET: "signing-secret" }, { PROJECT_ID: "project" })

      const built = yield* readEnvFile("build-env")
      expect(built["CLOUDFLARE_API_TOKEN"]).toBeUndefined()
      expect(built["PROJECT_ID"]).toBe("project")
      expect(built["EMAIL_AUTH_SECRET"]).toBeUndefined()
      const deployed = yield* readEnvFile("alchemy-env")
      const version = yield* projectVersion
      expect(deployed["PROJECT_ID"]).toBe("project")
      expect(deployed["EMAIL_AUTH_SECRET"]).toBe("signing-secret")
      expect(deployed["CLOUDFLARE_API_TOKEN"]).toBeUndefined()
      expect(deployed["CLOUDFLARE_ACCOUNT_ID"]).toBeUndefined()
      expect(deployed["DEPLOY_VERSION"]).toBe(version)
      expect(healthChecks).toBe(0)
    }),
  ))

test("alchemy exiting with an error fails the deploy", () =>
  run(
    Effect.gen(function* () {
      exportInShell("FAKE_ALCHEMY_EXIT", "3")
      const error = yield* deployFailure({ app: "demo", secrets: workerSecrets(), verification: workerHealth }, [])
      expect(error).toContain("bunx alchemy deploy --yes exited with 3")
      expect(healthChecks).toBe(0)
    }),
  ))
