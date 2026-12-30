import { join } from "node:path"
import { stateHome } from "../shared/paths.ts"

// `<directory>/<name>.log`, the directory defaulting to `$XDG_STATE_HOME/<name>`.
export const logFilePath = (name: string, directory: string = join(stateHome(), name)): string =>
  join(directory, `${name}.log`)
