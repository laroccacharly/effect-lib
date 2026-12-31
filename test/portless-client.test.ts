import { expect, test } from "bun:test"
import { ConfigProvider, Effect, FileSystem, Option, Result } from "effect"
import * as Portless from "../src/portless/index.ts"
import * as PortlessClient from "../src/portless/client.ts"
import * as PortlessTesting from "../src/portless/testing.ts"
import { readServiceUrl } from "../src/portless/url.ts"
import { runTest } from "./harness.ts"

// A test registry in a fresh directory.
const freshRegistry = FileSystem.FileSystem.use((fs) =>
  fs.makeTempDirectoryScoped({ prefix: "portless-client-" }),
).pipe(Effect.map(PortlessTesting.testRegistry))

// Discovers `name` with this environment instead of the process's.
const discoverWith = (env: Record<string, string>, name: string, options?: PortlessClient.DiscoverOptions) =>
  PortlessClient.discover(name, options).pipe(
    Effect.provideService(ConfigProvider.ConfigProvider, ConfigProvider.fromUnknown(env)),
    Effect.result,
  )

test("readServiceUrl reads the trimmed URL file, lets the override variable win, and is null when nothing names a URL", () =>
  runTest(
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem
      const registry = yield* freshRegistry
      const directory = registry.directory
      const read = (name: string) => readServiceUrl(name, { directory })
      expect(read("widget")).toBeNull()

      yield* registry.fakeService("widget", "http://127.0.0.1:4318")
      expect(read("widget")).toBe("http://127.0.0.1:4318")

      yield* fs.writeFileString(registry.urlPath("blank"), " \n")
      expect(read("blank")).toBeNull()

      // readServiceUrl reads the process's environment itself, so the override is set there.
      yield* Effect.acquireRelease(
        // oxlint-disable-next-line effecttsgo/process-env-in-effect -- the plain reader takes the override from the real environment
        Effect.sync(() => (process.env["PORTLESS_TEST_URL"] = "http://127.0.0.1:9999")),
        // oxlint-disable-next-line effecttsgo/process-env-in-effect -- restores it
        () => Effect.sync(() => delete process.env["PORTLESS_TEST_URL"]),
      )
      expect(readServiceUrl("widget", { directory, overrideEnv: "PORTLESS_TEST_URL" })).toBe("http://127.0.0.1:9999")
    }),
  ))

test("discover follows $PORTLESS_DIR through Config, prefers a non-empty override, and fails with ServiceNotRunning", () =>
  runTest(
    Effect.gen(function* () {
      const registry = yield* freshRegistry
      const env = { PORTLESS_DIR: registry.directory }

      const missing = yield* discoverWith(env, "widget")
      expect(Result.isFailure(missing)).toBe(true)
      if (Result.isFailure(missing)) {
        expect(missing.failure._tag).toBe("ServiceNotRunning")
        expect(missing.failure.message).toBe(`widget is not running: no URL in ${registry.urlPath("widget")}`)
      }

      yield* registry.fakeService("widget", "http://127.0.0.1:4318")
      const fromFile = yield* discoverWith(env, "widget")
      expect(fromFile).toMatchObject({ success: "http://127.0.0.1:4318" })
      const emptyOverride = yield* discoverWith({ ...env, WIDGET_URL: "" }, "widget", { overrideEnv: "WIDGET_URL" })
      expect(emptyOverride).toMatchObject({ success: "http://127.0.0.1:4318" })
      const override = yield* discoverWith({ ...env, WIDGET_URL: "http://127.0.0.1:1" }, "widget", {
        overrideEnv: "WIDGET_URL",
      })
      expect(override).toMatchObject({ success: "http://127.0.0.1:1" })
    }),
  ))

test("testRegistry waits for a service registered in its directories, and gives up after its timeout", () =>
  runTest(
    Effect.gen(function* () {
      const registry = yield* freshRegistry
      expect(registry.env).toEqual({ PORTLESS_DIR: registry.directory })

      const registered = yield* Effect.gen(function* () {
        const portless = yield* Portless.Registry
        yield* portless.register("widget", "http://127.0.0.1:4318/").pipe(Effect.delay("50 millis"), Effect.forkScoped)
        const url = yield* registry.waitForService("widget")
        const looked = yield* portless.lookup("widget")
        return { url, looked }
      }).pipe(Effect.scoped, Effect.provide(registry.layer))
      expect(registered).toEqual({ url: "http://127.0.0.1:4318", looked: Option.some("http://127.0.0.1:4318") })

      const late = yield* Effect.flip(registry.waitForService("other", "60 millis"))
      expect(late._tag).toBe("ServiceNotRunning")
    }),
  ))
