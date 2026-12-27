/** Checks VAULT_NAME and VAULT_PASSWORD against the signed-in Obsidian account, so
 *  that a wrong value is fixed from the setup page and not from the log of a container
 *  that keeps stopping. */

import type { Logger } from "../../logger.js"
import { ObsidianApiError, describeApiFailure, obsidianApi } from "./clients/obsidian-api.js"
import type { RemoteVault, VaultKeyStatus } from "./clients/obsidian-api.js"
import { deriveVaultKeyHash } from "./utils/vault-key.js"

/** What keeps the sign-in from finishing. The next boot would fail on it, so
 *  the token is not written until it is fixed. */
export type PreflightProblem =
  | { kind: "vault-name-unset" }
  | { kind: "vault-not-found"; vaultName: string; vaultNames: string[] }
  | { kind: "vault-name-ambiguous"; vaultName: string }
  | { kind: "password-missing"; vaultName: string }
  /** Obsidian refused the key derived from VAULT_PASSWORD; `apiMessage` is
   *  the API's own text, the same line `ob sync-setup` would print. */
  | { kind: "vault-access-rejected"; vaultName: string; apiMessage: string }
  /** This server cannot derive the vault's key: the Sync client the image
   *  ships does not support the vault's encryption version, or the listing
   *  entry lacks a field the check needs (`encryptionVersion` undefined). */
  | {
      kind: "vault-key-underivable"
      vaultName: string
      encryptionVersion: number | undefined
    }

type DerivableVaultKey = Extract<VaultKeyStatus, { kind: "derivable" }>

/** Lists the account's vaults, or returns undefined when the listing fails for any
 *  reason. The token is still valid then, so the sign-in goes on and the next boot logs
 *  any problem. */
const listAccountVaults = async (
  { apiBaseUrl, token }: { apiBaseUrl: string; token: string },
  logger: Logger,
): Promise<RemoteVault[] | undefined> => {
  try {
    return await obsidianApi.listVaults({ apiBaseUrl, token })
  } catch (error) {
    logger.warn("setup_vault_check_skipped", {
      error: describeApiFailure(error),
    })
    return undefined
  }
}

/** Derives the key hash from VAULT_PASSWORD and has Obsidian validate it. Returns
 *  undefined when Obsidian accepts it, and also when Obsidian gives no answer. */
const checkDerivableVaultKey = async (
  {
    apiBaseUrl,
    token,
    password,
    key,
    vaultName,
  }: {
    apiBaseUrl: string
    token: string
    password: string
    key: DerivableVaultKey
    vaultName: string
  },
  logger: Logger,
): Promise<PreflightProblem | undefined> => {
  const keyMaterial = key.material
  const keyHash = await deriveVaultKeyHash({
    password,
    salt: keyMaterial.salt,
    encryptionVersion: keyMaterial.encryptionVersion,
  })
  try {
    await obsidianApi.validateVaultKey({ apiBaseUrl, token, keyMaterial, keyHash })
    return undefined
  } catch (error) {
    if (error instanceof ObsidianApiError) {
      return {
        kind: "vault-access-rejected",
        vaultName,
        apiMessage: error.message,
      }
    }
    logger.warn("setup_vault_key_check_skipped", {
      reason: describeApiFailure(error),
    })
    return undefined
  }
}

/** Makes the vault-key check that `ob sync-setup` makes at the next boot.
 *  - A VAULT_PASSWORD that Obsidian refuses blocks the sign-in. So does a key this
 *    server cannot derive, because the next boot cannot derive it either.
 *  - A check that gets no answer from Obsidian does not block it. */
const checkVaultKey = async (
  {
    apiBaseUrl,
    token,
    password,
    key,
    vaultName,
  }: {
    apiBaseUrl: string
    token: string
    password: string
    key: VaultKeyStatus
    vaultName: string
  },
  logger: Logger,
): Promise<PreflightProblem | undefined> => {
  switch (key.kind) {
    case "unsupported-version":
      return {
        kind: "vault-key-underivable",
        vaultName,
        encryptionVersion: key.encryptionVersion,
      }
    case "incomplete-listing":
      return {
        kind: "vault-key-underivable",
        vaultName,
        encryptionVersion: undefined,
      }
    case "derivable":
      return checkDerivableVaultKey({ apiBaseUrl, token, password, key, vaultName }, logger)
  }
}

/** Finds the first problem the next boot would fail on, or undefined when that boot can
 *  go ahead. The caller runs it before it writes the token. */
const findProblem = async (
  {
    apiBaseUrl,
    token,
    vaultName,
    vaultPassword,
  }: {
    apiBaseUrl: string
    /** The Sync token of the account that just signed in. */
    token: string
    vaultName: string | undefined
    /** The vault's end-to-end encryption password; undefined when unset. */
    vaultPassword: string | undefined
  },
  logger: Logger,
): Promise<PreflightProblem | undefined> => {
  if (!vaultName) return { kind: "vault-name-unset" }
  const vaults = await listAccountVaults({ apiBaseUrl, token }, logger)

  if (!vaults) return undefined
  const [vault, secondMatch] = vaults.filter((listedVault) => listedVault.name === vaultName)

  if (!vault) {
    return {
      kind: "vault-not-found",
      vaultName,
      vaultNames: vaults.map((listedVault) => listedVault.name),
    }
  }
  if (secondMatch) return { kind: "vault-name-ambiguous", vaultName }
  if (!vault.encrypted) return undefined
  if (!vaultPassword) return { kind: "password-missing", vaultName }
  return checkVaultKey(
    {
      apiBaseUrl,
      token,
      password: vaultPassword,
      key: vault.key,
      vaultName,
    },
    logger,
  )
}

export const vaultPreflight = { findProblem }
