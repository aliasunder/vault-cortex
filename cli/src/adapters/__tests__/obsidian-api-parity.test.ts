/**
 * The CLI carries its own copy of the Obsidian API calls and key derivation
 * the server's setup mode makes, because the two packages share no code.
 * The server's copy has run against Obsidian, so these tests hold the CLI's
 * copy to it: the same inputs must send the same requests and derive the
 * same key hash.
 */
import { describe, expect, it, onTestFinished } from "vitest"

import {
  isMfaCodeError as isServerMfaCodeError,
  isMfaRequiredError as isServerMfaRequiredError,
  ObsidianApiError as ServerObsidianApiError,
  obsidianApi as serverObsidianApi,
} from "../../../../src/vault-mcp/setup/clients/obsidian-api.js"
import { deriveVaultKeyHash as deriveServerKeyHash } from "../../../../src/vault-mcp/setup/utils/vault-key.js"
import {
  startFakeObsidianApi,
  type FakeObsidianApi,
} from "../../../../src/vault-mcp/setup/__tests__/fake-obsidian-api.js"
import {
  isMfaCodeError,
  isMfaRequiredError,
  ObsidianApiError,
  obsidianApi,
} from "../obsidian-api.js"
import { deriveVaultKeyHash } from "../vault-key.js"

const OBSIDIAN_API_URL = "https://api.obsidian.md"
const KEY_MATERIAL = {
  vaultId: "vault-id-1",
  salt: "vault-salt-1",
  host: "sync-1.obsidian.md",
  encryptionVersion: 3,
} as const

const startFakeApi = async (responseBody: unknown): Promise<FakeObsidianApi> => {
  const fakeApi = await startFakeObsidianApi(() => ({ body: responseBody }))
  onTestFinished(() => fakeApi.close())
  return fakeApi
}

/** Sends the CLI's requests, which name api.obsidian.md, to the fake API instead. */
const fetchThrough = (fakeApi: FakeObsidianApi): typeof fetch => {
  return async (input, init) => {
    return fetch(String(input).replace(OBSIDIAN_API_URL, fakeApi.baseUrl), init)
  }
}

/** The parts of a request Obsidian reads, without transport headers such as Host. */
const readSentParts = (
  fakeApi: FakeObsidianApi,
): { path: string; contentType: unknown; origin: unknown; body: unknown }[] => {
  return fakeApi.requests.map((request) => ({
    path: request.path,
    contentType: request.headers["content-type"],
    origin: request.headers.origin,
    body: request.body,
  }))
}

describe("the CLI's Obsidian API copy", () => {
  it("signs in with the same request as the server", async () => {
    const serverApi = await startFakeApi({ token: "sync-token" })
    const cliApi = await startFakeApi({ token: "sync-token" })
    const credentials = { email: "user@example.com", password: "secret", mfa: "123456" }

    await serverObsidianApi.signIn({ apiBaseUrl: serverApi.baseUrl, ...credentials })
    await obsidianApi.signIn(credentials, fetchThrough(cliApi))

    expect(readSentParts(cliApi)).toEqual(readSentParts(serverApi))
  })

  it("lists vaults with the same request and reads the listing the same way", async () => {
    const listing = {
      vaults: [
        { id: "a", name: "Notes", password: "server-held" },
        { id: "b", name: "Private", password: "", salt: "s", host: "h", encryption_version: 3 },
        { id: "c", name: "Newer", password: "", salt: "s", host: "h", encryption_version: 4 },
      ],
      shared: [{ id: "d", name: "Team", password: "", host: "h", encryption_version: 2 }],
    }
    const serverApi = await startFakeApi(listing)
    const cliApi = await startFakeApi(listing)

    const serverVaults = await serverObsidianApi.listVaults({
      apiBaseUrl: serverApi.baseUrl,
      token: "sync-token",
    })
    const cliVaults = await obsidianApi.listVaults("sync-token", fetchThrough(cliApi))

    expect(readSentParts(cliApi)).toEqual(readSentParts(serverApi))
    // The CLI adds `shared` for its select hint; everything else matches.
    const cliVaultsWithoutShared = cliVaults.map(({ shared: _shared, ...vault }) => vault)
    expect(cliVaultsWithoutShared).toEqual(serverVaults)
  })

  it("checks a vault key with the same request as the server", async () => {
    const serverApi = await startFakeApi({})
    const cliApi = await startFakeApi({})

    await serverObsidianApi.validateVaultKey({
      apiBaseUrl: serverApi.baseUrl,
      token: "sync-token",
      keyMaterial: KEY_MATERIAL,
      keyHash: "hash-hex",
    })
    await obsidianApi.validateVaultKey(
      { token: "sync-token", keyMaterial: KEY_MATERIAL, keyHash: "hash-hex" },
      fetchThrough(cliApi),
    )

    expect(readSentParts(cliApi)).toEqual(readSentParts(serverApi))
  })

  it("reads Obsidian's sign-in errors the way the server does", () => {
    const signInErrors = [
      "Your account requires a 2FA code",
      "2FA code is incorrect",
      "Invalid email or password",
    ]
    const readWith = (predicates: {
      ApiError: new (message: string) => Error
      isMfaCodeError: (error: unknown) => boolean
      isMfaRequiredError: (error: unknown) => boolean
    }) => {
      return signInErrors.map((message) => {
        const error = new predicates.ApiError(message)
        return {
          message,
          isCodeError: predicates.isMfaCodeError(error),
          asksForCode: predicates.isMfaRequiredError(error),
        }
      })
    }

    const cliReading = readWith({ ApiError: ObsidianApiError, isMfaCodeError, isMfaRequiredError })
    const serverReading = readWith({
      ApiError: ServerObsidianApiError,
      isMfaCodeError: isServerMfaCodeError,
      isMfaRequiredError: isServerMfaRequiredError,
    })

    expect(cliReading).toEqual(serverReading)
    expect(cliReading).toEqual([
      { message: "Your account requires a 2FA code", isCodeError: true, asksForCode: true },
      { message: "2FA code is incorrect", isCodeError: true, asksForCode: false },
      { message: "Invalid email or password", isCodeError: false, asksForCode: false },
    ])
  })

  it.each([
    { label: "version 0", encryptionVersion: 0 },
    { label: "version 2", encryptionVersion: 2 },
    { label: "version 3", encryptionVersion: 3 },
  ] as const)(
    "derives the server's key hash at encryption $label",
    async ({ encryptionVersion }) => {
      const inputs = { password: "pa\u0308ssword", salt: "va\u0308ult-salt-1", encryptionVersion }

      await expect(deriveVaultKeyHash(inputs)).resolves.toBe(await deriveServerKeyHash(inputs))
    },
  )
})
