// Plain lines the CLI commands print for each result.

import { Array, Match, Option } from "effect"
import type { LinkState } from "./link.ts"
import type { InstallResult, PluginStatus, Section, StaleLinkRemoval, UninstallResult } from "./plugin.ts"
import type { ShellPlugin } from "./shell.ts"

const staleLines = (removed: ReadonlyArray<StaleLinkRemoval>): ReadonlyArray<string> =>
  Array.flatMap(removed, ({ id, path, disabled }) => {
    const lines = [`Removed stale link ${path}`]
    if (disabled) {
      return [`Disabled old id ${id}`, ...lines]
    }
    return lines
  })

const linkedLines = ({ plugin, linked }: InstallResult): ReadonlyArray<string> => {
  if (!linked) {
    return []
  }
  return [`Linked ${plugin.link} -> ${plugin.root}`]
}

const enabledLine = ({ plugin, enabled }: InstallResult, section: Option.Option<Section>): string => {
  if (!enabled) {
    return `${plugin.id} is already enabled`
  }
  return Option.match(section, {
    onNone: () => `Enabled ${plugin.id}`,
    onSome: (name) => `Enabled ${plugin.id} in the ${name} section`,
  })
}

export const installLines = (result: InstallResult, section: Option.Option<Section> = Option.none()): ReadonlyArray<string> => [
  ...staleLines(result.removedStale),
  ...linkedLines(result),
  enabledLine(result, section),
]

const when = (condition: boolean, line: string): ReadonlyArray<string> => {
  if (!condition) {
    return []
  }
  return [line]
}

export const reinstallLines = (result: InstallResult): ReadonlyArray<string> => [
  ...staleLines(result.removedStale),
  ...linkedLines(result),
  ...when(result.enabled, `Enabled ${result.plugin.id}`),
  "Restarted the shell",
]

export const uninstallLines = ({ plugin, disabled, unlinked }: UninstallResult): ReadonlyArray<string> => {
  if (!disabled && !unlinked) {
    return [`${plugin.id} is not installed`]
  }
  return [
    ...when(disabled, `Disabled ${plugin.id}`),
    ...when(unlinked, `Removed ${plugin.link}`),
    "Uninstalled",
  ]
}

const describeLink = (path: string, link: LinkState) =>
  Match.value(link).pipe(
    Match.tagsExhaustive({
      Missing: () => "missing",
      NotALink: () => `${path} (not a symlink)`,
      Ours: ({ target }) => `${path} -> ${target}`,
      Elsewhere: ({ target }) => `${path} -> ${target} (not this checkout)`,
    })
  )

const describeShellPlugin = (plugin: Option.Option<ShellPlugin>) =>
  Option.match(plugin, {
    onNone: () => "not discovered",
    onSome: ({ enabled }) => {
      if (enabled) {
        return "enabled"
      }
      return "known, disabled"
    },
  })

const shellLines = (shell: PluginStatus["shell"]) => {
  if (!shell.running) {
    return ["shell:   not running"]
  }
  return ["shell:   running", `plugin:  ${describeShellPlugin(shell.plugin)}`]
}

export const statusLines = ({ plugin, link, stale, shell }: PluginStatus): ReadonlyArray<string> => [
  `id:      ${plugin.id}`,
  `link:    ${describeLink(plugin.link, link)}`,
  ...Array.map(stale, (id) => `stale:   ${plugin.pluginsDir}/${id}`),
  ...shellLines(shell),
]
