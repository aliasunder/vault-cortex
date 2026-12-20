import {
  describeApiFailure,
  obsidianApi,
  ObsidianApiError,
  type RemoteVault,
  type VaultKeyMaterial,
} from "../adapters/obsidian-api.js"
import type { Prompts, SelectOption } from "../adapters/prompts.js"
import { deriveVaultKeyHash } from "../adapters/vault-key.js"
import { containsEnvLineBreak } from "../rules/env-values.js"

/** VAULT_NAME and VAULT_PASSWORD for a remote install. */
export type VaultChoice = { vaultName: string; vaultPassword: string | undefined }

type VaultChoiceDeps = { prompts: Prompts; fetchFn: typeof fetch }

const PASSWORD_QUESTION = "Vault encryption password:"

/** Matches a control character, such as an escape or a carriage return. */
const CONTROL_CHARACTER = /\p{Cc}/gu

/**
 * A vault name as the terminal shows it. The listing includes vaults other
 * Obsidian users share, and a terminal acts on a control character in a name
 * instead of showing it, so a name could restyle the choices around it.
 */
const toShownName = (vaultName: string): string => {
  return vaultName.replaceAll(CONTROL_CHARACTER, "\uFFFD")
}

/** Re-prompts until non-empty. */
const askVaultName = async (prompts: Prompts): Promise<string> => {
  const answer = await prompts.text("Exact name of your Obsidian vault (case-sensitive):")
  const vaultName = answer.trim()

  if (!vaultName) {
    prompts.error("VAULT_NAME is required — it must match your vault name in Obsidian Sync.")
    return askVaultName(prompts)
  }
  return vaultName
}

/** The typed name and an unchecked password, for when no vault list is available. */
const askVaultByName = async (prompts: Prompts): Promise<VaultChoice> => {
  const vaultName = await askVaultName(prompts)
  const usesEncryption = await prompts.confirm("Does your vault use end-to-end encryption?", false)
  const vaultPassword = usesEncryption ? await prompts.password(PASSWORD_QUESTION) : undefined
  return { vaultName, vaultPassword }
}

/** The account's vaults, or undefined after a warning when they can't be listed. */
const fetchVaults = async (
  syncToken: string,
  deps: VaultChoiceDeps,
): Promise<RemoteVault[] | undefined> => {
  const { prompts, fetchFn } = deps
  const spinner = prompts.spinner()
  spinner.start("Looking up the vaults in your Obsidian account...")

  try {
    const vaults = await obsidianApi.listVaults(syncToken, fetchFn)
    spinner.stop(`Found ${vaults.length} ${vaults.length === 1 ? "vault" : "vaults"}.`)
    return vaults
  } catch (error) {
    spinner.stop("Could not list your vaults.")
    // The listing only saves the user from a typo, so a failure falls back to
    // the typed name. Setup mode likewise skips its vault check when the
    // listing fails.
    prompts.warn(
      `Couldn't list the vaults in your Obsidian account (${describeApiFailure(error)}), so type the vault's name instead.`,
    )
    return undefined
  }
}

/** A listed vault the server's Sync client can set up, with its key when encrypted. */
type SyncableVault =
  | { name: string; encrypted: false }
  | { name: string; encrypted: true; keyMaterial: VaultKeyMaterial }

type VaultSyncability =
  { kind: "syncable"; vault: SyncableVault } | { kind: "unsyncable"; reason: string }

/**
 * Whether the server's Sync client could set up this vault. The name must
 * fit on one .env line, and the client finds the vault by name, so it refuses
 * a name two vaults share; it also cannot open a vault whose key it cannot
 * derive.
 */
const getVaultSyncability = (
  vault: RemoteVault,
  vaults: ReadonlyArray<RemoteVault>,
): VaultSyncability => {
  // A shared vault's name is chosen by another Obsidian user, and a line
  // break in it would end the VAULT_NAME line of the .env.
  if (containsEnvLineBreak(vault.name)) {
    const remedy = vault.shared
      ? "Ask its owner to rename it in Obsidian, then run init again."
      : "Rename it in Obsidian and run init again."
    return {
      kind: "unsyncable",
      reason: `"${toShownName(vault.name)}" has a line break in its name, which the server's settings file cannot hold. ${remedy}`,
    }
  }
  const sameNameVaults = vaults.filter((listedVault) => listedVault.name === vault.name)

  if (sameNameVaults.length > 1) {
    // Only an owner can rename a vault, so point at one the user owns when there is one.
    const remedy = sameNameVaults.some((listedVault) => !listedVault.shared)
      ? "To sync one of them, rename a vault you own in Obsidian and run init again."
      : "To sync one of them, ask its owner to rename it in Obsidian, then run init again."
    return {
      kind: "unsyncable",
      reason: `${sameNameVaults.length} vaults in your account are named "${toShownName(vault.name)}", and the server finds its vault by name. ${remedy}`,
    }
  }
  if (!vault.encrypted) {
    return { kind: "syncable", vault: { name: vault.name, encrypted: false } }
  }
  switch (vault.key.kind) {
    case "derivable":
      return {
        kind: "syncable",
        vault: { name: vault.name, encrypted: true, keyMaterial: vault.key.material },
      }
    case "unsupported-version":
      return {
        kind: "unsyncable",
        reason: `"${toShownName(vault.name)}" uses an encryption version (${vault.key.encryptionVersion ?? "unknown"}) the server's Sync client can't open.`,
      }
    case "incomplete-listing":
      return {
        kind: "unsyncable",
        reason: `Obsidian's listing for "${toShownName(vault.name)}" lacks the details the server's Sync client needs to open it.`,
      }
  }
}

const toSelectOption = (vault: RemoteVault, position: number): SelectOption => {
  const traits = [
    ...(vault.shared ? ["shared with you"] : []),
    ...(vault.encrypted ? ["end-to-end encrypted"] : []),
  ]
  // The value is the vault's position in the listing, because two vaults can
  // share a name and the pick must keep its own key material.
  return {
    value: String(position),
    label: toShownName(vault.name),
    ...(traits.length > 0 ? { hint: traits.join(", ") } : {}),
  }
}

/** Re-asks until the pick is a vault the server can sync. */
const pickVault = async (
  vaults: ReadonlyArray<RemoteVault>,
  prompts: Prompts,
): Promise<SyncableVault> => {
  const options = vaults.map((vault, position) => toSelectOption(vault, position))
  const firstVaultPosition = "0"
  const pickedPosition = await prompts.select(
    "Which vault should this server sync?",
    options,
    firstVaultPosition,
  )
  const pickedVault = vaults[Number(pickedPosition)]
  const syncability = getVaultSyncability(pickedVault, vaults)

  if (syncability.kind === "syncable") return syncability.vault
  prompts.error(`${syncability.reason} Pick another vault, or press Ctrl-C to stop.`)
  return pickVault(vaults, prompts)
}

/**
 * Re-asks until Obsidian accepts the password's key hash. When the check
 * cannot reach Obsidian, the password is kept unchecked after a warning.
 */
const askCheckedPassword = async (
  params: { syncToken: string; vaultName: string; keyMaterial: VaultKeyMaterial },
  deps: VaultChoiceDeps,
): Promise<string> => {
  const { syncToken, vaultName, keyMaterial } = params
  const { prompts, fetchFn } = deps
  const password = await prompts.password(PASSWORD_QUESTION)

  if (!password) {
    prompts.error(
      `"${toShownName(vaultName)}" is end-to-end encrypted, so the server needs its password.`,
    )
    return askCheckedPassword(params, deps)
  }

  const keyHash = await deriveVaultKeyHash({
    password,
    salt: keyMaterial.salt,
    encryptionVersion: keyMaterial.encryptionVersion,
  })
  const spinner = prompts.spinner()
  spinner.start("Checking the password with Obsidian...")

  try {
    await obsidianApi.validateVaultKey({ token: syncToken, keyMaterial, keyHash }, fetchFn)
    spinner.stop("Password accepted.")
    return password
  } catch (error) {
    if (error instanceof ObsidianApiError) {
      spinner.stop("Password not accepted.")
      prompts.error(`Obsidian did not accept that password: ${error.message}`)
      return askCheckedPassword(params, deps)
    }
    spinner.stop("Could not check the password.")
    prompts.warn(
      `Couldn't check the password with Obsidian (${describeApiFailure(error)}). It is saved unchecked, and a wrong password stops the server's first sync.`,
    )
    return password
  }
}

/**
 * VAULT_NAME and VAULT_PASSWORD for a remote install. With a Sync token, the
 * user picks from the account's vaults and an encrypted vault's password is
 * checked with Obsidian; without one, when the listing fails, or when the
 * account lists no vault, the user types the name and the password goes
 * unchecked.
 */
export const chooseVault = async (
  params: { syncToken: string | undefined },
  deps: VaultChoiceDeps,
): Promise<VaultChoice> => {
  const { syncToken } = params
  const { prompts } = deps

  if (!syncToken) return askVaultByName(prompts)
  const vaults = await fetchVaults(syncToken, deps)

  if (!vaults) return askVaultByName(prompts)
  if (vaults.length === 0) {
    prompts.warn(
      "Your Obsidian account has no remote vaults yet. Create one in Obsidian's Sync settings, then type its name here.",
    )
    return askVaultByName(prompts)
  }

  const pickedVault = await pickVault(vaults, prompts)
  const vaultName = pickedVault.name

  if (!pickedVault.encrypted) return { vaultName, vaultPassword: undefined }
  const vaultPassword = await askCheckedPassword(
    { syncToken, vaultName, keyMaterial: pickedVault.keyMaterial },
    deps,
  )
  return { vaultName, vaultPassword }
}
