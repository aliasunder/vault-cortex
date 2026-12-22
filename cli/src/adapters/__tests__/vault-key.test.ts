import { describe, expect, it } from "vitest"

import { deriveVaultKeyHash } from "../vault-key.js"

// Made-up inputs, not a real account's.
const PASSWORD = "correct horse battery"
const SALT = "vault-salt-1"
// These hashes are not secrets. The pinned obsidian-headless CLI's own
// derivation functions produce them for the inputs above, and the server's
// setup-mode test pins the same values. Recompute them from the CLI on a
// version bump (CONTRIBUTING.md → Upgrading obsidian-headless).
// The hash for PASSWORD and SALT at encryption version 3, which version 2 shares.
const KEY_HASH_V3 = "60aa76a8ebdc3bd3fff0670081c08bc8056407f765a1c7b0918cc7077639a398" // gitleaks:allow
// The hash for PASSWORD and SALT at encryption version 0.
const KEY_HASH_V0 = "70e71fbaf4e6016807c7d24edd32dce10c0c1f7491ccea42a848f7d078990490" // gitleaks:allow
// The hash for "pässwörd" and "salt" at encryption version 3.
const NON_ASCII_KEY_HASH_V3 = "8d8534f8d78a42c892f4edb0b0c9adbb3554954bfab6c09d708c93aa8e633f5a" // gitleaks:allow

describe("deriveVaultKeyHash", () => {
  it("matches the Sync client's hash for encryption version 3", async () => {
    await expect(
      deriveVaultKeyHash({ password: PASSWORD, salt: SALT, encryptionVersion: 3 }),
    ).resolves.toBe(KEY_HASH_V3)
  })

  it("uses the same HKDF branch for version 2 as for version 3", async () => {
    await expect(
      deriveVaultKeyHash({ password: PASSWORD, salt: SALT, encryptionVersion: 2 }),
    ).resolves.toBe(KEY_HASH_V3)
  })

  it("hashes the derived key directly for encryption version 0", async () => {
    await expect(
      deriveVaultKeyHash({ password: PASSWORD, salt: SALT, encryptionVersion: 0 }),
    ).resolves.toBe(KEY_HASH_V0)
  })

  it("normalizes the password so combining characters derive the precomposed form's hash", async () => {
    const precomposed = "pässwörd"
    const decomposed = "pa\u0308sswo\u0308rd"
    expect(decomposed).not.toBe(precomposed)

    await expect(
      deriveVaultKeyHash({ password: precomposed, salt: "salt", encryptionVersion: 3 }),
    ).resolves.toBe(NON_ASCII_KEY_HASH_V3)
    await expect(
      deriveVaultKeyHash({ password: decomposed, salt: "salt", encryptionVersion: 3 }),
    ).resolves.toBe(NON_ASCII_KEY_HASH_V3)
  })

  it("derives a different hash for a different password", async () => {
    await expect(
      deriveVaultKeyHash({ password: "wrong horse battery", salt: SALT, encryptionVersion: 3 }),
    ).resolves.not.toBe(KEY_HASH_V3)
  })
})
