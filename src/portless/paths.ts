import { join } from "node:path"
import * as xdg from "../shared/xdg.ts"
import { REGISTRY_DIR_NAME, REGISTRY_FILENAME, URL_EXTENSION } from "./constants.ts"

export const urlPath = (name: string, runtimeDir?: string): string =>
  join(runtimeDir ?? xdg.runtimeDir(), `${name}${URL_EXTENSION}`)

export const registryPath = (stateDir?: string): string =>
  join(stateDir ?? join(xdg.stateHome(), REGISTRY_DIR_NAME), REGISTRY_FILENAME)
