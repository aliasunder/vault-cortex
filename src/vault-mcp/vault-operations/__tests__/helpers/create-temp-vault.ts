import { mkdtemp, rm } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { onTestFinished } from "vitest"

/** Makes an empty vault folder whose name starts with `folderPrefix` in the
 *  system's temp folder, and removes it when the test ends. */
export const createTempVault = async (folderPrefix: string): Promise<string> => {
  const vaultPath = await mkdtemp(join(tmpdir(), folderPrefix))
  onTestFinished(() => rm(vaultPath, { recursive: true, force: true }))
  return vaultPath
}
