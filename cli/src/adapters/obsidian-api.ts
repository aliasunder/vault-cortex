/**
 * Obsidian's account API, called the way the obsidian-headless CLI calls it:
 * sign in (the `ob login` request), list the account's vaults, and check a
 * vault key (the two `ob sync-setup` calls). The server's setup mode makes the
 * same calls (src/vault-mcp/setup/clients/obsidian-api.ts); the two packages
 * share no code, so a Sync CLI bump re-verifies both (CONTRIBUTING.md →
 * Upgrading obsidian-headless).
 */

// The env override lets the PTY tests point the CLI at a local stub server.
const OBSIDIAN_API_ORIGIN = process.env.OBSIDIAN_API_URL ?? "https://api.obsidian.md"
// Long enough for a slow connection, short enough that an unreachable API
// fails while the user still waits at the prompt.
const REQUEST_TIMEOUT_MS = 30_000

/**
 * An error the API returned in its response body (HTTP 200 with an `error`
 * field): a rejected password, a missing or wrong 2FA code, a refused key.
 */
export class ObsidianApiError extends Error {
  constructor(message: string) {
    super(message)
    this.name = "ObsidianApiError"
  }
}

/**
 * The API's errors about the 2FA code contain "2FA code": a missing code or a
 * wrong one. Mirrors the obsidian-headless v0.0.14 logic.
 */
export const isMfaCodeError = (error: unknown): error is ObsidianApiError => {
  return error instanceof ObsidianApiError && error.message.includes("2FA code")
}

/** "2FA code is incorrect" is a wrong-code rejection, not a prompt-for-code signal. */
export const isMfaRequiredError = (error: unknown): boolean => {
  return isMfaCodeError(error) && !error.message.includes("2FA code is incorrect")
}

/** Encryption scheme versions the pinned Sync client can derive a key for. */
const SUPPORTED_ENCRYPTION_VERSIONS = [0, 2, 3] as const

export type SupportedEncryptionVersion = (typeof SUPPORTED_ENCRYPTION_VERSIONS)[number]

/**
 * The newest version the pinned Sync client supports, which the vault listing
 * is asked for. A vault above it needs a newer client.
 */
const NEWEST_SUPPORTED_ENCRYPTION_VERSION = Math.max(...SUPPORTED_ENCRYPTION_VERSIONS)

const isSupportedEncryptionVersion = (value: unknown): value is SupportedEncryptionVersion => {
  return SUPPORTED_ENCRYPTION_VERSIONS.some((version) => version === value)
}

/**
 * What `ob sync-setup` needs from the listing to check a vault password: the
 * salt the key is derived from, and the vault id, host and scheme version the
 * check is sent with.
 */
export type VaultKeyMaterial = {
  vaultId: string
  salt: string
  host: string
  encryptionVersion: SupportedEncryptionVersion
}

/** Whether the server's Sync client can derive the vault's key at all. */
type VaultKeyStatus =
  | { kind: "derivable"; material: VaultKeyMaterial }
  /** A scheme the pinned Sync client does not support: a newer one, or an older one such as 1. */
  | { kind: "unsupported-version"; encryptionVersion: number | undefined }
  /** The listing entry lacks a field the check needs. */
  | { kind: "incomplete-listing" }

type RemoteVaultBase = {
  name: string
  /** Shared with this account by another Obsidian user. */
  shared: boolean
}

export type RemoteVault =
  | (RemoteVaultBase & { encrypted: false })
  /** End-to-end encrypted: `ob sync-setup` needs VAULT_PASSWORD. */
  | (RemoteVaultBase & { encrypted: true; key: VaultKeyStatus })

const isJsonObject = (value: unknown): value is Record<string, unknown> => {
  return typeof value === "object" && value !== null && !Array.isArray(value)
}

const errorToMessage = (error: unknown): string => {
  return error instanceof Error ? error.message : String(error)
}

/** An answer the client cannot read, worded the same for every call. */
const unexpectedResponseError = (detail: string, cause?: unknown): Error => {
  return new Error(`Unexpected response from Obsidian API (${detail})`, { cause })
}

const readJsonBody = async (response: Response): Promise<unknown> => {
  try {
    return await response.json()
  } catch (error) {
    throw unexpectedResponseError(errorToMessage(error), error)
  }
}

const readJsonObject = async (response: Response): Promise<Record<string, unknown>> => {
  const body = await readJsonBody(response)

  if (!isJsonObject(body)) {
    throw unexpectedResponseError("not a JSON object")
  }
  return body
}

/**
 * Posts a JSON body and returns the JSON object the API answered. Throws
 * ObsidianApiError for an `error` field, and a plain Error for an HTTP error,
 * a network failure or a body that is not a JSON object.
 */
const postJson = async (
  params: { path: string; body: Record<string, unknown>; headers?: Record<string, string> },
  fetchFn: typeof fetch,
): Promise<Record<string, unknown>> => {
  const response = await fetchFn(new URL(params.path, OBSIDIAN_API_ORIGIN).href, {
    method: "POST",
    headers: { "Content-Type": "application/json", ...params.headers },
    body: JSON.stringify(params.body),
    signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
  })

  if (!response.ok) throw new Error(`HTTP Error ${response.status}`)
  const body = await readJsonObject(response)

  if (typeof body.error === "string") throw new ObsidianApiError(body.error)
  return body
}

/** Returns the Sync token, the value OBSIDIAN_AUTH_TOKEN holds. */
const signIn = async (
  params: {
    email: string
    password: string
    /** Empty on the first attempt; the API then says whether a code is needed. */
    mfa: string
  },
  fetchFn: typeof fetch,
): Promise<string> => {
  const body = await postJson(
    {
      path: "/user/signin",
      body: { email: params.email, password: params.password, mfa: params.mfa },
      // The API rejects the sign-in without this origin.
      headers: { Origin: "https://obsidian.md" },
    },
    fetchFn,
  )

  if (typeof body.token !== "string" || !body.token) {
    throw unexpectedResponseError("no token field")
  }
  return body.token
}

const listingEntryToKeyStatus = (entry: Record<string, unknown>): VaultKeyStatus => {
  const { id, salt, host, encryption_version } = entry
  const hasKeyFields =
    typeof id === "string" && typeof salt === "string" && typeof host === "string"

  if (!hasKeyFields) return { kind: "incomplete-listing" }
  if (!isSupportedEncryptionVersion(encryption_version)) {
    return {
      kind: "unsupported-version",
      encryptionVersion: typeof encryption_version === "number" ? encryption_version : undefined,
    }
  }
  return {
    kind: "derivable",
    material: { vaultId: id, salt, host, encryptionVersion: encryption_version },
  }
}

const listingToRemoteVaults = (params: { entries: unknown; shared: boolean }): RemoteVault[] => {
  const { entries, shared } = params

  if (!Array.isArray(entries)) return []
  return entries.filter(isJsonObject).flatMap((entry): RemoteVault[] => {
    if (typeof entry.name !== "string") return []
    // The same test as `ob sync-setup`. The API sends `password: ""` for an
    // end-to-end encrypted vault, and a missing field reads as encrypted too.
    const endToEndEncrypted = !entry.password

    if (!endToEndEncrypted) return [{ name: entry.name, shared, encrypted: false }]
    return [{ name: entry.name, shared, encrypted: true, key: listingEntryToKeyStatus(entry) }]
  })
}

/**
 * Every vault the token can sync: the account's own, then those shared with
 * it, the same set `ob sync-setup` searches by name.
 */
const listVaults = async (token: string, fetchFn: typeof fetch): Promise<RemoteVault[]> => {
  const body = await postJson(
    {
      path: "/vault/list",
      // Sent so each vault comes back with the key material this client
      // understands.
      body: { token, supported_encryption_version: NEWEST_SUPPORTED_ENCRYPTION_VERSION },
    },
    fetchFn,
  )
  return [
    ...listingToRemoteVaults({ entries: body.vaults, shared: false }),
    ...listingToRemoteVaults({ entries: body.shared, shared: true }),
  ]
}

/**
 * The check `ob sync-setup` makes before it configures a vault: Obsidian
 * compares the key hash with the vault's. A rejection throws ObsidianApiError
 * with the API's text.
 */
const validateVaultKey = async (
  params: { token: string; keyMaterial: VaultKeyMaterial; keyHash: string },
  fetchFn: typeof fetch,
): Promise<void> => {
  const { token, keyMaterial, keyHash } = params
  await postJson(
    {
      path: "/vault/access",
      body: {
        token,
        vault_uid: keyMaterial.vaultId,
        keyhash: keyHash,
        host: keyMaterial.host,
        encryption_version: keyMaterial.encryptionVersion,
      },
    },
    fetchFn,
  )
}

/** The reason a call failed, worded for the person at the terminal. */
export const describeApiFailure = (error: unknown): string => {
  if (error instanceof Error && error.name === "TimeoutError") {
    return "Obsidian's servers did not answer in time; check your internet connection"
  }
  return errorToMessage(error)
}

export const obsidianApi = { signIn, listVaults, validateVaultKey }
