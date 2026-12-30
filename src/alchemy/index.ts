// alchemy's local state with the secrets it keeps encrypted, for an app's alchemy.run.ts.

import { localState } from "alchemy/State"
import { passphraseEncryption } from "alchemy/State/PassphraseEncryption"
import { Effect, Layer } from "effect"
import { layer } from "../credentials/keyring.ts"
import { defaultKeyring } from "../credentials/vault/client.ts"
import { StatePassphrase } from "../deploy/state.ts"

export { StatePassphrase } from "../deploy/state.ts"

/**
 * alchemy's local state, with every secret encrypted under ALCHEMY_STATE_PASSPHRASE: from the environment, where
 * `deploy` puts it, else the vault, then the OS keyring, so a bare `alchemy dev` or `alchemy plan` finds it too.
 * Without it, alchemy stops before reading any state.
 */
export const encryptedState = localState().pipe(
  Layer.provide(
    // oxlint-disable-next-line ts-lint/no-layer-unwrap -- alchemy's passphraseEncryption takes the resolved passphrase as a plain argument.
    Layer.unwrap(StatePassphrase.resolve.pipe(Effect.map((passphrase) => passphraseEncryption({ passphrase })))).pipe(
      Layer.provide(layer(defaultKeyring())),
    ),
  ),
  Layer.orDie,
)
