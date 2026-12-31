import { join } from "node:path"
import { withExclusiveFileLock } from "../../../vault-mcp/vault-operations/file-write-lock.js"

// server-error-contracts.test.ts preloads this file into a test server. These
// locks are never released, so the server refuses every write to lockedPaths
// with "concurrent write in progress".
const vaultPath = process.env.VAULT_PATH

if (!vaultPath) throw new Error("VAULT_PATH is not set")

const lockedPaths = ["Projects/alpha.md", "test-data.txt"]
const writeThatNeverFinishes = (): Promise<never> => new Promise(() => {})

for (const lockedPath of lockedPaths) {
  void withExclusiveFileLock(join(vaultPath, lockedPath), writeThatNeverFinishes)
}
