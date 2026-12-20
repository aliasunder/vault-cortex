/**
 * The key hash Obsidian Sync checks a vault password against, derived the
 * way the obsidian-headless CLI derives it during `ob sync-setup`. A copy of
 * the server's setup-mode derivation (src/vault-mcp/setup/utils/vault-key.ts):
 * the two packages share no code, so a Sync CLI bump re-verifies both
 * (CONTRIBUTING.md → Upgrading obsidian-headless).
 */

import { createHash, hkdf, scrypt } from "node:crypto"

import type { SupportedEncryptionVersion } from "./obsidian-api.js"

const KEY_LENGTH_BYTES = 32
const SCRYPT_COST = 32_768
const SCRYPT_BLOCK_SIZE = 8
const SCRYPT_PARALLELIZATION = 1
// scrypt needs 128 · N · r bytes, which at these parameters is exactly
// Node's default maxmem, so the call throws unless the limit is raised. Any
// limit above that need works, so the limit is twice the need.
const SCRYPT_MAX_MEMORY_BYTES = 128 * SCRYPT_COST * SCRYPT_BLOCK_SIZE * 2

const HKDF_INFO = "ObsidianKeyHash"

const deriveVaultKey = async (passwordBytes: Buffer, saltBytes: Buffer): Promise<Buffer> => {
  return new Promise((resolve, reject) => {
    scrypt(
      passwordBytes,
      saltBytes,
      KEY_LENGTH_BYTES,
      {
        N: SCRYPT_COST,
        r: SCRYPT_BLOCK_SIZE,
        p: SCRYPT_PARALLELIZATION,
        maxmem: SCRYPT_MAX_MEMORY_BYTES,
      },
      (error, derivedKey) => {
        if (error) reject(error)
        else resolve(derivedKey)
      },
    )
  })
}

/**
 * Lowercase hex, 64 characters. The hash verifies the vault password (the
 * salt is public in the vault listing), so it is never printed.
 */
export const deriveVaultKeyHash = async ({
  password,
  salt,
  encryptionVersion,
}: {
  password: string
  salt: string
  encryptionVersion: SupportedEncryptionVersion
}): Promise<string> => {
  // The Sync client normalizes both inputs, so a password typed with
  // combining characters derives the same key as its precomposed form.
  const passwordBytes = Buffer.from(password.normalize("NFKC"), "utf8")
  const saltBytes = Buffer.from(salt.normalize("NFKC"), "utf8")
  const key = await deriveVaultKey(passwordBytes, saltBytes)

  if (encryptionVersion === 0) {
    return createHash("sha256").update(key).digest("hex")
  }
  const hash = await new Promise<ArrayBuffer>((resolve, reject) => {
    hkdf("sha256", key, saltBytes, HKDF_INFO, KEY_LENGTH_BYTES, (error, derivedKey) => {
      if (error) reject(error)
      else resolve(derivedKey)
    })
  })
  return Buffer.from(hash).toString("hex")
}
