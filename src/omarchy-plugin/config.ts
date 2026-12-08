import { Effect, FileSystem, Schema } from "effect"
import { absoluteRoot, defaultPluginsDir, linkPath, manifestPath } from "./paths.ts"
import { OmarchyPluginError } from "./error.ts"

export interface PluginConfig {
  // The checkout holding manifest.json, linked into the plugins dir.
  readonly root: string
  // Defaults to $XDG_CONFIG_HOME/omarchy/plugins.
  readonly pluginsDir?: string
}

export interface Plugin {
  readonly id: string
  readonly root: string
  readonly pluginsDir: string
  // pluginsDir/id, the symlink omarchy-shell discovers the checkout through.
  readonly link: string
}

const Manifest = Schema.fromJsonString(Schema.Struct({ id: Schema.String }))

export const pluginsDir = (config: PluginConfig) => config.pluginsDir ?? defaultPluginsDir()

// The id comes from manifest.json, so it is read on every call instead of copied into the config.
export const loadPlugin = Effect.fn("loadPlugin")(function* loadPlugin(
  config: PluginConfig
): Effect.fn.Return<Plugin, OmarchyPluginError, FileSystem.FileSystem> {
  const fs = yield* FileSystem.FileSystem
  const root = absoluteRoot(config.root)
  const path = manifestPath(root)
  const { id } = yield* fs.readFileString(path).pipe(
    Effect.flatMap(Schema.decodeEffect(Manifest)),
    Effect.mapError((cause) => new OmarchyPluginError({ message: `could not read the plugin id from ${path}: ${cause.message}` }))
  )
  const dir = pluginsDir(config)
  return { id, root, pluginsDir: dir, link: linkPath(dir, id) }
})
