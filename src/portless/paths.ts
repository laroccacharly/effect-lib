import { homedir } from "node:os"
import { join } from "node:path"
import { PORTLESS_DIR_ENV, PORTLESS_DIR_NAME, REGISTRY_FILENAME, URL_EXTENSION } from "./constants.ts"

// `~/.portless`, under the home directory so a systemd service, an ssh session and the desktop all agree on it.
export const defaultDirectory = (): string => join(homedir(), PORTLESS_DIR_NAME)

// Where the registry and the URL files live: $PORTLESS_DIR when set, which tests point at a temporary directory.
export const portlessDirectory = (): string => process.env[PORTLESS_DIR_ENV] || defaultDirectory()

// `<directory>/<name>.url`, the file a registered service's URL is mirrored to.
export const urlPath = (name: string, directory: string = portlessDirectory()): string => join(directory, `${name}${URL_EXTENSION}`)

// `<directory>/registry.sqlite`.
export const registryPath = (directory: string = portlessDirectory()): string => join(directory, REGISTRY_FILENAME)

export { parentDirectory } from "../shared/paths.ts"
