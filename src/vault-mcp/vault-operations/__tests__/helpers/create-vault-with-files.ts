import { mkdir, writeFile } from "node:fs/promises"
import { dirname, join } from "node:path"
import { createTempVault } from "./create-temp-vault.js"

/** A temporary vault that holds the given files, keyed by vault-relative path. */
export const createVaultWithFiles = async (
  files: Readonly<Record<string, string>>,
): Promise<string> => {
  const vaultPath = await createTempVault("vault-with-files-test-")
  for (const [path, content] of Object.entries(files)) {
    await mkdir(dirname(join(vaultPath, path)), { recursive: true })
    await writeFile(join(vaultPath, path), content, "utf8")
  }
  return vaultPath
}
