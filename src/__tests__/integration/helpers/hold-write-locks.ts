import { join } from "node:path"
import { withExclusiveFileLock } from "../../../utils/file-write-lock.js"

// Preloaded into a test server's process, where it takes the write lock on one
// fixture note and one fixture file and never releases them. The server then
// answers every write to either as it answers one that arrives while another
// is still running.
const vaultPath = process.env.VAULT_PATH

if (!vaultPath) throw new Error("VAULT_PATH is not set")

const lockedPaths = ["Projects/alpha.md", "test-data.txt"]
const writeThatNeverFinishes = (): Promise<never> => new Promise(() => {})

for (const lockedPath of lockedPaths) {
  void withExclusiveFileLock(join(vaultPath, lockedPath), writeThatNeverFinishes)
}
