// Install, remove and inspect a checkout as an omarchy-shell plugin. Each returns what it changed without printing.

import { Effect, type FileSystem, Option } from "effect"
import type { ChildProcessSpawner } from "effect/process"
import { loadPlugin, type Plugin, type PluginConfigInput, resolveConfig } from "./config.ts"
import { OmarchyPluginError } from "./error.ts"
import {
  ensureLink,
  isRemovable,
  type LinkState,
  readLinkState,
  removeLink,
  removeStaleLink,
  staleIds,
} from "./link.ts"
import * as Shell from "./shell.ts"

type Services = FileSystem.FileSystem | ChildProcessSpawner.ChildProcessSpawner

export type Section = "left" | "center" | "right"

export interface StaleLinkRemoval {
  readonly id: string
  readonly path: string
  // The old id was enabled in the shell, so it was disabled first.
  readonly disabled: boolean
}

export interface InstallResult {
  readonly plugin: Plugin
  readonly removedStale: ReadonlyArray<StaleLinkRemoval>
  readonly linked: boolean
  readonly enabled: boolean
}

export interface UninstallResult {
  readonly plugin: Plugin
  readonly disabled: boolean
  readonly unlinked: boolean
}

export interface PluginStatus {
  readonly plugin: Plugin
  readonly link: LinkState
  readonly stale: ReadonlyArray<string>
  readonly shell:
    { readonly running: false } | { readonly running: true; readonly plugin: Option.Option<Shell.ShellPlugin> }
}

const removeStale = Effect.fnUntraced(function* removeStale(plugin: Plugin, id: string) {
  const disabled = yield* Shell.isEnabled(id)
  if (disabled) {
    yield* Shell.disable(id)
  }
  const path = yield* removeStaleLink(plugin, id)
  return { id, path, disabled } satisfies StaleLinkRemoval
})

const removeStaleLinks = Effect.fnUntraced(function* removeStaleLinks(plugin: Plugin) {
  const ids = yield* staleIds(plugin)
  return yield* Effect.forEach(ids, (id) => removeStale(plugin, id), { concurrency: 1 })
})

const waitForDiscovery = Effect.fnUntraced(function* waitForDiscovery(plugin: Plugin) {
  if (!(yield* Shell.rescanUntil(Shell.isDiscovered(plugin.id)))) {
    return yield* new OmarchyPluginError({ message: `the shell did not pick up ${plugin.id}; check the shell log` })
  }
})

// True when it had to be enabled.
const ensureEnabled = Effect.fnUntraced(function* ensureEnabled(plugin: Plugin, section: Option.Option<Section>) {
  if (yield* Shell.isEnabled(plugin.id)) {
    return false
  }
  yield* Shell.enable(plugin.id, section)
  return true
})

// Validates the manifest with `omarchy plugin validate`.
export const validate = Effect.fn("validate")(function* validate<E = never, R = never>(
  config: PluginConfigInput<E, R>,
): Effect.fn.Return<void, OmarchyPluginError | E, Services | R> {
  const resolved = yield* resolveConfig(config)
  yield* Shell.validate(resolved.root)
})

// Links the checkout and enables it, in `section` of the bar when given. Safe to run repeatedly.
export const install = Effect.fn("install")(function* install<E = never, R = never>(
  config: PluginConfigInput<E, R>,
  section: Option.Option<Section> = Option.none(),
): Effect.fn.Return<InstallResult, OmarchyPluginError | E, Services | R> {
  const resolved = yield* resolveConfig(config)
  yield* Shell.requireShell
  yield* Shell.validate(resolved.root)
  const plugin = yield* loadPlugin(resolved)
  const removedStale = yield* removeStaleLinks(plugin)
  const linked = yield* ensureLink(plugin)
  if (linked || removedStale.length > 0 || !(yield* Shell.isDiscovered(plugin.id))) {
    yield* waitForDiscovery(plugin)
  }
  const enabled = yield* ensureEnabled(plugin, section)
  return { plugin, removedStale, linked, enabled }
})

// Disables the plugin and removes the link, checking first that the link is this checkout's.
export const uninstall = Effect.fn("uninstall")(function* uninstall<E = never, R = never>(
  config: PluginConfigInput<E, R>,
): Effect.fn.Return<UninstallResult, OmarchyPluginError | E, Services | R> {
  const resolved = yield* resolveConfig(config)
  yield* Shell.requireShell
  const plugin = yield* loadPlugin(resolved)
  const unlinked = yield* isRemovable(plugin)
  const disabled = yield* Shell.isEnabled(plugin.id)
  if (disabled) {
    yield* Shell.disable(plugin.id)
  }
  if (unlinked) {
    yield* removeLink(plugin)
    yield* Shell.rescanUntil(Shell.isDiscovered(plugin.id).pipe(Effect.map((discovered) => !discovered)))
  }
  return { plugin, disabled, unlinked }
})

// Like install, then restarts the shell: its watcher does not follow symlinks and IPC handlers are frozen at
// first registration, so a restart is the only reliable way to load code changes.
export const reinstall = Effect.fn("reinstall")(function* reinstall<E = never, R = never>(
  config: PluginConfigInput<E, R>,
): Effect.fn.Return<InstallResult, OmarchyPluginError | E, Services | R> {
  const resolved = yield* resolveConfig(config)
  yield* Shell.requireShell
  yield* Shell.validate(resolved.root)
  const plugin = yield* loadPlugin(resolved)
  const removedStale = yield* removeStaleLinks(plugin)
  const linked = yield* ensureLink(plugin)
  const wasEnabled = yield* Shell.isEnabled(plugin.id)
  if (!wasEnabled) {
    yield* waitForDiscovery(plugin)
    yield* Shell.enable(plugin.id, Option.none())
  }
  yield* Shell.restartShell
  return { plugin, removedStale, linked, enabled: !wasEnabled }
})

const readShell = Effect.fnUntraced(function* readShell(plugin: Plugin) {
  if (!(yield* Shell.isShellRunning)) {
    return { running: false } as const
  }
  const plugins = yield* Shell.listPlugins
  return { running: true, plugin: Option.fromUndefinedOr(plugins.get(plugin.id)) } as const
})

// Returns the link, stale links and, when the shell is running, what it knows about the plugin.
export const status = Effect.fn("status")(function* status<E = never, R = never>(
  config: PluginConfigInput<E, R>,
): Effect.fn.Return<PluginStatus, OmarchyPluginError | E, Services | R> {
  const resolved = yield* resolveConfig(config)
  const plugin = yield* loadPlugin(resolved)
  const link = yield* readLinkState(plugin.link, plugin.root)
  const stale = yield* staleIds(plugin)
  const shell = yield* readShell(plugin)
  return { plugin, link, stale, shell }
})
