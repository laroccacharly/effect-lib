import { join } from "node:path"
import * as xdg from "../shared/paths.ts"
import { REGISTRY_DIR_NAME, REGISTRY_FILENAME, URL_EXTENSION } from "./constants.ts"

// `$XDG_RUNTIME_DIR/<name>.url`, the file a registered service's URL is mirrored to.
export const urlPath = (name: string, runtimeDir: string = xdg.runtimeDir()): string => join(runtimeDir, `${name}${URL_EXTENSION}`)

// A test's own state and runtime directories under `root`.
export const testDirectories = (root: string) => ({ stateHome: join(root, "state"), runtimeDir: join(root, "runtime") })

// `$XDG_STATE_HOME/portless/registry.sqlite`.
export const registryPath = (stateHome: string = xdg.stateHome()): string => join(stateHome, REGISTRY_DIR_NAME, REGISTRY_FILENAME)

export { parentDirectory } from "../shared/paths.ts"
