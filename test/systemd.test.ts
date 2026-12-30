import { expect, test } from "bun:test"
import { Array, Effect, FileSystem, Path } from "effect"
import { install, stableBun, unitPath } from "../src/systemd/index.ts"
import { execStart as serviceArgv, unitFile } from "../src/systemd/unit.ts"
import { isLive, runBun, runTest, spawnBun, waitForFile } from "./harness.ts"

const config = { name: "bot", description: "Bot", run: Effect.void } as const
const execStart = ["/opt/bun", "/repo/src/cli.ts", "service", "run"] as const

test("standalone services run the executable directly", () => {
  const argv = serviceArgv("/my dir/bot")
  expect(unitFile(config, argv)).toContain('ExecStart="/my dir/bot" service run\n')
})

test("source services run the CLI entrypoint through Bun", () => {
  expect(serviceArgv("/opt/bun", "/repo/src/cli.ts")).toEqual(execStart)
})

test("renders defaults", () => {
  expect(unitFile(config, execStart)).toBe(`[Unit]
Description=Bot

[Service]
ExecStart=/opt/bun /repo/src/cli.ts service run
Restart=on-failure
RestartSec=30
SuccessExitStatus=130

[Install]
WantedBy=default.target
`)
})

test("applies overrides and extra directives", () => {
  const unit = unitFile(
    {
      ...config,
      environment: { PATH: "/a:/b" },
      restart: "always",
      restartSec: 5,
      wantedBy: "graphical-session.target",
      extra: { unit: { After: "network-online.target" } },
    },
    execStart,
  )
  expect(unit).toContain('Environment="PATH=/a:/b"\n')
  expect(unit).toContain("Restart=always\nRestartSec=5\n")
  expect(unit).toContain("WantedBy=graphical-session.target\n")
  expect(unit).toContain("Description=Bot\nAfter=network-online.target\n")
})

test("escapes arguments systemd would split or expand", () => {
  const unit = unitFile({ ...config, environment: { NOTE: 'a "b" 50%' } }, [
    "/my dir/bun",
    "/repo/src/cli.ts",
    "100%",
    "$HOME",
    'say "hi"',
  ])
  expect(unit).toContain('ExecStart="/my dir/bun" /repo/src/cli.ts 100%% $$HOME "say \\"hi\\""\n')
  expect(unit).toContain('Environment="NOTE=a \\"b\\" 50%%"\n')
})

test("leaves out [Install] when it does not start at login", () => {
  expect(unitFile({ ...config, startAtLogin: false }, execStart)).toBe(`[Unit]
Description=Bot

[Service]
ExecStart=/opt/bun /repo/src/cli.ts service run
Restart=on-failure
RestartSec=30
SuccessExitStatus=130
`)
})

test("puts the unit in the user unit directory", () => {
  expect(unitPath({ ...config, unitDir: "/units" })).toBe("/units/bot.service")
})

// A temp root with a fake bun in each of `directories`, and a PATH made of `onPath` under it, so stableBun searches a PATH we control.
const fakeBuns = Effect.fn("systemd.test.fakeBuns")(function* (
  directories: ReadonlyArray<string>,
  onPath: ReadonlyArray<string>,
) {
  const fs = yield* FileSystem.FileSystem
  const path = yield* Path.Path
  const root = yield* fs.makeTempDirectoryScoped({ prefix: "stable-bun-" })
  yield* Effect.forEach(
    directories,
    (directory) =>
      fs
        .makeDirectory(path.join(root, directory), { recursive: true })
        .pipe(
          Effect.andThen(fs.writeFileString(path.join(root, directory, "bun"), "")),
          Effect.andThen(fs.chmod(path.join(root, directory, "bun"), 0o755)),
        ),
    { concurrency: 1, discard: true },
  )
  return {
    root,
    searchPath: Array.join(
      Array.map(onPath, (directory) => path.join(root, directory)),
      ":",
    ),
  }
})

test("stableBun skips versioned installs for the first bun that survives an upgrade", () =>
  runTest(
    Effect.gen(function* () {
      const path = yield* Path.Path
      const versioned = ["mise/installs/bun/1.4.2/bin", "mise/installs/bun/1/bin"]
      const { root, searchPath } = yield* fakeBuns(
        [...versioned, "mise/shims"],
        ["missing", ...versioned, "mise/shims"],
      )
      const bun = yield* stableBun(searchPath)
      expect(bun).toBe(path.join(root, "mise/shims/bun"))
    }),
  ))

test("stableBun fails when every bun on PATH is a versioned install", () =>
  runTest(
    Effect.gen(function* () {
      const { searchPath } = yield* fakeBuns(["Cellar/bun/1.4.2/bin"], ["Cellar/bun/1.4.2/bin"])
      const error = yield* Effect.flip(stableBun(searchPath))
      expect(error.message).toContain("no bun on PATH")
    }),
  ))

const fixtureCli = Bun.fileURLToPath(new URL("fixtures/service-cli.ts", import.meta.url))

test("install refuses a tailscalePort without a server port", () =>
  runTest(
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem
      const path = yield* Path.Path
      const unitDir = yield* fs.makeTempDirectoryScoped({ prefix: "units-" })
      const error = yield* Effect.flip(install({ ...config, unitDir, tailscalePort: 8443 }))
      expect(error.message).toBe("tailscalePort needs port, the server port it publishes")
      const written = yield* fs.exists(path.join(unitDir, "bot.service"))
      expect(written).toBe(false)
    }),
  ))

test("service run runs the config's Effect in the foreground", () =>
  runTest(
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem
      const path = yield* Path.Path
      const directory = yield* fs.makeTempDirectoryScoped()
      const markerPath = path.join(directory, "foreground-marker")
      const child = yield* spawnBun([fixtureCli, "service", "run"], { MARKER_PATH: markerPath })
      const ran = yield* waitForFile(markerPath, "5 seconds")
      expect(ran).toBe(true)
      const marker = yield* fs.readFileString(markerPath)
      expect(marker).toBe(`ran ${child.pid}`)
    }),
  ))

// Installs a real user unit, which systemd starts by re-entering the fixture CLI: LIVE=1 bun test systemd
test.skipIf(!isLive)("live: systemd runs the Effect through bun <Bun.main> service run", () =>
  runTest(
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem
      const path = yield* Path.Path
      const liveName = `effect-lib-live-${process.pid}`
      const directory = yield* fs.makeTempDirectoryScoped()
      const liveMarker = path.join(directory, "live-marker")
      const fixture = (...args: string[]) =>
        runBun([fixtureCli, "service", ...args], { SERVICE_NAME: liveName, MARKER_PATH: liveMarker })
      const unit = unitPath({ ...config, name: liveName })
      yield* Effect.addFinalizer(() => fixture("uninstall").pipe(Effect.ignore))

      const installed = yield* fixture("install")
      expect(installed.stderr).not.toContain("Error")
      expect(Number(installed.code)).toBe(0)
      const text = yield* fs.readFileString(unit)
      expect(text).toContain(` ${fixtureCli} service run\n`)
      expect(text).toContain(`Environment="MARKER_PATH=${liveMarker}"\n`)
      const ran = yield* waitForFile(liveMarker, "10 seconds")
      expect(ran).toBe(true)

      yield* fixture("uninstall")
      const kept = yield* fs.exists(unit)
      expect(kept).toBe(false)
    }),
  ),
)
