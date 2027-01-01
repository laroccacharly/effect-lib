import { homedir } from "node:os"
import { join } from "node:path"

export const EFFECT_LIB_DIR_NAME = ".effect-lib"
export const EFFECT_LIB_HOME_ENV = "EFFECT_LIB_HOME"
export const EFFECT_LIB_VAULT_ENV = "EFFECT_LIB_VAULT"
export const VAULT_RUN_DIR = "run"
export const VAULT_SOCKET_NAME = "vault.sock"

// `<home>/run/vault.sock`, under $HOME/.effect-lib by default so a systemd service, an SSH session and the desktop all agree on it.
export const vaultSocketIn = (home: string): string => join(home, VAULT_RUN_DIR, VAULT_SOCKET_NAME)

export const configIn = (home: string): string => join(home, "config.json")

export const vaultSocketForUserHome = (userHome: string): string => vaultSocketIn(join(userHome, EFFECT_LIB_DIR_NAME))

export const defaultEffectLibHome = (home = homedir()): string => join(home, EFFECT_LIB_DIR_NAME)
