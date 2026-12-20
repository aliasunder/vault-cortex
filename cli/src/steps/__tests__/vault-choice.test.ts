import { describe, expect, it } from "vitest"

import { deriveVaultKeyHash } from "../../adapters/vault-key.js"
import { chooseVault } from "../vault-choice.js"
import { createScriptedPrompts, fetchNever, jsonResponse } from "../../__tests__/command-stubs.js"

// The pinned obsidian-headless CLI derives this hash for the password
// "correct horse battery" and the salt "vault-salt-1" at encryption version 3
// (the server's vault-key test pins the same vector). It is not a secret.
const CORRECT_PASSWORD = "correct horse battery"
const CORRECT_KEY_HASH = "60aa76a8ebdc3bd3fff0670081c08bc8056407f765a1c7b0918cc7077639a398" // gitleaks:allow
const REJECTION = "Invalid encryption password"

const ENCRYPTED_ENTRY = {
  id: "vault-private",
  name: "Private",
  password: "",
  salt: "vault-salt-1",
  host: "sync-1.obsidian.md",
  encryption_version: 3,
}

// An escape sequence that erases the line, then a bell.
const LISTED_NAME_WITH_CONTROLS = "Notes\u001b[2K\u0007Mine"
const SHOWN_NAME_WITH_CONTROLS = "Notes\uFFFD[2K\uFFFDMine"

const readRequestBody = (init: RequestInit | undefined): Record<string, unknown> => {
  const body: unknown = JSON.parse(String(init?.body))

  if (typeof body !== "object" || body === null || Array.isArray(body)) {
    throw new Error("request body is not a JSON object")
  }
  return Object.fromEntries(Object.entries(body))
}

/**
 * Obsidian's API for an account: the listing returns `listing`, and the key
 * check accepts only the hash of CORRECT_PASSWORD. Records each key check's
 * request body.
 */
const createAccountFetch = (
  listing: unknown,
): { fetchFn: typeof fetch; keyChecks: Record<string, unknown>[] } => {
  const keyChecks: Record<string, unknown>[] = []
  const fetchFn: typeof fetch = async (input, init) => {
    const url = String(input)

    if (url === "https://api.obsidian.md/vault/list") return jsonResponse(listing)
    if (url !== "https://api.obsidian.md/vault/access") throw new Error(`unexpected URL ${url}`)
    const body = readRequestBody(init)
    keyChecks.push(body)
    return jsonResponse(body.keyhash === CORRECT_KEY_HASH ? {} : { error: REJECTION })
  }
  return { fetchFn, keyChecks }
}

describe("chooseVault without a Sync token", () => {
  it("asks for the vault name and an unchecked password", async () => {
    const scripted = createScriptedPrompts([" MyVault ", true, "typed-password"])

    const choice = await chooseVault(
      { syncToken: undefined },
      { prompts: scripted.prompts, fetchFn: fetchNever },
    )

    expect(choice).toEqual({ vaultName: "MyVault", vaultPassword: "typed-password" })
    expect(scripted.asked).toEqual([
      "Exact name of your Obsidian vault (case-sensitive):",
      "Does your vault use end-to-end encryption?",
      "Vault encryption password:",
    ])
  })

  it("asks again for an empty name", async () => {
    const scripted = createScriptedPrompts(["  ", "MyVault", false])

    const choice = await chooseVault(
      { syncToken: undefined },
      { prompts: scripted.prompts, fetchFn: fetchNever },
    )

    expect(choice).toEqual({ vaultName: "MyVault", vaultPassword: undefined })
    expect(scripted.errors).toEqual([
      "VAULT_NAME is required — it must match your vault name in Obsidian Sync.",
    ])
  })
})

describe("chooseVault when the vaults can't be listed", () => {
  it("warns with the reason and asks for the name", async () => {
    const fetchFn: typeof fetch = async () => new Response(null, { status: 503 })
    const scripted = createScriptedPrompts(["MyVault", false])

    const choice = await chooseVault(
      { syncToken: "sync-token" },
      { prompts: scripted.prompts, fetchFn },
    )

    expect(choice).toEqual({ vaultName: "MyVault", vaultPassword: undefined })
    expect(scripted.warnings).toEqual([
      "Couldn't list the vaults in your Obsidian account (HTTP Error 503), so type the vault's name instead.",
    ])
    expect(scripted.spinnerMessages).toEqual([
      "start: Looking up the vaults in your Obsidian account...",
      "stop: Could not list your vaults.",
    ])
  })

  it("warns that the account has no vault yet when the listing is empty", async () => {
    const { fetchFn } = createAccountFetch({ vaults: [], shared: [] })
    const scripted = createScriptedPrompts(["MyVault", false])

    const choice = await chooseVault(
      { syncToken: "sync-token" },
      { prompts: scripted.prompts, fetchFn },
    )

    expect(choice).toEqual({ vaultName: "MyVault", vaultPassword: undefined })
    expect(scripted.warnings).toEqual([
      "Your Obsidian account has no remote vaults yet. Create one in Obsidian's Sync settings, then type its name here.",
    ])
  })
})

describe("chooseVault with the account's vaults", () => {
  it("offers each vault with a hint for shared and encrypted ones", async () => {
    const { fetchFn } = createAccountFetch({
      vaults: [{ id: "a", name: "Notes", password: "server-held" }, ENCRYPTED_ENTRY],
      shared: [
        { id: "c", name: "Team", password: "server-held" },
        { ...ENCRYPTED_ENTRY, id: "d", name: "Team Private" },
      ],
    })
    const scripted = createScriptedPrompts(["0"])

    const choice = await chooseVault(
      { syncToken: "sync-token" },
      { prompts: scripted.prompts, fetchFn },
    )

    expect(choice).toEqual({ vaultName: "Notes", vaultPassword: undefined })
    expect(scripted.selectCalls).toEqual([
      {
        message: "Which vault should this server sync?",
        options: [
          { value: "0", label: "Notes" },
          { value: "1", label: "Private", hint: "end-to-end encrypted" },
          { value: "2", label: "Team", hint: "shared with you" },
          { value: "3", label: "Team Private", hint: "shared with you, end-to-end encrypted" },
        ],
        initialValue: "0",
      },
    ])
    expect(scripted.spinnerMessages).toEqual([
      "start: Looking up the vaults in your Obsidian account...",
      "stop: Found 4 vaults.",
    ])
  })

  it("shows a control character in a listed name as a replacement character", async () => {
    const { fetchFn } = createAccountFetch({
      shared: [{ id: "a", name: LISTED_NAME_WITH_CONTROLS, password: "server-held" }],
    })
    const scripted = createScriptedPrompts(["0"])

    const choice = await chooseVault(
      { syncToken: "sync-token" },
      { prompts: scripted.prompts, fetchFn },
    )

    // The server's Sync client still gets the name as listed.
    expect(choice).toEqual({ vaultName: LISTED_NAME_WITH_CONTROLS, vaultPassword: undefined })
    expect(scripted.selectCalls.map((selectCall) => selectCall.options)).toEqual([
      [{ value: "0", label: SHOWN_NAME_WITH_CONTROLS, hint: "shared with you" }],
    ])
  })

  it("refuses a name two vaults share, even when the shared one is picked, and asks the user to rename the one they own", async () => {
    const { fetchFn } = createAccountFetch({
      vaults: [
        { id: "a", name: "Notes", password: "server-held" },
        { id: "b", name: "Journal", password: "server-held" },
      ],
      shared: [{ id: "c", name: "Notes", password: "server-held" }],
    })
    const scripted = createScriptedPrompts(["2", "1"])

    const choice = await chooseVault(
      { syncToken: "sync-token" },
      { prompts: scripted.prompts, fetchFn },
    )

    expect(choice).toEqual({ vaultName: "Journal", vaultPassword: undefined })
    expect(scripted.errors).toEqual([
      '2 vaults in your account are named "Notes", and the server finds its vault by name. To sync one of them, rename a vault you own in Obsidian and run init again. Pick another vault, or press Ctrl-C to stop.',
    ])
  })

  it("sends the user to an owner when every vault sharing the name is shared with them", async () => {
    const { fetchFn } = createAccountFetch({
      vaults: [{ id: "b", name: "Journal", password: "server-held" }],
      shared: [
        { id: "c", name: "Notes", password: "server-held" },
        { id: "d", name: "Notes", password: "server-held" },
      ],
    })
    const scripted = createScriptedPrompts(["1", "0"])

    const choice = await chooseVault(
      { syncToken: "sync-token" },
      { prompts: scripted.prompts, fetchFn },
    )

    expect(choice).toEqual({ vaultName: "Journal", vaultPassword: undefined })
    expect(scripted.errors).toEqual([
      '2 vaults in your account are named "Notes", and the server finds its vault by name. To sync one of them, ask its owner to rename it in Obsidian, then run init again. Pick another vault, or press Ctrl-C to stop.',
    ])
  })

  it("refuses a shared name with a line break, so it never reaches the .env, and points at its owner", async () => {
    const { fetchFn } = createAccountFetch({
      shared: [
        { id: "a", name: "Notes\nMCP_AUTH_TOKEN=chosen", password: "server-held" },
        { id: "b", name: "Team", password: "server-held" },
      ],
    })
    const scripted = createScriptedPrompts(["0", "1"])

    const choice = await chooseVault(
      { syncToken: "sync-token" },
      { prompts: scripted.prompts, fetchFn },
    )

    expect(choice).toEqual({ vaultName: "Team", vaultPassword: undefined })
    expect(scripted.errors).toEqual([
      `"Notes\uFFFDMCP_AUTH_TOKEN=chosen" has a line break in its name, which the server's settings file cannot hold. Ask its owner to rename it in Obsidian, then run init again. Pick another vault, or press Ctrl-C to stop.`,
    ])
  })

  it("asks the user to rename their own vault whose name holds a line break", async () => {
    const { fetchFn } = createAccountFetch({
      vaults: [
        { id: "a", name: "Notes\rDraft", password: "server-held" },
        { id: "b", name: "Journal", password: "server-held" },
      ],
    })
    const scripted = createScriptedPrompts(["0", "1"])

    const choice = await chooseVault(
      { syncToken: "sync-token" },
      { prompts: scripted.prompts, fetchFn },
    )

    expect(choice).toEqual({ vaultName: "Journal", vaultPassword: undefined })
    expect(scripted.errors).toEqual([
      `"Notes\uFFFDDraft" has a line break in its name, which the server's settings file cannot hold. Rename it in Obsidian and run init again. Pick another vault, or press Ctrl-C to stop.`,
    ])
  })

  it("refuses a vault with an encryption version the Sync client can't open", async () => {
    const { fetchFn } = createAccountFetch({
      vaults: [
        { ...ENCRYPTED_ENTRY, name: "Newer", encryption_version: 4 },
        { id: "b", name: "Notes", password: "server-held" },
      ],
    })
    const scripted = createScriptedPrompts(["0", "1"])

    const choice = await chooseVault(
      { syncToken: "sync-token" },
      { prompts: scripted.prompts, fetchFn },
    )

    expect(choice).toEqual({ vaultName: "Notes", vaultPassword: undefined })
    expect(scripted.errors).toEqual([
      `"Newer" uses an encryption version (4) the server's Sync client can't open. Pick another vault, or press Ctrl-C to stop.`,
    ])
  })

  it("names the encryption version as unknown when the listing omits it", async () => {
    const { encryption_version: _encryptionVersion, ...entryWithoutVersion } = ENCRYPTED_ENTRY
    const { fetchFn } = createAccountFetch({
      vaults: [entryWithoutVersion, { id: "b", name: "Notes", password: "server-held" }],
    })
    const scripted = createScriptedPrompts(["0", "1"])

    const choice = await chooseVault(
      { syncToken: "sync-token" },
      { prompts: scripted.prompts, fetchFn },
    )

    expect(choice).toEqual({ vaultName: "Notes", vaultPassword: undefined })
    expect(scripted.errors).toEqual([
      `"Private" uses an encryption version (unknown) the server's Sync client can't open. Pick another vault, or press Ctrl-C to stop.`,
    ])
  })

  it("refuses an encrypted vault whose listing lacks its salt", async () => {
    const { salt: _salt, ...entryWithoutSalt } = ENCRYPTED_ENTRY
    const { fetchFn } = createAccountFetch({
      vaults: [entryWithoutSalt, { id: "b", name: "Notes", password: "server-held" }],
    })
    const scripted = createScriptedPrompts(["0", "1"])

    const choice = await chooseVault(
      { syncToken: "sync-token" },
      { prompts: scripted.prompts, fetchFn },
    )

    expect(choice).toEqual({ vaultName: "Notes", vaultPassword: undefined })
    expect(scripted.errors).toEqual([
      `Obsidian's listing for "Private" lacks the details the server's Sync client needs to open it. Pick another vault, or press Ctrl-C to stop.`,
    ])
  })

  it.each([
    {
      label: "a name two vaults share",
      vaults: [
        { id: "a", name: LISTED_NAME_WITH_CONTROLS, password: "server-held" },
        { id: "b", name: LISTED_NAME_WITH_CONTROLS, password: "server-held" },
        { id: "c", name: "Journal", password: "server-held" },
      ],
      picks: ["0", "2"],
      refusal: `2 vaults in your account are named "${SHOWN_NAME_WITH_CONTROLS}", and the server finds its vault by name. To sync one of them, rename a vault you own in Obsidian and run init again. Pick another vault, or press Ctrl-C to stop.`,
    },
    {
      label: "an encryption version the Sync client can't open",
      vaults: [
        { ...ENCRYPTED_ENTRY, name: LISTED_NAME_WITH_CONTROLS, encryption_version: 4 },
        { id: "c", name: "Journal", password: "server-held" },
      ],
      picks: ["0", "1"],
      refusal: `"${SHOWN_NAME_WITH_CONTROLS}" uses an encryption version (4) the server's Sync client can't open. Pick another vault, or press Ctrl-C to stop.`,
    },
    {
      label: "a listing that lacks the vault's key details",
      vaults: [
        { id: "a", name: LISTED_NAME_WITH_CONTROLS, password: "", encryption_version: 3 },
        { id: "c", name: "Journal", password: "server-held" },
      ],
      picks: ["0", "1"],
      refusal: `Obsidian's listing for "${SHOWN_NAME_WITH_CONTROLS}" lacks the details the server's Sync client needs to open it. Pick another vault, or press Ctrl-C to stop.`,
    },
  ])(
    "shows a control character as a replacement character when it refuses $label",
    async ({ vaults, picks, refusal }) => {
      const { fetchFn } = createAccountFetch({ vaults })
      const scripted = createScriptedPrompts(picks)

      const choice = await chooseVault(
        { syncToken: "sync-token" },
        { prompts: scripted.prompts, fetchFn },
      )

      expect(choice).toEqual({ vaultName: "Journal", vaultPassword: undefined })
      expect(scripted.errors).toEqual([refusal])
    },
  )
})

describe("chooseVault with an end-to-end encrypted vault", () => {
  /** The /vault/access fields every check of ENCRYPTED_ENTRY sends, apart from the key hash. */
  const PRIVATE_VAULT_CHECK = {
    token: "sync-token",
    vault_uid: "vault-private",
    host: "sync-1.obsidian.md",
    encryption_version: 3,
  }

  it("checks the password's key hash with Obsidian and keeps an accepted password", async () => {
    const { fetchFn, keyChecks } = createAccountFetch({ vaults: [ENCRYPTED_ENTRY] })
    const scripted = createScriptedPrompts(["0", CORRECT_PASSWORD])

    const choice = await chooseVault(
      { syncToken: "sync-token" },
      { prompts: scripted.prompts, fetchFn },
    )

    expect(choice).toEqual({ vaultName: "Private", vaultPassword: CORRECT_PASSWORD })
    expect(keyChecks).toEqual([{ ...PRIVATE_VAULT_CHECK, keyhash: CORRECT_KEY_HASH }])
    expect(scripted.spinnerMessages).toEqual([
      "start: Looking up the vaults in your Obsidian account...",
      "stop: Found 1 vault.",
      "start: Checking the password with Obsidian...",
      "stop: Password accepted.",
    ])
  })

  it("asks again after a password Obsidian rejects", async () => {
    const { fetchFn, keyChecks } = createAccountFetch({ vaults: [ENCRYPTED_ENTRY] })
    const wrongPassword = "wrong horse battery"
    // vault-key.test.ts pins deriveVaultKeyHash to the Sync client's own vectors.
    const wrongKeyHash = await deriveVaultKeyHash({
      password: wrongPassword,
      salt: ENCRYPTED_ENTRY.salt,
      encryptionVersion: 3,
    })
    const scripted = createScriptedPrompts(["0", wrongPassword, CORRECT_PASSWORD])

    const choice = await chooseVault(
      { syncToken: "sync-token" },
      { prompts: scripted.prompts, fetchFn },
    )

    expect(choice).toEqual({ vaultName: "Private", vaultPassword: CORRECT_PASSWORD })
    expect(scripted.errors).toEqual([`Obsidian did not accept that password: ${REJECTION}`])
    // The second check carries the second password's hash, not a reused one.
    expect(keyChecks).toEqual([
      { ...PRIVATE_VAULT_CHECK, keyhash: wrongKeyHash },
      { ...PRIVATE_VAULT_CHECK, keyhash: CORRECT_KEY_HASH },
    ])
    expect(scripted.spinnerMessages).toEqual([
      "start: Looking up the vaults in your Obsidian account...",
      "stop: Found 1 vault.",
      "start: Checking the password with Obsidian...",
      "stop: Password not accepted.",
      "start: Checking the password with Obsidian...",
      "stop: Password accepted.",
    ])
  })

  it("asks again for an empty password without checking it", async () => {
    const { fetchFn, keyChecks } = createAccountFetch({ vaults: [ENCRYPTED_ENTRY] })
    const scripted = createScriptedPrompts(["0", "", CORRECT_PASSWORD])

    const choice = await chooseVault(
      { syncToken: "sync-token" },
      { prompts: scripted.prompts, fetchFn },
    )

    expect(choice).toEqual({ vaultName: "Private", vaultPassword: CORRECT_PASSWORD })
    expect(scripted.errors).toEqual([
      '"Private" is end-to-end encrypted, so the server needs its password.',
    ])
    expect(keyChecks).toEqual([{ ...PRIVATE_VAULT_CHECK, keyhash: CORRECT_KEY_HASH }])
  })

  it("shows a control character in the vault's name as a replacement character when it asks again", async () => {
    const { fetchFn } = createAccountFetch({
      vaults: [{ ...ENCRYPTED_ENTRY, name: LISTED_NAME_WITH_CONTROLS }],
    })
    const scripted = createScriptedPrompts(["0", "", CORRECT_PASSWORD])

    const choice = await chooseVault(
      { syncToken: "sync-token" },
      { prompts: scripted.prompts, fetchFn },
    )

    expect(choice).toEqual({
      vaultName: LISTED_NAME_WITH_CONTROLS,
      vaultPassword: CORRECT_PASSWORD,
    })
    expect(scripted.errors).toEqual([
      `"${SHOWN_NAME_WITH_CONTROLS}" is end-to-end encrypted, so the server needs its password.`,
    ])
  })

  it("keeps the password unchecked, with a warning, when the check can't reach Obsidian", async () => {
    const fetchFn: typeof fetch = async (input) => {
      if (String(input) === "https://api.obsidian.md/vault/list") {
        return jsonResponse({ vaults: [ENCRYPTED_ENTRY] })
      }
      throw new Error("fetch failed")
    }
    const scripted = createScriptedPrompts(["0", "unchecked-password"])

    const choice = await chooseVault(
      { syncToken: "sync-token" },
      { prompts: scripted.prompts, fetchFn },
    )

    expect(choice).toEqual({ vaultName: "Private", vaultPassword: "unchecked-password" })
    expect(scripted.warnings).toEqual([
      "Couldn't check the password with Obsidian (fetch failed). It is saved unchecked, and a wrong password stops the server's first sync.",
    ])
    expect(scripted.spinnerMessages).toEqual([
      "start: Looking up the vaults in your Obsidian account...",
      "stop: Found 1 vault.",
      "start: Checking the password with Obsidian...",
      "stop: Could not check the password.",
    ])
  })
})
