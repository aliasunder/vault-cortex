import { join } from "node:path"
import { withExclusiveFileLock } from "../../../utils/file-write-lock.js"

// Preloaded into a test server's process, where it takes the write lock on one
// fixture note and one fixture file and never releases them. The server then
// answers every write to either as it answers one that arrives while another
// is still running.
const vaultPath = process.env.VAULT_PATH

if (!vaultPath) throw new Error("VAULT_PATH is not set")
for (const path of ["Projects/alpha.md", "test-data.txt"]) {
  void withExclusiveFileLock(join(vaultPath, path), () => new Promise<never>(() => {}))
}
