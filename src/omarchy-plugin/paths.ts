import { join, resolve } from "node:path"
import { configHome } from "../shared/paths.ts"

// $XDG_CONFIG_HOME/omarchy/plugins, where omarchy-shell discovers plugins.
export const defaultPluginsDir = (): string => join(configHome(), "omarchy", "plugins")

// Absolute, since the symlink's target is read relative to the plugins dir.
export const absoluteRoot = (root: string): string => resolve(root)

export const manifestPath = (root: string): string => join(root, "manifest.json")

// pluginsDir/id, the symlink omarchy-shell discovers a checkout through.
export const linkPath = (pluginsDir: string, id: string): string => join(pluginsDir, id)

// Where a symlink at `path` points, given what it holds, which may be relative to its directory.
export const linkTarget = (path: string, target: string): string => resolve(path, "..", target)
