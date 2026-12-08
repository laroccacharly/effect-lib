import { join } from "node:path"
import { configHome } from "../shared/paths.ts"

/** ~/.config/<app>/deploy.json, or under $XDG_CONFIG_HOME. */
export const settingsPath = (app: string): string => join(configHome(), app, "deploy.json")
