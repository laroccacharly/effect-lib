import { secret } from "../credentials/secret.ts"

/** The passphrase alchemy encrypts the secrets in its state with, shared by every app: `deploy` passes it to alchemy, and `effect-lib/alchemy`'s `encryptedState` reads it. */
export const StatePassphrase = secret("ALCHEMY_STATE_PASSPHRASE", { label: "alchemy state passphrase" })
