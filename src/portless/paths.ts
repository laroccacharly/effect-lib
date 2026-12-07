import { join } from "node:path"
import * as xdg from "../shared/xdg.ts"
import { REGISTRY_DIR_NAME, REGISTRY_FILENAME, URL_EXTENSION } from "./constants.ts"

// `$XDG_RUNTIME_DIR/<name>.url`, the file a registered service's URL is mirrored to.
export const urlPath = (name: string, runtimeDir: string = xdg.runtimeDir()): string => join(runtimeDir, `${name}${URL_EXTENSION}`)

// `$XDG_STATE_HOME/portless/registry.sqlite`.
export const registryPath = (stateHome: string = xdg.stateHome()): string => join(stateHome, REGISTRY_DIR_NAME, REGISTRY_FILENAME)
