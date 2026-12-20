import { describe, expect, it } from "vitest"

import {
  describeApiFailure,
  isMfaCodeError,
  isMfaRequiredError,
  obsidianApi,
  ObsidianApiError,
} from "../obsidian-api.js"

type RecordedRequest = {
  url: string
  method: string | undefined
  headers: RequestInit["headers"]
  body: unknown
}

/** A fetch that answers every request with `responseBody` and records what was sent. */
const createRecordingFetch = (
  responseBody: unknown,
): { fetchFn: typeof fetch; requests: RecordedRequest[] } => {
  const requests: RecordedRequest[] = []
  const fetchFn: typeof fetch = async (input, init) => {
    requests.push({
      url: String(input),
      method: init?.method,
      headers: init?.headers,
      body: JSON.parse(String(init?.body)),
    })
    return new Response(JSON.stringify(responseBody), {
      status: 200,
      headers: { "Content-Type": "application/json" },
    })
  }
  return { fetchFn, requests }
}

const KEY_MATERIAL = {
  vaultId: "vault-id-1",
  salt: "vault-salt-1",
  host: "sync-1.obsidian.md",
  encryptionVersion: 3,
} as const

describe("obsidianApi.signIn", () => {
  it("posts the credentials with Obsidian's origin and returns the token", async () => {
    const { fetchFn, requests } = createRecordingFetch({ token: "sync-token" })

    const token = await obsidianApi.signIn(
      { email: "user@example.com", password: "secret", mfa: "" },
      fetchFn,
    )

    expect(token).toBe("sync-token")
    expect(requests).toEqual([
      {
        url: "https://api.obsidian.md/user/signin",
        method: "POST",
        headers: { "Content-Type": "application/json", Origin: "https://obsidian.md" },
        body: { email: "user@example.com", password: "secret", mfa: "" },
      },
    ])
  })
})

describe("obsidianApi.listVaults", () => {
  it("posts the token with the newest encryption version the Sync client supports", async () => {
    const { fetchFn, requests } = createRecordingFetch({ vaults: [], shared: [] })

    await obsidianApi.listVaults("sync-token", fetchFn)

    expect(requests).toEqual([
      {
        url: "https://api.obsidian.md/vault/list",
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: { token: "sync-token", supported_encryption_version: 3 },
      },
    ])
  })

  it("lists owned vaults before shared ones and reads each vault's encryption", async () => {
    const { fetchFn } = createRecordingFetch({
      vaults: [
        { id: "a", name: "Notes", password: "server-held" },
        {
          id: "b",
          name: "Private",
          password: "",
          salt: "salt-b",
          host: "sync-2.obsidian.md",
          encryption_version: 2,
        },
      ],
      shared: [{ id: "c", name: "Team", password: "server-held" }],
    })

    const vaults = await obsidianApi.listVaults("sync-token", fetchFn)

    expect(vaults).toEqual([
      { name: "Notes", shared: false, encrypted: false },
      {
        name: "Private",
        shared: false,
        encrypted: true,
        key: {
          kind: "derivable",
          material: {
            vaultId: "b",
            salt: "salt-b",
            host: "sync-2.obsidian.md",
            encryptionVersion: 2,
          },
        },
      },
      { name: "Team", shared: true, encrypted: false },
    ])
  })

  it("reads a vault with no password field as encrypted, as the Sync client does", async () => {
    const { fetchFn } = createRecordingFetch({
      vaults: [{ id: "a", name: "Notes", salt: "s", host: "h", encryption_version: 3 }],
    })

    const vaults = await obsidianApi.listVaults("sync-token", fetchFn)

    expect(vaults).toEqual([
      {
        name: "Notes",
        shared: false,
        encrypted: true,
        key: {
          kind: "derivable",
          material: { vaultId: "a", salt: "s", host: "h", encryptionVersion: 3 },
        },
      },
    ])
  })

  it("marks an encryption version the Sync client cannot derive", async () => {
    const { fetchFn } = createRecordingFetch({
      vaults: [
        { id: "a", name: "Newer", password: "", salt: "s", host: "h", encryption_version: 4 },
        { id: "b", name: "Older", password: "", salt: "s", host: "h", encryption_version: 1 },
        { id: "c", name: "Unstated", password: "", salt: "s", host: "h" },
      ],
    })

    const vaults = await obsidianApi.listVaults("sync-token", fetchFn)

    expect(vaults).toEqual([
      {
        name: "Newer",
        shared: false,
        encrypted: true,
        key: { kind: "unsupported-version", encryptionVersion: 4 },
      },
      {
        name: "Older",
        shared: false,
        encrypted: true,
        key: { kind: "unsupported-version", encryptionVersion: 1 },
      },
      {
        name: "Unstated",
        shared: false,
        encrypted: true,
        key: { kind: "unsupported-version", encryptionVersion: undefined },
      },
    ])
  })

  it("marks an encrypted vault whose listing lacks its salt", async () => {
    const { fetchFn } = createRecordingFetch({
      vaults: [{ id: "a", name: "Notes", password: "", host: "h", encryption_version: 3 }],
    })

    const vaults = await obsidianApi.listVaults("sync-token", fetchFn)

    expect(vaults).toEqual([
      { name: "Notes", shared: false, encrypted: true, key: { kind: "incomplete-listing" } },
    ])
  })

  it("skips entries without a name and a listing without vault arrays", async () => {
    const { fetchFn } = createRecordingFetch({
      vaults: [
        { id: "a", password: "x" },
        "not an object",
        { id: "b", name: "Kept", password: "x" },
      ],
      shared: "not an array",
    })

    const vaults = await obsidianApi.listVaults("sync-token", fetchFn)

    expect(vaults).toEqual([{ name: "Kept", shared: false, encrypted: false }])
  })

  it("throws the API's error text as an ObsidianApiError", async () => {
    const { fetchFn } = createRecordingFetch({ error: "Not logged in" })

    await expect(obsidianApi.listVaults("expired-token", fetchFn)).rejects.toThrow(
      new ObsidianApiError("Not logged in"),
    )
  })
})

describe("obsidianApi.validateVaultKey", () => {
  it("posts the key hash with the vault's id, host and encryption version", async () => {
    const { fetchFn, requests } = createRecordingFetch({})

    await obsidianApi.validateVaultKey(
      { token: "sync-token", keyMaterial: KEY_MATERIAL, keyHash: "hash-hex" },
      fetchFn,
    )

    expect(requests).toEqual([
      {
        url: "https://api.obsidian.md/vault/access",
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: {
          token: "sync-token",
          vault_uid: "vault-id-1",
          keyhash: "hash-hex",
          host: "sync-1.obsidian.md",
          encryption_version: 3,
        },
      },
    ])
  })

  it("throws Obsidian's rejection as an ObsidianApiError", async () => {
    const { fetchFn } = createRecordingFetch({ error: "Invalid encryption password" })

    await expect(
      obsidianApi.validateVaultKey(
        { token: "sync-token", keyMaterial: KEY_MATERIAL, keyHash: "wrong" },
        fetchFn,
      ),
    ).rejects.toThrow(new ObsidianApiError("Invalid encryption password"))
  })

  it("throws a plain error for an HTTP failure, so it is not read as a rejection", async () => {
    const fetchFn: typeof fetch = async () => new Response(null, { status: 502 })

    const failure = obsidianApi.validateVaultKey(
      { token: "sync-token", keyMaterial: KEY_MATERIAL, keyHash: "hash-hex" },
      fetchFn,
    )

    await expect(failure).rejects.toThrow(new Error("HTTP Error 502"))
    await expect(failure).rejects.not.toBeInstanceOf(ObsidianApiError)
  })
})

describe("isMfaCodeError", () => {
  it("matches the API's errors about a missing or wrong 2FA code", () => {
    expect(isMfaCodeError(new ObsidianApiError("2FA code is required"))).toBe(true)
    expect(isMfaCodeError(new ObsidianApiError("2FA code is incorrect"))).toBe(true)
  })

  it("does not match other API errors, or the same text in an error the API did not send", () => {
    expect(isMfaCodeError(new ObsidianApiError("Invalid password"))).toBe(false)
    expect(isMfaCodeError(new Error("2FA code is incorrect"))).toBe(false)
  })
})

describe("isMfaRequiredError", () => {
  it("reads a missing 2FA code as the API asking for one", () => {
    expect(isMfaRequiredError(new ObsidianApiError("2FA code is required"))).toBe(true)
  })

  it("does not read a wrong 2FA code as a request for one", () => {
    expect(isMfaRequiredError(new ObsidianApiError("2FA code is incorrect"))).toBe(false)
  })

  it("does not match other API errors, or the same text in an error the API did not send", () => {
    expect(isMfaRequiredError(new ObsidianApiError("Invalid password"))).toBe(false)
    expect(isMfaRequiredError(new Error("2FA code is required"))).toBe(false)
  })
})

describe("describeApiFailure", () => {
  it("words a timeout for the person at the terminal", () => {
    const timeout = new DOMException("The operation was aborted", "TimeoutError")

    expect(describeApiFailure(timeout)).toBe(
      "Obsidian's servers did not answer in time; check your internet connection",
    )
  })

  it("passes any other error's message through", () => {
    expect(describeApiFailure(new Error("fetch failed"))).toBe("fetch failed")
  })
})
