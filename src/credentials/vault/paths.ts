import { join } from "node:path"

// The vault's socket under a runtime directory.
export const vaultSocketIn = (runtimeDir: string): string => join(runtimeDir, "effect-lib", "vault.sock")
