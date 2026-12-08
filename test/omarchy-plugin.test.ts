import { afterAll, beforeEach, expect, test } from "bun:test"
import { Config, Effect, FileSystem, Logger, Option, Path, Schema, type Scope, String as Str } from "effect"
import * as OmarchyPlugin from "../src/omarchy-plugin/index.ts"
import { runTest, type TestServices } from "./harness.ts"

// Fake `omarchy` and `omarchy-shell` on PATH: the shell discovers whatever the plugins dir links to,
// and an id is enabled while $STATE/<id> exists.
const OMARCHY_SHELL = `#!/bin/sh
case "$2" in
  ping) echo ok ;;
  listPlugins)
    sep=""; printf '['
    for path in "$PLUGINS"/*; do
      [ -e "$path" ] || continue
      id=$(basename "$path"); enabled=false; [ -e "$STATE/$id" ] && enabled=true
      printf '%s{"id":"%s","enabled":%s}' "$sep" "$id" "$enabled"; sep=","
    done
    echo ']' ;;
esac
`

const OMARCHY = `#!/bin/sh
echo "$*" >> "$STATE/calls"
case "$1 $2" in
  "plugin enable") touch "$STATE/$3" ;;
  "plugin disable") rm -f "$STATE/$3" ;;
esac
`

// The fixture every test shares: fake binaries, the plugins dir, the shell's state and a checkout, under one temp directory.
const setUp = Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem
  const path = yield* Path.Path
  const temp = yield* fs.makeTempDirectory({ prefix: "omarchy-plugin-" })
  const bin = path.join(temp, "bin")
  const checkout = path.join(temp, "checkout")
  yield* fs.makeDirectory(bin)
  yield* fs.makeDirectory(checkout)
  const manifest = yield* Schema.encodeEffect(Schema.fromJsonString(Schema.Struct({ id: Schema.String, name: Schema.String })))({ id: "widget", name: "Widget" })
  yield* fs.writeFileString(path.join(checkout, "manifest.json"), manifest)
  for (const [name, script] of [["omarchy", OMARCHY], ["omarchy-shell", OMARCHY_SHELL]] as const) {
    yield* fs.writeFileString(path.join(bin, name), script)
    yield* fs.chmod(path.join(bin, name), 0o755)
  }
  const inheritedPath = yield* Config.String("PATH").pipe(Config.withDefault(""))
  return { temp, bin, checkout, inheritedPath, state: path.join(temp, "state"), pluginsDir: path.join(temp, "plugins") }
})

const { temp, bin, checkout, inheritedPath, state, pluginsDir } = await runTest(setUp)
const config = { root: checkout, pluginsDir }
const link = `${pluginsDir}/widget`

// The library runs omarchy and omarchy-shell as child processes, which inherit this process's environment.
// oxlint-disable-next-line effecttsgo/process-env -- puts the fakes first on the PATH those children see
process.env["PATH"] = `${bin}:${inheritedPath}`
// oxlint-disable-next-line effecttsgo/process-env -- where the fake shell looks for plugins
process.env["PLUGINS"] = pluginsDir
// oxlint-disable-next-line effecttsgo/process-env -- where the fakes keep what is enabled
process.env["STATE"] = state

const inTemp = <A, E>(effect: (fs: FileSystem.FileSystem) => Effect.Effect<A, E>) => runTest(FileSystem.FileSystem.use(effect))

beforeEach(() =>
  inTemp((fs) =>
    fs.remove(pluginsDir, { recursive: true, force: true }).pipe(
      Effect.andThen(fs.remove(state, { recursive: true, force: true })),
      Effect.andThen(fs.makeDirectory(state))
    )
  )
)
afterAll(() => inTemp((fs) => fs.remove(temp, { recursive: true, force: true })))

// Without the library's log lines in the test output.
const run = <A, E>(body: Effect.Effect<A, E, TestServices | Scope.Scope>) => runTest(body.pipe(Effect.provide(Logger.layer([]))))

const calls = FileSystem.FileSystem.use((fs) => fs.readFileString(`${state}/calls`)).pipe(Effect.map((text) => Str.split(Str.trim(text), "\n")))

const isSymbolicLink = (path: string) => FileSystem.FileSystem.use((fs) => fs.lstat(path)).pipe(Effect.map((info) => info.type === "SymbolicLink"))

const exists = (path: string) => FileSystem.FileSystem.use((fs) => fs.exists(path))

test("install links and enables the checkout, then does nothing the second time", () =>
  run(
    Effect.gen(function* () {
      const first = yield* OmarchyPlugin.install(config, Option.some("right"))
      expect(first).toMatchObject({ linked: true, enabled: true, removedStale: [] })
      const linked = yield* isSymbolicLink(link)
      expect(linked).toBe(true)
      const made = yield* calls
      expect(made).toContain("plugin enable widget --section right")

      const second = yield* OmarchyPlugin.install(config)
      expect(second).toMatchObject({ linked: false, enabled: false })
    })
  ))

test("install replaces a link left under an old id", () =>
  run(
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem
      const old = `${pluginsDir}/old-widget`
      yield* fs.makeDirectory(pluginsDir)
      yield* fs.symlink(checkout, old)
      yield* fs.writeFileString(`${state}/old-widget`, "")

      const result = yield* OmarchyPlugin.install(config)
      expect(result.removedStale).toEqual([{ id: "old-widget", path: old, disabled: true }])
      const kept = yield* exists(old)
      expect(kept).toBe(false)
      const made = yield* calls
      expect(made).toContain("plugin disable old-widget")
    })
  ))

test("install refuses to replace something that is not its link", () =>
  run(
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem
      yield* fs.makeDirectory(link, { recursive: true })
      const error = yield* Effect.flip(OmarchyPlugin.install(config))
      expect(error.message).toContain("already exists and is not a link")
    })
  ))

test("uninstall disables and unlinks, then reports nothing to do", () =>
  run(
    Effect.gen(function* () {
      yield* OmarchyPlugin.install(config)
      const first = yield* OmarchyPlugin.uninstall(config)
      expect(first).toMatchObject({ disabled: true, unlinked: true })
      const kept = yield* exists(link)
      expect(kept).toBe(false)
      const second = yield* OmarchyPlugin.uninstall(config)
      expect(second).toMatchObject({ disabled: false, unlinked: false })
    })
  ))

test("uninstall leaves another checkout's plugin enabled", () =>
  run(
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem
      yield* fs.makeDirectory(pluginsDir)
      yield* fs.symlink(temp, link)
      yield* fs.writeFileString(`${state}/widget`, "")
      const error = yield* Effect.flip(OmarchyPlugin.uninstall(config))
      expect(error.message).toContain("is not a link to")
      const enabled = yield* exists(`${state}/widget`)
      expect(enabled).toBe(true)
    })
  ))

test("install links a relative root by its absolute path", () =>
  run(
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem
      const path = yield* Path.Path
      const result = yield* OmarchyPlugin.install({ root: path.relative(process.cwd(), checkout), pluginsDir })
      expect(result.plugin.root).toBe(checkout)
      const target = yield* fs.realPath(link)
      const real = yield* fs.realPath(checkout)
      expect(target).toBe(real)
    })
  ))

test("status shows the link and the shell's view of the plugin", () =>
  run(
    Effect.gen(function* () {
      const before = yield* OmarchyPlugin.status(config)
      expect(before).toMatchObject({ link: { _tag: "Missing" }, stale: [], shell: { running: true, plugin: Option.none() } })
      yield* OmarchyPlugin.install(config)
      const after = yield* OmarchyPlugin.status(config)
      expect(after).toMatchObject({ link: { _tag: "Ours" }, shell: { running: true, plugin: Option.some({ id: "widget", enabled: true }) } })
    })
  ))
