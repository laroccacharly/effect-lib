import { afterAll, expect, test } from "bun:test"
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { dirname, join } from "node:path"
import { BunServices } from "@effect/platform-bun"
import { Effect } from "effect"
import { install, stableBun, unitPath } from "../src/systemd/index.ts"
import { unitFile } from "../src/systemd/unit.ts"

const config = { name: "bot", description: "Bot" } as const
const execStart = ["/opt/bun", "/repo/src/cli.ts", "service", "run"] as const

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
    execStart
  )
  expect(unit).toContain('Environment="PATH=/a:/b"\n')
  expect(unit).toContain("Restart=always\nRestartSec=5\n")
  expect(unit).toContain("WantedBy=graphical-session.target\n")
  expect(unit).toContain("Description=Bot\nAfter=network-online.target\n")
})

test("escapes arguments systemd would split or expand", () => {
  const unit = unitFile({ ...config, environment: { NOTE: 'a "b" 50%' } }, ["/my dir/bun", "/repo/src/cli.ts", "100%", "$HOME", 'say "hi"'])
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

// A fake bun at each path under a temp root, so stableBun searches a PATH we control.
const root = mkdtempSync(join(tmpdir(), "stable-bun-"))
afterAll(() => rmSync(root, { recursive: true, force: true }))
const fakeBun = (...directories: string[]) => {
  for (const directory of directories) {
    const path = join(root, directory, "bun")
    mkdirSync(dirname(path), { recursive: true })
    writeFileSync(path, "")
    chmodSync(path, 0o755)
  }
  return (...onPath: string[]) => onPath.map((directory) => join(root, directory)).join(":")
}
const resolve = (searchPath: string) => Effect.runPromise(stableBun(searchPath).pipe(Effect.provide(BunServices.layer)))

test("stableBun skips versioned installs for the first bun that survives an upgrade", async () => {
  const path = fakeBun("mise/installs/bun/1.4.2/bin", "mise/installs/bun/1/bin", "mise/shims")
  expect(await resolve(path("missing", "mise/installs/bun/1.4.2/bin", "mise/installs/bun/1/bin", "mise/shims"))).toBe(join(root, "mise/shims/bun"))
})

test("stableBun fails when every bun on PATH is a versioned install", async () => {
  const path = fakeBun("Cellar/bun/1.4.2/bin")
  const error = await Effect.runPromise(stableBun(path("Cellar/bun/1.4.2/bin")).pipe(Effect.flip, Effect.provide(BunServices.layer)))
  expect(error.message).toContain("no bun on PATH")
})

const fixtureCli = join(import.meta.dir, "fixtures", "service-cli.ts")

const waitForFile = async (path: string, timeoutMs: number) => {
  const deadline = Date.now() + timeoutMs
  while (!existsSync(path) && Date.now() < deadline) {
    await Bun.sleep(50)
  }
  return existsSync(path)
}

test("install refuses both run and the deprecated script", async () => {
  const unitDir = mkdtempSync(join(root, "units-"))
  const both = install({ ...config, unitDir, run: Effect.void, script: "/repo/src/cli.ts" })
  const error = await Effect.runPromise(both.pipe(Effect.flip, Effect.provide(BunServices.layer)))
  expect(error.message).toBe("pass run or the deprecated script, not both")
  expect(existsSync(join(unitDir, "bot.service"))).toBe(false)
})

test("service run runs the config's Effect in the foreground", async () => {
  const markerPath = join(root, "foreground-marker")
  const child = Bun.spawn(["bun", fixtureCli, "service", "run"], { env: { ...process.env, MARKER_PATH: markerPath }, stdout: "ignore", stderr: "inherit" })
  const ran = await waitForFile(markerPath, 5000)
  child.kill()
  expect(ran).toBe(true)
  expect(readFileSync(markerPath, "utf8")).toBe(`ran ${child.pid}`)
})

// Installs a real user unit, which systemd starts by re-entering the fixture CLI: LIVE=1 bun test systemd
const live = process.env["LIVE"] === "1"
const liveName = `effect-lib-live-${process.pid}`
const liveMarker = join(root, "live-marker")
const fixture = (...args: string[]) =>
  Bun.spawnSync(["bun", fixtureCli, "service", ...args], { env: { ...process.env, SERVICE_NAME: liveName, MARKER_PATH: liveMarker }, stderr: "pipe" })

test.skipIf(!live)("live: systemd runs the Effect through bun <Bun.main> service run", async () => {
  try {
    const installed = fixture("install")
    expect(installed.stderr.toString()).not.toContain("Error")
    expect(installed.exitCode).toBe(0)
    const unit = readFileSync(unitPath({ name: liveName, description: "" }), "utf8")
    expect(unit).toContain(` ${fixtureCli} service run\n`)
    expect(unit).toContain(`Environment="MARKER_PATH=${liveMarker}"\n`)
    expect(await waitForFile(liveMarker, 10_000)).toBe(true)
  } finally {
    fixture("uninstall")
  }
  expect(existsSync(unitPath({ name: liveName, description: "" }))).toBe(false)
})
