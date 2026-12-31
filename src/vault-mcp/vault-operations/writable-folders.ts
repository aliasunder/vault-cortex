/** The rule WRITABLE_FOLDERS sets: which paths the server may write, create or
 *  delete when its owner limits writes to listed folders.
 *  - Names are compared exactly, letter case included. A comparison that folded
 *    them, as isProtectedPath does, would let through more than the owner listed.
 *  - The two ways to store an accented letter count as one name, as in Obsidian.
 *    A Mac can store a folder in the way a keyboard does not type, and the owner
 *    could not see why the folder they listed is refused.
 *  - The check judges the names a path's entries are stored under, so a write
 *    runs it inside its own lock, before it reads or creates anything. Two
 *    callers hold no lock: making an upload link, because the save checks
 *    again, and the memory bootstrap, because it runs before any tool call. */
import { relative, resolve } from "node:path"
import { toComposedUnicode } from "../../utils/to-composed-unicode.js"
import { readVisibleStoredPath } from "./stored-path.js"
import type { StoredPath } from "./stored-path.js"

/** Every function that writes at a path it is given takes this limit as a
 *  required parameter, so a caller that leaves it out does not compile. The
 *  movers and the tag renamer take none: their tools are not served while a
 *  limit is set. */
export type WriteLimit = Readonly<{
  /** The folders that can be written, in vaultFolderName's spelling
   *  (config.ts), or null when every folder can be. */
  writableFolders: readonly string[] | null
}>

/** True when the path's names start with the folder's and go deeper. Names are
 *  compared as passed, so a caller folds or composes both sides first. An empty
 *  folder list holds nothing. */
export const isInsideFolderNames = (params: {
  pathNames: readonly string[]
  folderNames: readonly string[]
}): boolean => {
  const { pathNames, folderNames } = params
  const namesAFolder = folderNames.length > 0
  const isDeeperThanFolder = pathNames.length > folderNames.length
  const startsWithFolder = folderNames.every((name, index) => pathNames[index] === name)
  return namesAFolder && isDeeperThanFolder && startsWithFolder
}

/** How many names deep the deepest listed folder that holds the path lies, or 0
 *  when none does: 2 for "Drafts/Agent". The path's first names, that many, are
 *  the folder as the path spells it. */
export const findWritableFolderDepth = (params: {
  pathNames: readonly string[]
  writableFolders: readonly string[]
}): number => {
  const composedPathNames = params.pathNames.map(toComposedUnicode)
  const holdingFolderDepths = params.writableFolders
    .map((folder) => toComposedUnicode(folder).split("/"))
    .filter((folderNames) => isInsideFolderNames({ pathNames: composedPathNames, folderNames }))
    .map((folderNames) => folderNames.length)
  return Math.max(0, ...holdingFolderDepths)
}

/** True when notes can be written in the folder: no limit is set, or the folder
 *  is listed or lies inside a listed one. It compares the folder's spelling and
 *  reads no disk, so it decides which tools to serve and which writes a text may
 *  suggest, never whether one write may go ahead. */
export const isFolderWritable = (params: { folder: string } & WriteLimit): boolean => {
  const { folder, writableFolders } = params

  if (!writableFolders) return true

  const anyNoteNames = [...folder.split("/"), "note.md"]
  return findWritableFolderDepth({ pathNames: anyNoteNames, writableFolders }) > 0
}

/** Throws unless a listed folder holds the stored path and no symbolic link
 *  lies below that folder.
 *  - A link below the folder, a linked note or file included, can lead to any
 *    other place on the disk.
 *  - A listed folder that is a link itself, or lies below one, is accepted:
 *    the server's owner named it, and no tool can make or change a link. */
const assertInsideWritableFolder = (params: {
  storedPath: StoredPath
  quotedPath: string
  writableFolders: readonly string[]
}): void => {
  const { storedPath, quotedPath, writableFolders } = params
  const folderDepth = findWritableFolderDepth({ pathNames: storedPath.names, writableFolders })

  if (folderDepth === 0) {
    const listedFolders = writableFolders.map((folder) => `"${folder}"`).join(", ")
    throw new Error(
      `write blocked: "${quotedPath}" is outside the folders that can be written (${listedFolders})`,
    )
  }

  const hasLinkBelowFolder = storedPath.depthOfLastLink > folderDepth

  if (hasLinkBelowFolder) {
    throw new Error(`write blocked: "${quotedPath}" goes through a symbolic link`)
  }
}

/** Runs readVisibleStoredPath, then refuses a path the limit does not allow. */
export const readWritableStoredPath = async (
  params: { vaultPath: string; fullPath: string } & WriteLimit,
): Promise<StoredPath> => {
  const { vaultPath, fullPath, writableFolders } = params
  const storedPath = await readVisibleStoredPath({ vaultPath, fullPath })

  if (writableFolders) {
    const quotedPath = relative(resolve(vaultPath), fullPath)
    assertInsideWritableFolder({ storedPath, quotedPath, writableFolders })
  }
  return storedPath
}

/** Refuses a path the limit does not allow. With no limit it checks nothing, so
 *  a hidden path passes too: only a caller that refuses hidden paths itself may
 *  use it, as the memory store and the upload links do. */
export const assertWithinWriteLimit = async (
  params: { vaultPath: string; fullPath: string } & WriteLimit,
): Promise<void> => {
  if (!params.writableFolders) return
  await readWritableStoredPath(params)
}
