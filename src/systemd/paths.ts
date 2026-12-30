import { delimiter, dirname, isAbsolute, join, sep } from "node:path"
import { Array, String } from "effect"
import { configHome } from "../shared/paths.ts"

export const unitFileName = (name: string): string => `${name}.service`

// `$XDG_CONFIG_HOME/systemd/user/<name>.service`, or in `unitDir` when given.
export const unitFilePath = (name: string, unitDir: string = join(configHome(), "systemd", "user")): string =>
  join(unitDir, unitFileName(name))

export const unitDirectory = (unitFile: string): string => dirname(unitFile)

export const isAbsolutePath = (path: string): boolean => isAbsolute(path)

// A segment like 1.4.2, bun-1.4.2, v1 or 1: the path is one installed version of bun,
// which an upgrade removes (mise, asdf, Homebrew's Cellar, nix).
const isVersioned = (path: string) =>
  Array.some(String.split(path, sep), (segment) => /\d+\.\d+/u.test(segment) || /^v?\d+$/u.test(segment))

// Where `bun` could be on `searchPath`, in order, skipping relative directories and versioned installs.
export const bunCandidates = (searchPath: string): ReadonlyArray<string> =>
  Array.filter(
    Array.map(Array.filter(String.split(searchPath, delimiter), isAbsolutePath), (directory) => join(directory, "bun")),
    (candidate) => !isVersioned(candidate),
  )
