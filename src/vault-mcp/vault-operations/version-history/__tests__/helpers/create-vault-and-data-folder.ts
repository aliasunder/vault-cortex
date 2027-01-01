import { mkdir, mkdtemp, rm } from "node:fs/promises"
import { tmpdir } from "node:os"
import { dirname, join } from "node:path"
import { onTestFinished } from "vitest"

/** Makes an empty vault and a data folder beside it, removed when the test ends.
 *  `dbPath` is where a history would lie in the data folder. */
export const createVaultAndDataFolder = async (): Promise<{
  vaultPath: string
  dbPath: string
}> => {
  const rootPath = await mkdtemp(join(tmpdir(), "version-history-"))
  onTestFinished(() => rm(rootPath, { recursive: true, force: true }))
  const vaultPath = join(rootPath, "vault")
  const dbPath = join(rootPath, "data", "history.db")
  await mkdir(vaultPath)
  await mkdir(dirname(dbPath))
  return { vaultPath, dbPath }
}
