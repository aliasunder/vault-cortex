import { readdir, readFile, readlink } from "node:fs/promises"
import { join, relative } from "node:path"
import { readDescendantEntriesOrNull } from "../../../../utils/fs.js"

/** Everything on disk below a vault folder, hidden entries included, by
 *  vault-relative path: a file's text, `-> target` for a symlink, and an entry
 *  ending in "/" for a folder with nothing in it. */
export const readVaultTree = async (vaultPath: string): Promise<Record<string, string>> => {
  // A recursive readdir would enter symlinked folders.
  const entries = (await readDescendantEntriesOrNull(vaultPath)) ?? []
  const describedEntries = await Promise.all(
    entries.map(async (entry): Promise<[string, string][]> => {
      const fullPath = join(entry.parentPath, entry.name)
      const path = relative(vaultPath, fullPath)

      if (entry.isSymbolicLink()) return [[path, `-> ${await readlink(fullPath)}`]]
      if (!entry.isDirectory()) return [[path, await readFile(fullPath, "utf8")]]

      const isEmpty = (await readdir(fullPath)).length === 0
      return isEmpty ? [[`${path}/`, ""]] : []
    }),
  )
  return Object.fromEntries(describedEntries.flat())
}
