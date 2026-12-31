/** Reads the names a path's entries are stored under, so the path checks
 *  judge the entry a path opens rather than its spelling.
 *  - The checks are readVisibleStoredPath's hidden check, memory-store's
 *    check of a memory file's stored name, isInsideProtectedFolderEntry and
 *    the file tools' note checks.
 *  - findNewNameCollision judges the name a path would create instead.
 *  - Some mounts open one entry under several spellings, and only the folder
 *    listing holds the stored one.
 *  - Identities come from lstat, so hidden-name and protected-folder checks
 *    judge a symlink by the link's own name. */
import { lstat, readdir } from "node:fs/promises"
import type { BigIntStats } from "node:fs"
import { join, relative, resolve } from "node:path"
import { caseFoldPath } from "../../utils/case-fold-path.js"
import { foldPathAsAnyDevice, isHiddenName } from "../obsidian-markdown/vault-paths.js"
import { isMissingPathError } from "../../utils/fs.js"
import { isErrnoException } from "../../utils/is-errno-exception.js"
import { leadsToServerFolder } from "./server-folders.js"

/** One entry's device and inode, read as bigints so no two compare equal by
 *  rounding. */
export type EntryIdentity = Readonly<{ dev: bigint; ino: bigint }>

/** A path's names as the vault stores them. */
export type StoredPath = Readonly<{
  /** One name per segment. A segment that does not exist yet keeps the
   *  spelling the caller sent, and so does every segment after it. */
  names: readonly string[]
  /** The identity of each existing segment, in order: the first
   *  `identities.length` names exist. */
  identities: readonly EntryIdentity[]
}>

/** The names a path would add to the vault: every name past its last existing
 *  entry, and none when the whole path exists. */
export const listNewNames = (storedPath: StoredPath): readonly string[] => {
  return storedPath.names.slice(storedPath.identities.length)
}

/** The errors that mean no entry can be at a path: nothing is there (ENOENT),
 *  a folder in the path is a file (ENOTDIR), or a name is longer than the
 *  filesystem stores (ENAMETOOLONG). The operation readStoredPath guards then
 *  fails on the same path with its own error. */
const NO_ENTRY_ERROR_CODES = ["ENOENT", "ENOTDIR", "ENAMETOOLONG"] as const

const readEntryOrNull = async (path: string): Promise<BigIntStats | null> => {
  try {
    return await lstat(path, { bigint: true })
  } catch (error) {
    const isNoEntryError = NO_ENTRY_ERROR_CODES.some((code) => isErrnoException(error, code))

    if (isNoEntryError) return null
    throw error
  }
}

/** The entry's identity, or null when no entry can be at the path. Any other
 *  error propagates. */
export const readIdentityOrNull = async (path: string): Promise<EntryIdentity | null> => {
  const stats = await readEntryOrNull(path)
  return stats ? { dev: stats.dev, ino: stats.ino } : null
}

/** True when both identities name one entry. Some mounts report inode 0 for
 *  every entry, so an inode of 0 matches nothing. */
export const isSameEntry = (first: EntryIdentity, second: EntryIdentity): boolean => {
  const sharesNonzeroInode = first.ino === second.ino && first.ino !== 0n
  return sharesNonzeroInode && first.dev === second.dev
}

/** The name the folder lists for the entry the requested name opens.
 *  - An exactly listed name is the stored name.
 *  - Otherwise each listed name is compared by identity, case-fold-equal names
 *    first, until a visible name matches. A hard link gives one entry several
 *    names, and atomicWriteFileExclusive links a dot-prefixed temp name to
 *    its target, so a hidden match counts only when no visible name carries
 *    the identity.
 *  - A listed name that disappears before its lstat is skipped.
 *  - Throws when no listed name carries the identity: the entry moved during
 *    the walk, or the mount reports inode 0. The message takes a filesystem
 *    error's form, which the path tools' "filesystem error code" entry
 *    covers. */
const findStoredName = async (params: {
  folderPath: string
  requestedName: string
  identity: EntryIdentity
  quotedPath: string
}): Promise<string> => {
  const { folderPath, requestedName, identity, quotedPath } = params
  const listedNames = await readdir(folderPath)

  if (listedNames.includes(requestedName)) return requestedName

  const foldedName = caseFoldPath(requestedName)
  const isCaseVariant = (listedName: string): boolean => caseFoldPath(listedName) === foldedName
  const candidateNames = [
    ...listedNames.filter(isCaseVariant),
    ...listedNames.filter((listedName) => !isCaseVariant(listedName)),
  ]

  // The scan keeps going after setting this, because a later visible match wins
  let firstHiddenMatch: string | undefined

  // Sequential, so the scan stops at the first visible match. The scan runs
  // only for a spelling the folder does not list.
  for (const candidateName of candidateNames) {
    const candidateIdentity = await readIdentityOrNull(join(folderPath, candidateName))

    if (!candidateIdentity || !isSameEntry(identity, candidateIdentity)) continue
    if (!isHiddenName(candidateName)) return candidateName
    firstHiddenMatch ??= candidateName
  }

  if (firstHiddenMatch) return firstHiddenMatch
  throw new Error(
    `ENOENT: "${quotedPath}" matches no name its folder lists; use the spelling a listing returns`,
  )
}

/** The path the walk's errors quote, relative to `rootPath` and in the
 *  spelling the caller sent. */
const toQuotedPath = (params: { rootPath: string; fullPath: string }): string => {
  return relative(resolve(params.rootPath), params.fullPath)
}

/** Whether a link leads to one of the server's own folders. Throws when its
 *  target cannot be checked. */
const linkLeadsToServerFolder = (params: { entryPath: string; quotedPath: string }): boolean => {
  try {
    return leadsToServerFolder(params.entryPath)
  } catch (error) {
    // A loop leads nowhere, and opening it fails with an error that names it.
    if (isErrnoException(error, "ELOOP")) return false
    // Node's message can hold the server's real path, so it stays in the cause.
    throw new Error(`path traversal blocked: "${params.quotedPath}" cannot resolve a link target`, {
      cause: error,
    })
  }
}

/** Walks a path from `rootPath`, one segment at a time, and returns each
 *  existing segment's stored name and identity.
 *  - `fullPath` lies below `rootPath`, never at it: resolveSafePath and
 *    resolveStoredPath return paths below the vault root, and memoryFilePath
 *    returns paths below the memory folder.
 *  - A folder listing that fails propagates its error. */
export const readStoredPath = async (params: {
  rootPath: string
  fullPath: string
}): Promise<StoredPath> => {
  const walkRoot = resolve(params.rootPath)
  const quotedPath = toQuotedPath(params)
  const requestedNames = quotedPath.split("/")
  const storedNames: string[] = []
  const identities: EntryIdentity[] = []

  // Each stored name sets the folder the next segment is listed in, so the
  // segments are read in order.
  for (const [index, requestedName] of requestedNames.entries()) {
    const folderPath = join(walkRoot, ...storedNames)
    const entryPath = join(folderPath, requestedName)
    const entry = await readEntryOrNull(entryPath)

    if (!entry) {
      return { names: [...storedNames, ...requestedNames.slice(index)], identities }
    }
    if (entry.isSymbolicLink() && linkLeadsToServerFolder({ entryPath, quotedPath })) {
      throw new Error(
        `path traversal blocked: "${quotedPath}" follows a link to the server's own files`,
      )
    }
    const identity = { dev: entry.dev, ino: entry.ino }

    storedNames.push(await findStoredName({ folderPath, requestedName, identity, quotedPath }))
    identities.push(identity)
  }
  return { names: storedNames, identities }
}

/** A folder's names, or none when no folder is at the path. The write or move
 *  then fails on that path with its own error. */
const listNamesOrNone = async (folderPath: string): Promise<string[]> => {
  try {
    return await readdir(folderPath)
  } catch (error) {
    if (isMissingPathError(error)) return []
    throw error
  }
}

/** A path that would be created, and the existing one that Obsidian Sync or some
 *  device can't tell from it (foldPathAsAnyDevice). Both start at the walk's
 *  root and end at the colliding name. `newPath` ends in the renamed entry's
 *  current name when the new spelling opens that entry. */
export type NewNameCollision = Readonly<{ newPath: string; existingPath: string }>

/** Compares the first name a path would create with its folder's other names.
 *  - Everything below that name is new as well, so nothing there can collide.
 *  - On a filesystem that ignores the difference itself, as a Mac's disk ignores
 *    letter case, the new spelling opens the existing entry. The walk then finds
 *    that entry, and there is no new name to compare.
 *  - `ignoredName` is a sibling to skip: the name a rename takes away. When the
 *    new spelling opens that entry, its stored name is compared instead, so a
 *    third spelling beside it is still found. */
export const findNewNameCollision = async (params: {
  rootPath: string
  storedPath: StoredPath
  ignoredName?: string | undefined
}): Promise<NewNameCollision | null> => {
  const { names, identities } = params.storedPath
  const opensIgnoredEntry =
    identities.length === names.length && names.at(-1) === params.ignoredName
  const comparedNameIndex = opensIgnoredEntry ? names.length - 1 : identities.length
  const comparedName = names[comparedNameIndex]

  if (!comparedName) return null

  const existingFolderNames = names.slice(0, comparedNameIndex)
  const foldedComparedName = foldPathAsAnyDevice(comparedName)
  /** Whether a name in the folder is another spelling of the compared name:
   *  equal to it once both are folded, but neither the compared name itself nor
   *  the ignored one. */
  const collidesWithComparedName = (listedName: string): boolean => {
    // comparedName itself can appear after the walk. The caller's own check for
    // an existing file answers that.
    const isOtherName = listedName !== comparedName && listedName !== params.ignoredName
    return isOtherName && foldPathAsAnyDevice(listedName) === foldedComparedName
  }
  const folderPath = join(resolve(params.rootPath), ...existingFolderNames)
  const listedNames = await listNamesOrNone(folderPath)
  const collidingName = listedNames.find(collidesWithComparedName)

  if (!collidingName) return null
  return {
    newPath: [...existingFolderNames, comparedName].join("/"),
    existingPath: [...existingFolderNames, collidingName].join("/"),
  }
}

/** The refusal for a path that names a hidden entry, by its spelling
 *  (resolveStoredPath) or by its stored names (readVisibleStoredPath), so
 *  both refuse with the one message the path tools document. */
export const hiddenPathBlockedMessage = (quotedPath: string): string => {
  return `hidden path blocked: "${quotedPath}" targets a hidden file or folder`
}

/** Runs readStoredPath and refuses the path when a stored name is hidden. */
export const readVisibleStoredPath = async (params: {
  vaultPath: string
  fullPath: string
}): Promise<StoredPath> => {
  const walkParams = { rootPath: params.vaultPath, fullPath: params.fullPath }
  const storedPath = await readStoredPath(walkParams)

  if (storedPath.names.some(isHiddenName)) {
    throw new Error(hiddenPathBlockedMessage(toQuotedPath(walkParams)))
  }
  return storedPath
}

/** Refuses the path when a stored name is hidden, for a caller that needs the
 *  refusal but not the names. */
export const assertVisibleStoredPath = async (params: {
  vaultPath: string
  fullPath: string
}): Promise<void> => {
  await readVisibleStoredPath(params)
}
