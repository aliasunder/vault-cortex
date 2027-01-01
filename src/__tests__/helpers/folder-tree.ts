/** Compares what stands in a folder before and after a call, so a test can show
 *  that nothing else in the folder changed. */
import { readdir, readFile, readlink } from "node:fs/promises"
import type { Dirent } from "node:fs"
import { join, relative } from "node:path"

/** What stands at each path below a folder: a file's bytes, a link's target, or
 *  that the path is a folder. The bytes are written as latin1, one character for
 *  each byte, because utf8 turns every invalid byte into the same character and
 *  two different images could then compare as equal. */
export type FolderTree = Readonly<Record<string, string>>

const describeEntry = async (entry: Dirent, fullPath: string): Promise<string> => {
  if (entry.isSymbolicLink()) return `link to ${await readlink(fullPath)}`
  if (entry.isDirectory()) return "folder"
  return `file: ${await readFile(fullPath, "latin1")}`
}

/** Reads every entry below the folder, hidden ones included. A link is not
 *  followed, so read the folder it leads to as a tree of its own. */
export const readFolderTree = async (folder: string): Promise<FolderTree> => {
  const entries = await readdir(folder, { recursive: true, withFileTypes: true })
  const describedPaths = await Promise.all(
    entries.map(async (entry) => {
      const fullPath = join(entry.parentPath, entry.name)
      return [relative(folder, fullPath), await describeEntry(entry, fullPath)] as const
    }),
  )
  return Object.fromEntries(describedPaths)
}

/** The sorted paths that were added, removed or changed between two trees. */
export const listChangedPaths = (before: FolderTree, after: FolderTree): string[] => {
  const allPaths = new Set([...Object.keys(before), ...Object.keys(after)])
  return [...allPaths].filter((path) => before[path] !== after[path]).toSorted()
}
