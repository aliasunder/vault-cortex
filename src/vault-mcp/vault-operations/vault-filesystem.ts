/** The vault's base I/O: path safety, atomic writes, and reading, writing,
 *  listing and deleting notes and files. */

import {
  chmod,
  writeFile,
  readdir,
  mkdir,
  open,
  unlink,
  rename,
  link,
  lstat,
  rm,
  rmdir,
} from "node:fs/promises"
import { createReadStream, createWriteStream } from "node:fs"
import { pipeline } from "node:stream/promises"
import { randomUUID } from "node:crypto"
import { availableParallelism } from "node:os"
import { join, dirname, relative, resolve, parse, posix, isAbsolute, sep } from "node:path"
import { describeError } from "../../utils/describe-error.js"
import { createGlobFilter } from "../../utils/glob-filter.js"
import { filterValidSymlinks } from "../../utils/filter-valid-symlinks.js"
import {
  lstatOrNull,
  readFileOrNull,
  readDescendantEntriesOrNull,
  statOrNull,
} from "../../utils/fs.js"
import { isErrnoException } from "../../utils/is-errno-exception.js"
import { mapWithConcurrency } from "../../utils/map-with-concurrency.js"
import { mtimeToIso } from "../../utils/mtime-to-iso.js"
import { withExclusiveFileLock, withFileLock } from "../../utils/file-write-lock.js"
import {
  findBodyStartLine,
  joinNoteKeepingBlock,
  OverwriteBlockedError,
  parseNote,
  replacePropertiesBlock,
  splitNoteKeepingBlock,
  splitPropertiesBlock,
  UnsupportedPropertiesBlockError,
} from "../obsidian-markdown/frontmatter.js"
import { mergePropertiesIntoBlock } from "../obsidian-markdown/properties-block-edits.js"
import {
  parseHeadings,
  findHeading,
  linesBeforeFirstHeading,
} from "../obsidian-markdown/headings.js"
import { parseLeadingCalloutSpan } from "../obsidian-markdown/callouts.js"
import type { LeadingCallout } from "../obsidian-markdown/callouts.js"
import { splitIntoLines, trimBlankEdgeLines } from "../obsidian-markdown/lines.js"
import {
  assertNewNameCharactersAllowed,
  describeNewNameLimits,
} from "../obsidian-markdown/name-characters.js"
import { assertNoControlCharacters } from "../../utils/assert-no-control-characters.js"
import { assertPathHasExtension } from "../../utils/assert-path-has-extension.js"
import { assertPathWithinMaxLength } from "../../utils/assert-path-within-max-length.js"
import { caseFoldPath } from "../../utils/case-fold-path.js"
import {
  hasHiddenPathSegment,
  toCanonicalVaultPath,
  toForwardSlashes,
  toPlainSpaces,
} from "../obsidian-markdown/vault-paths.js"
import type { TrashOption } from "./trash-config.js"
import {
  assertVisibleStoredPath,
  findNewNameCollision,
  hiddenPathBlockedMessage,
  isSameEntry,
  listNewNames,
  readIdentityOrNull,
  readStoredPath,
  readVisibleStoredPath,
} from "./stored-path.js"
import type { EntryIdentity, StoredPath } from "./stored-path.js"
import type { Logger } from "../../logger.js"

/** Throws on an absolute path. Vault paths are relative to the vault root,
 *  Obsidian's only form, so an absolute one is refused even when it lands
 *  inside the vault:
 *  - accepting it would tie behavior to the deployment's mount point;
 *  - a vault root whose name shadows a top-level folder (root "/vault",
 *    folder "vault/") would let one leading slash select the wrong file. */
export const assertRelativePath = (notePath: string): void => {
  if (!posix.isAbsolute(notePath)) return
  throw new Error(`absolute path blocked: "${notePath}" must be vault-relative`)
}

/** Refuses a path holding a NUL character. Node's file calls would reject one
 *  with a TypeError that no tool description's `Errors:` section names, so the
 *  refusal takes a filesystem error's form, which the path tools' "filesystem
 *  error code" entry covers. */
const assertPathHasNoNul = (notePath: string): void => {
  if (!notePath.includes("\u0000")) return
  throw new Error(`EINVAL: a path cannot contain a NUL character, '${notePath}'`)
}

/** Checks a path as sent, before anything normalizes or resolves it:
 *  - normalizing, resolve() and the case-folding applied to their result (the
 *    write-lock key, isProtectedPath) cost more than linear time on some
 *    crafted inputs;
 *  - the absolute-path check leads, so an absolute path gets that refusal
 *    whatever its length. */
const assertPathCanBeResolved = (notePath: string): void => {
  assertRelativePath(notePath)
  assertPathWithinMaxLength(notePath)
  assertPathHasNoNul(notePath)
}

/** Resolves a name the vault stores (from a listing, the search index, a link
 *  scan) as written, so a "\" stays a character of the name, as Linux stores
 *  it. A client's path goes through resolveSafePath instead. It throws on:
 *  - absolute paths;
 *  - paths longer than any filesystem accepts;
 *  - paths holding a NUL character, which no file name can hold;
 *  - traversal, and the vault root itself, which names no entry;
 *  - hidden paths (a hidden name in any segment; Obsidian ignores dot-prefixed names),
 *    checked on the resolved relative path so "./" and "../" normalize first,
 *    and before any fs access so no existence leaks.
 *  Internal ".obsidian/" config readers deliberately bypass this via direct
 *  readFile. */
export const resolveStoredPath = (vaultPath: string, storedPath: string): string => {
  assertPathCanBeResolved(storedPath)

  const vaultRoot = resolve(vaultPath)
  const resolvedPath = resolve(vaultRoot, storedPath)
  const pathFromVaultRoot = relative(vaultRoot, resolvedPath)
  const escapesVault =
    pathFromVaultRoot === ".." ||
    pathFromVaultRoot.startsWith(`..${sep}`) ||
    // On POSIX relative() always returns a relative path, but across drives
    // on Windows it can return an absolute one — this guard catches that.
    isAbsolute(pathFromVaultRoot)

  if (escapesVault) {
    throw new Error(`path traversal blocked: "${storedPath}" escapes vault root`)
  }

  if (resolvedPath === vaultRoot) {
    throw new Error(`path traversal blocked: "${storedPath}" resolves to the vault root`)
  }

  if (hasHiddenPathSegment(pathFromVaultRoot)) {
    throw new Error(hiddenPathBlockedMessage(storedPath))
  }

  return resolvedPath
}

/** Resolves a client's path within the vault with resolveStoredPath's checks,
 *  after reading every "\" as a folder separator, as Obsidian does. So
 *  "Projects\Plan.md" names "Projects/Plan.md" for every tool, "\etc\x.md" is
 *  refused as absolute, and errors quote the path with "/" separators. */
export const resolveSafePath = (vaultPath: string, clientPath: string): string => {
  return resolveStoredPath(vaultPath, toForwardSlashes(clientPath))
}

/** The canonical vault-relative form of a note path, the form prefix guards
 *  run on.
 *  - Separator variants and traversal segments collapse as
 *    toCanonicalVaultPath collapses them, so they can't evade a guard. Letter
 *    case and Unicode form stay as sent; isProtectedPath case-folds both.
 *  - Throws resolveSafePath's absolute, length, NUL, traversal and hidden
 *    errors for unsafe input. */
export const resolveVaultRelativePath = (params: {
  vaultPath: string
  notePath: string
}): string => {
  // The checks run on the input as sent, before toCanonicalVaultPath, for two
  // reasons:
  // - normalizing is a cost assertPathCanBeResolved exists to bound;
  // - normalizing drops a segment that ".." cancels, so a NUL in
  //   "a<NUL>/../b.md" would never reach resolveSafePath.
  // resolveSafePath repeats the checks on the normalized path, which is where
  // a "\"-led path such as "\etc\x.md" is refused as absolute.
  assertPathCanBeResolved(params.notePath)

  const normalizedInput = toCanonicalVaultPath(params.notePath)
  // resolveSafePath is called for its safety guards; its absolute result is
  // an intermediate, converted straight back to vault-relative.
  const resolvedPath = resolveSafePath(params.vaultPath, normalizedInput)
  return relative(resolve(params.vaultPath), resolvedPath)
}

/** Refuses a markdown note where a non-markdown file is expected, the one
 *  boundary between the note tools and the file tools.
 *  - `resolvedPath` is the path the operation acts on; `path` is quoted in
 *    the error.
 *  - The caller sets the letter case: a read passes `resolvedPath` as is, so
 *    a `.MD` file reads as text, and a write or a delete passes it lowercased. */
export const assertNotMarkdownNote = (params: { resolvedPath: string; path: string }): void => {
  if (!params.resolvedPath.endsWith(".md")) return
  throw new Error(`not a file: "${params.path}" is a markdown note`)
}

/** Matches a name ending in ".md", in any letter case, followed by any run of
 *  dots and spaces: a new name FAT and exFAT drives would store as a note. */
const SAVED_AS_NOTE_NAME_RE = /\.md[. ]*$/i

/** Refuses a path whose final name, once a write or a move creates it, FAT and
 *  exFAT drives would store as a note: those drives drop trailing dots and
 *  spaces, so `x.md.` is saved as `x.md`. The refusal holds even on a
 *  filesystem that would keep the name as given.
 *  - The message takes a filesystem error's form, which the path tools'
 *    "filesystem error code" entry covers. */
export const assertNewNameNotSavedAsNote = (params: {
  createdPath: string
  path: string
}): void => {
  if (!SAVED_AS_NOTE_NAME_RE.test(params.createdPath)) return
  throw new Error(
    `EINVAL: "${params.path}" would be saved as a note on FAT and exFAT drives; name the file without .md`,
  )
}

const foldNamesForProtectedCheck = (path: string): string[] => {
  const names = toPlainSpaces(caseFoldPath(path)).split("/")
  return names.map((name) => name.trim())
}

/** True when the path's names start with the folder's and go deeper. */
const isInsideFolderNames = (params: {
  pathNames: readonly string[]
  folderNames: readonly string[]
}): boolean => {
  const { pathNames, folderNames } = params
  const namesAFolder = folderNames.length > 0
  const isDeeperThanFolder = pathNames.length > folderNames.length
  const startsWithFolder = folderNames.every((name, index) => pathNames[index] === name)
  return namesAFolder && isDeeperThanFolder && startsWithFolder
}

/** The first names that put a folder setting in toCanonicalVaultPath's
 *  spelling at the vault root ("" or ".") or above it ("../Journal"). Such a
 *  setting names no folder inside the vault. */
const ROOT_OR_ABOVE_FIRST_NAMES: ReadonlySet<string> = new Set(["", ".", ".."])

/** True when a folder setting's first name puts it at the vault root or above. */
const namesRootOrAbove = (folder: string): boolean => {
  const [firstFolderName = ""] = folder.split("/")
  return ROOT_OR_ABOVE_FIRST_NAMES.has(firstFolderName)
}

/** The folded names of each protected folder setting, for the name checks below.
 *  - A setting can carry a whitespace-only name its folder on disk lacks: a
 *    daily-notes.json folder written as `Journal/ ` names `Journal`. So a
 *    setting gives its names as written and again with the empty names dropped.
 *  - A vault-root setting ("" or ".") or one above the root ("../Journal")
 *    protects nothing and gives none. Its first name is read untrimmed: the
 *    names are trimmed here, so a vault folder named " ", " ." or " .." would
 *    otherwise match such a setting, and nothing in that folder could be deleted
 *    or moved. A setting that names the vault folder " ." still protects it. */
const listFoldedProtectedNames = (protectedPaths: readonly string[]): string[][] => {
  return protectedPaths
    .filter((folder) => !namesRootOrAbove(folder))
    .flatMap((folder) => {
      const folderNames = foldNamesForProtectedCheck(folder)
      return [folderNames, folderNames.filter(Boolean)]
    })
}

/** True when the path sits under one of the protected folders (memory, daily
 *  notes). Both sides are folded the same way, name by name:
 *  - Letter case is folded, so a case-aliased spelling can't slip past the
 *    guard on a case-insensitive filesystem (macOS/Windows bind mounts).
 *  - No-break spaces compare as plain spaces, and whitespace at either end of
 *    each name is ignored. The env readers trim their settings and every
 *    reader returns plain spaces, as Obsidian names folders, so a folder whose
 *    stored name holds either still matches its setting. A sibling whose name
 *    differs from a protected folder's only in that whitespace is protected too.
 *  - The path's empty names are never dropped, so a file whose last name is
 *    only whitespace still counts as inside its folder.
 *  The folders must already be in toCanonicalVaultPath's spelling, from
 *  vaultFolderName (config.ts) and normalizePathSetting (vault-paths.ts).
 *  The path is the caller's, from resolveVaultRelativePath, or the stored
 *  names isInsideProtectedFolderEntry joins, where a "\" stays a character
 *  of its name. */
export const isProtectedPath = (params: {
  path: string
  protectedPaths: readonly string[]
}): boolean => {
  const pathNames = foldNamesForProtectedCheck(params.path)
  return listFoldedProtectedNames(params.protectedPaths).some((protectedNames) => {
    return isInsideFolderNames({ pathNames, folderNames: protectedNames })
  })
}

/** Whether a folder is a protected folder or sits in one, by name. Folded and
 *  matched as isProtectedPath does, which answers only for what is inside. */
export const isProtectedFolderOrInsideOne = (params: {
  folder: string
  protectedPaths: readonly string[]
}): boolean => {
  const { folder, protectedPaths } = params
  // Anything directly in the folder would be protected.
  return isProtectedPath({ path: `${folder}/entry`, protectedPaths })
}

/** Whether a protected folder lies below a folder, by name, so that moving the
 *  folder would move the protected one with it. */
const holdsProtectedFolder = (params: {
  folder: string
  protectedPaths: readonly string[]
}): boolean => {
  const outerFolderNames = foldNamesForProtectedCheck(params.folder)
  return listFoldedProtectedNames(params.protectedPaths).some((protectedNames) => {
    return isInsideFolderNames({ pathNames: protectedNames, folderNames: outerFolderNames })
  })
}

/** Whether a folder is a protected folder, sits in one, or holds one, by name.
 *  Moving such a folder would move protected notes. */
export const overlapsProtectedFolderByName = (params: {
  folder: string
  protectedPaths: readonly string[]
}): boolean => {
  return isProtectedFolderOrInsideOne(params) || holdsProtectedFolder(params)
}

/** A folder name with whitespace at either end removed, unless the trimmed
 *  name is a dot segment ("." or ".."): join would read it as the current or
 *  parent folder rather than as a folder name, so such a name keeps its
 *  written spelling. */
const toTrimmedFolderName = (name: string): string => {
  const trimmedName = name.trim()
  const trimsToDotSegment = trimmedName === "." || trimmedName === ".."
  return trimsToDotSegment ? name : trimmedName
}

/** A folder setting with each name trimmed (toTrimmedFolderName) and
 *  whitespace-only names dropped. isProtectedPath matches a setting such as
 *  `Journal/ ` to the folder this returns, `Journal`. */
const toTrimmedFolderSetting = (folder: string): string => {
  return folder.split("/").map(toTrimmedFolderName).filter(Boolean).join("/")
}

/** The protected folder settings to look up on disk, each as written and as
 *  toTrimmedFolderSetting spells it, without those at the vault root or above. */
const listProtectedFoldersToLookUp = (protectedPaths: readonly string[]): string[] => {
  const spellings = protectedPaths.flatMap((folder) => [folder, toTrimmedFolderSetting(folder)])
  return [...new Set(spellings)].filter((folder) => !namesRootOrAbove(folder))
}

/** Whether any of these entries is a folder that a protected folder setting
 *  opens, compared by device and inode. */
const includesProtectedFolder = async (params: {
  vaultPath: string
  identities: readonly EntryIdentity[]
  protectedPaths: readonly string[]
}): Promise<boolean> => {
  const { vaultPath, identities, protectedPaths } = params

  if (identities.length === 0) return false

  const vaultRoot = resolve(vaultPath)
  const protectedIdentitiesOrNull = await Promise.all(
    listProtectedFoldersToLookUp(protectedPaths).map((folder) => {
      return readIdentityOrNull(join(vaultRoot, folder))
    }),
  )
  const protectedIdentities = protectedIdentitiesOrNull.filter((identity) => identity !== null)
  return identities.some((identity) => {
    return protectedIdentities.some((protectedIdentity) => isSameEntry(protectedIdentity, identity))
  })
}

/** True when the stored path sits in a protected folder, judged by the
 *  entries the path opens. isProtectedPath on the caller's spelling compares
 *  names, and a mount can open one folder under names its fold keeps apart,
 *  so delete and move run both checks. This one is true when either holds:
 *  - The stored names pass isProtectedPath.
 *  - A folder on the stored path is the entry a protected folder setting
 *    opens, compared by device and inode.
 *  For the second:
 *  - Only the stored path's folders count, never its final segment.
 *  - Each setting is looked up as written and as toTrimmedFolderSetting
 *    spells it, because isProtectedPath matches both spellings to one folder.
 *  - A setting at the vault root or above is skipped, as isProtectedPath
 *    skips it, and so is a protected folder that does not exist.
 *  - Both sides come from lstat, so a symlinked folder is compared as the
 *    link, never as its target. */
export const isInsideProtectedFolderEntry = async (params: {
  vaultPath: string
  storedPath: StoredPath
  protectedPaths: readonly string[]
}): Promise<boolean> => {
  const { vaultPath, storedPath, protectedPaths } = params
  const { names, identities } = storedPath

  // A folder can be stored under a name the name check matches to its
  // setting while no lookup of the setting opens it, so the identity
  // comparison below would find nothing.
  if (isProtectedPath({ path: names.join("/"), protectedPaths })) return true

  const folderCount = names.length - 1
  return includesProtectedFolder({
    vaultPath,
    identities: identities.slice(0, folderCount),
    protectedPaths,
  })
}

/** Whether a folder is a protected folder, sits in one, or holds one, judged by
 *  the entries on disk as well as by its stored names. A mount can open one
 *  folder under names that the name check keeps apart. */
export const overlapsProtectedFolderOnDisk = async (params: {
  vaultPath: string
  storedPath: StoredPath
  protectedPaths: readonly string[]
}): Promise<boolean> => {
  const { vaultPath, storedPath, protectedPaths } = params
  const { names, identities } = storedPath

  if (overlapsProtectedFolderByName({ folder: names.join("/"), protectedPaths })) return true

  const isProtectedOrInsideOne = await includesProtectedFolder({
    vaultPath,
    identities,
    protectedPaths,
  })

  if (isProtectedOrInsideOne) return true

  // Not the last identity: when the folder is missing, that one is its parent's.
  const folderIdentity = identities.at(names.length - 1)

  if (!folderIdentity) return false

  // The folder holds a protected one when it is an entry on the way to it.
  const vaultRoot = resolve(vaultPath)
  // Every folder on the way to each protected one: `Life` and `Life/Journal`
  // for `Life/Journal`.
  const pathsToProtected = listProtectedFoldersToLookUp(protectedPaths).flatMap((folder) => {
    const folderNames = folder.split("/")
    return folderNames.map((_name, index) => folderNames.slice(0, index + 1).join("/"))
  })
  const identitiesOrNull = await Promise.all(
    [...new Set(pathsToProtected)].map((path) => readIdentityOrNull(join(vaultRoot, path))),
  )
  return identitiesOrNull.some((identity) => {
    return identity !== null && isSameEntry(identity, folderIdentity)
  })
}

/**
 * Removes the note's now-empty parent folders, walking up from the note's
 * directory toward — but never including — the vault root. Only a directory
 * with zero entries is removed, so a folder still holding any file (including a
 * hidden one like .DS_Store) is left in place and stops the walk.
 *
 * The delete/move that triggered the prune has already succeeded, so a failure
 * to remove a folder (permissions, a race, a vanished dir) is logged and ends
 * the walk rather than thrown — it never fails the tool call. An unsafe `path`
 * throws resolveStoredPath's absolute/length/NUL/traversal/hidden error before
 * any folder is touched. `path` is read as a stored name, because the trash
 * sweeper (trash-sweeper.ts) passes names from .trash/, and a "\" in one must
 * not move the walk to another folder.
 * Returns the number of folders removed.
 */
export const pruneEmptyParents = async (
  params: { vaultPath: string; path: string },
  logger: Logger,
): Promise<number> => {
  const vaultRoot = resolve(params.vaultPath)
  const start = dirname(resolveStoredPath(params.vaultPath, params.path))

  const pruneFrom = async (dir: string, removed: number): Promise<number> => {
    // Stop at the vault root (never remove it) and defend against the
    // filesystem root where dirname stops shrinking.
    if (dir === vaultRoot || dir === dirname(dir)) return removed
    try {
      const entries = await readdir(dir)

      // A non-empty folder means no ancestor can be empty either — stop here.
      if (entries.length > 0) return removed
      await rmdir(dir)
    } catch (error) {
      logger.warn("could not remove empty folder", {
        folder: relative(vaultRoot, dir),
        error: describeError(error),
      })
      return removed
    }
    return pruneFrom(dirname(dir), removed + 1)
  }

  return pruneFrom(start, 0)
}

/** The serializing-lock key that every check of new names for a vault shares. It
 *  is an in-memory key for file-write-lock's map, and it spells a hidden path no
 *  tool can open, so no entry's own lock uses it. */
const newEntryLockKey = (vaultPath: string): string => join(vaultPath, ".new-entry")

/** A path about to be created. */
type NewEntry = {
  vaultPath: string
  fullPath: string
  /** The name a rename takes away. */
  ignoredSiblingName?: string | undefined
  /** The vault path a move takes its note, file or folder from, whose characters
   *  its new names may keep. */
  sourcePath?: string | undefined
}

/** The work of checkNewNamesAndCreateParents, for a caller that holds its lock. */
const checkAndCreateParentsInsideLock = async (params: NewEntry): Promise<string[]> => {
  const { vaultPath, fullPath, sourcePath } = params
  const storedPath = await readStoredPath({ rootPath: vaultPath, fullPath })
  const collision = await findNewNameCollision({
    rootPath: vaultPath,
    storedPath,
    ignoredName: params.ignoredSiblingName,
  })

  if (collision) {
    throw new Error(
      `EEXIST: a device that ignores letter case can't keep "${collision.newPath}" apart from the existing "${collision.existingPath}"; use that spelling, or a name that differs in more than letter case`,
    )
  }

  const addedPath = listNewNames(storedPath).join("/")
  assertNewNameCharactersAllowed({ addedPath, sourcePath })
  await mkdir(dirname(fullPath), { recursive: true })
  return describeNewNameLimits({ addedPath, sourcePath })
}

/** Checks the names a path would add to the vault, then creates the path's
 *  missing folders. Returns the advisories for the allowed names, which the
 *  tool's result adds (describeNewNameLimits). Two kinds of new name are refused:
 *  - A second spelling of an existing name. Obsidian Sync loses one of two names
 *    that differ only in letter case: a device that ignores letter case saves
 *    both into one file and uploads it over the first.
 *  - A name holding a character name-characters.ts refuses. The second spelling
 *    is judged first, because its message names the spelling to use.
 *
 *  How it works:
 *  - The checks and the folder creation share one lock per vault. "Notes/a.md"
 *    and "notes/b.md" have separate file locks, so two calls could otherwise
 *    both pass the checks and create both folders.
 *  - The caller must hold the file lock on `fullPath`. That lock's key is
 *    case-folded, so two spellings of one whole path are never checked at once,
 *    and this lock can end before the file is created. A lock on a new folder
 *    does not cover the paths below it, so a folder goes through
 *    checkNewNamesAndMoveFolder.
 *  - The messages start with an error code, as a Node filesystem error's do, so
 *    the tools' FILESYSTEM_ERROR_ENTRY covers them. The errors carry no `code`,
 *    so a caller that catches EEXIST from the folder creation lets them through. */
export const checkNewNamesAndCreateParents = async (params: NewEntry): Promise<string[]> => {
  return withFileLock(newEntryLockKey(params.vaultPath), () => {
    return checkAndCreateParentsInsideLock(params)
  })
}

/** Moves a folder to a path that is new to the vault, in this order:
 *    1. checkBeforeCreatingParents, the caller's last look at both paths. It
 *       runs first, so its refusal leaves no new parent folder behind.
 *    2. The checks of the new names, as checkNewNamesAndCreateParents makes them.
 *    3. The creation of the missing parent folders.
 *    4. renameIntoPlace, the caller's rename of the folder.
 *  Returns the advisories for the allowed names.
 *
 *  All four run under the lock that every check of a new name takes, because the
 *  file lock on a folder's path does not cover the paths below it. Otherwise a
 *  note written to "notes/b.md" between the check of a new "Notes" and the rename
 *  would leave the vault with both spellings. */
export const checkNewNamesAndMoveFolder = async (
  params: NewEntry & {
    checkBeforeCreatingParents: () => Promise<void>
    renameIntoPlace: () => Promise<void>
  },
): Promise<string[]> => {
  return withFileLock(newEntryLockKey(params.vaultPath), async () => {
    await params.checkBeforeCreatingParents()
    const advisories = await checkAndCreateParentsInsideLock(params)
    await params.renameIntoPlace()
    return advisories
  })
}

/** The temp file a save writes beside its target: a dot, a UUID and ".tmp".
 *  - The leading dot hides it, so Obsidian Sync and the file watcher never
 *    open a file the save is about to rename away; file-watcher.ts ignores
 *    every dot-prefixed path.
 *  - Its name is 41 bytes (a 36-character UUID plus the dot and ".tmp")
 *    whatever the target's name, so a target named near the filesystem's
 *    per-name limit (255 bytes on ext4) still saves.
 *  - It stays in the target's folder, so the rename or link that follows
 *    never crosses filesystems. */
export const tempSavePath = (filePath: string): string => {
  return join(dirname(filePath), `.${randomUUID()}.tmp`)
}

/** Removes a save's temp file. A failed removal is logged, not thrown, so the
 *  caller's own failure is the one that propagates. */
const removeTempFile = async (tmpPath: string, logger: Logger): Promise<void> => {
  try {
    await rm(tmpPath, { force: true })
  } catch (cleanupError) {
    logger.warn("failed to remove temp file", {
      path: tmpPath,
      error: describeError(cleanupError),
    })
  }
}

/** Removes the empty file that reserved a name, after the rename onto it failed.
 *  A file with content stays. A network disk can report a failure for a rename it
 *  carried out, and that file is then the only copy. */
const removeEmptyReservation = async (reservedPath: string, logger: Logger): Promise<void> => {
  try {
    const reservedStats = await lstatOrNull(reservedPath)

    if (reservedStats?.size === 0) await rm(reservedPath, { force: true })
  } catch (cleanupError) {
    logger.warn("failed to remove reservation placeholder", {
      path: reservedPath,
      error: describeError(cleanupError),
    })
  }
}

// Read, write and execute for owner, group and others. A save never copies the
// setuid, setgid or sticky bits onto the file it writes.
const PERMISSION_BITS = 0o777

/** The mode a moved note or copied file takes at its new name, from the
 *  source's mode:
 *  - The owner's bits and the group's and others' read and execute bits carry
 *    over.
 *  - Group and other write never carry, because a new file never grants them
 *    and the new name can sit in a folder another group owns.
 *  - Owner read is always on, because the server owns the new file and has to
 *    read it, where the source may have been readable to it through its group
 *    alone. */
export const carriedMode = (sourceMode: number): number => {
  return (sourceMode & 0o755) | 0o400
}

/**
 * Stages content to a unique temp file, then renames over the target.
 * `rename` is atomic on the same filesystem, so the target is never
 * truncated — readers (notably the obsidian-sync container) see either the old
 * content or the new content, never a 0-byte or partial write.
 *
 * Overwrites an existing target; use `atomicWriteFileExclusive` when the file
 * must not already exist. Text content is saved as UTF-8, bytes as given.
 */
export const atomicWriteFile = async (
  params: { filePath: string; content: string | Uint8Array },
  logger: Logger,
): Promise<void> => {
  const tmpPath = tempSavePath(params.filePath)

  // The temp file takes the target's permission bits, so an edit keeps a
  // private file private and an executable script runnable; the process umask
  // still removes its own bits.
  const targetStats = await statOrNull(params.filePath)
  const modeOption = targetStats ? { mode: targetStats.mode & PERMISSION_BITS } : {}

  try {
    await writeFile(tmpPath, params.content, { encoding: "utf8", ...modeOption })
    await rename(tmpPath, params.filePath)
  } catch (err) {
    // A failed write never strands its temp file
    await removeTempFile(tmpPath, logger)
    throw err
  }
}

/**
 * Like {@link atomicWriteFile}, but **exclusive** (no-clobber): fails with
 * `EEXIST` if the target already exists instead of overwriting it, as POSIX
 * `O_EXCL` and Node's `'wx'` flag do, for a destination that must be new, such
 * as a moved note's new path. publishStagedFileExclusive, below, does the work:
 * - Where hard links work, the file is linked into place, so the check and the
 *   write are one step and nothing can arrive in between.
 * - Where they do not (`hardLinksSupported` is `false` on a Windows-drive Docker
 *   bind mount, or the disk refuses the link), renameToReservedName reserves
 *   the name first, and a writer outside the server that replaces the
 *   reservation before the rename is overwritten.
 */
export const atomicWriteFileExclusive = async (
  params: {
    filePath: string
    content: string | Uint8Array
    hardLinksSupported: boolean
    mode?: number
  },
  logger: Logger,
): Promise<void> => {
  await publishStagedFileExclusive(
    {
      filePath: params.filePath,
      hardLinksSupported: params.hardLinksSupported,
      mode: params.mode,
      stage: async (tmpPath, createOption) => {
        await writeFile(tmpPath, params.content, { encoding: "utf8", ...createOption })
      },
    },
    logger,
  )
}

/** Like {@link atomicWriteFileExclusive}, with another file's bytes as the
 *  content: they are streamed into the staged temp file, so a file of any size
 *  is copied without being held in memory or decoded. */
export const atomicCopyFileExclusive = async (
  params: { sourcePath: string; filePath: string; hardLinksSupported: boolean; mode?: number },
  logger: Logger,
): Promise<void> => {
  await publishStagedFileExclusive(
    {
      filePath: params.filePath,
      hardLinksSupported: params.hardLinksSupported,
      mode: params.mode,
      stage: async (tmpPath, createOption) => {
        await pipeline(
          createReadStream(params.sourcePath),
          createWriteStream(tmpPath, createOption),
        )
      },
    },
    logger,
  )
}

/** A filesystem that refuses Unix modes (vfat, SMB) keeps the staged file
 *  and logs a warning, because the write itself succeeded. */
const setStagedMode = async (
  params: { tmpPath: string; filePath: string; mode: number },
  logger: Logger,
): Promise<void> => {
  try {
    await chmod(params.tmpPath, params.mode)
  } catch (error) {
    logger.warn(
      "the filesystem refused the requested mode; the staged file keeps its create mode",
      {
        path: params.filePath,
        error: describeError(error),
      },
    )
  }
}

/** Reserves `toPath` with an empty `'wx'` file, then renames `fromPath` over
 *  it. Unlike a plain rename, which replaces what is there, it throws `EEXIST`
 *  when something is at `toPath` before the reservation. */
export const renameToReservedName = async (
  params: { fromPath: string; toPath: string },
  logger: Logger,
): Promise<void> => {
  // Reserve the target atomically (O_EXCL) — it throws EEXIST if the target
  // exists, with no separate check for a concurrent writer to slip past. The
  // rename below replaces whatever is at the target, so a writer outside the
  // server that replaces the empty placeholder in between is overwritten.
  await writeFile(params.toPath, "", { flag: "wx" })
  try {
    await rename(params.fromPath, params.toPath)
  } catch (renameError) {
    // The reservation took but the rename failed — drop the placeholder so a
    // failed write never strands a 0-byte file at the destination.
    await removeEmptyReservation(params.toPath, logger)
    throw renameError
  }
}

/** Runs `stage` to fill a temp name beside `filePath`, then publishes it at
 *  `filePath` without replacing a file already there.
 *  - It publishes by `link` where hard links work, and by renameToReservedName
 *    where they do not: when `hardLinksSupported` is false, or when the link
 *    fails for any reason but a taken name.
 *  - With `mode`, the staged file is set to exactly that mode before the
 *    publish, because a create loses the bits the umask strips. No mode is
 *    ever set on the published name, because another writer can replace that
 *    name at any moment, and a chmod there would change that writer's file.
 *  - `stage` creates the temp name with the `createOption` it is given, so the
 *    temp file is never more open than `mode`, even before that chmod.
 *  - The temp name is always removed afterwards. */
const publishStagedFileExclusive = async (
  params: {
    filePath: string
    hardLinksSupported: boolean
    mode: number | undefined
    stage: (tmpPath: string, createOption: { mode?: number }) => Promise<void>
  },
  logger: Logger,
): Promise<void> => {
  const { hardLinksSupported, mode } = params
  const tmpPath = tempSavePath(params.filePath)
  // A mode of 0 is a mode, so only a missing one takes the umask default.
  const createOption = mode === undefined ? {} : { mode }
  try {
    await params.stage(tmpPath, createOption)

    if (mode !== undefined) {
      await setStagedMode({ tmpPath, filePath: params.filePath, mode }, logger)
    }

    if (hardLinksSupported) {
      try {
        // Atomic no-clobber create — link throws EEXIST if filePath exists.
        await link(tmpPath, params.filePath)
        return
      } catch (linkError) {
        if (isErrnoException(linkError, "EEXIST")) throw linkError

        // Any other failure means the link could not be made here, as on a
        // disk without hard links (FAT, exFAT, some network mounts). The
        // reservation below needs no link, and it fails with its own error
        // when the cause was something else, such as the folder's permissions.
        logger.warn("could not hard-link the saved file, so it is reserved and renamed instead", {
          path: params.filePath,
          error: describeError(linkError),
        })
      }
    }

    await renameToReservedName({ fromPath: tmpPath, toPath: params.filePath }, logger)
  } finally {
    // Always drop the temp file. After a link it is a second name for the
    // target, so removing it leaves the target alone; after the rename it is
    // already gone.
    await removeTempFile(tmpPath, logger)
  }
}

/** Thrown when no note exists at the path, so a caller can tell a missing note
 *  from one that cannot be read. */
export class NoteNotFoundError extends Error {}

/** A missing note throws NoteNotFoundError with the vault-relative path the
 *  caller passed. A path that opens a hidden entry is refused before the
 *  read. A caller that writes holds the note's write lock. */
export const readExistingNote = async ({
  vaultPath,
  fullPath,
  path,
}: {
  vaultPath: string
  fullPath: string
  path: string
}): Promise<string> => {
  await assertVisibleStoredPath({ vaultPath, fullPath })
  const content = await readFileOrNull(fullPath)

  if (content === null) {
    throw new NoteNotFoundError(`note not found: "${path}"`)
  }
  return content
}

/** Merges properties into the block of a note an overwrite replaces the body
 *  of. A refused merge becomes an OverwriteBlockedError, so the tool layer can
 *  tell it from a refused property update. */
const mergePropertiesForOverwrite = (params: {
  textBeforeBody: string
  updates: Record<string, unknown>
}): string => {
  try {
    return mergePropertiesIntoBlock(params)
  } catch (error) {
    if (!(error instanceof UnsupportedPropertiesBlockError)) throw error
    throw new OverwriteBlockedError({ message: error.message, kind: error.kind, cause: error })
  }
}

/** Combines body + frontmatter into a note string. When the file already exists, its properties block is kept, with any frontmatter merged into it; keys set to null are removed. */
const serializeNote = (
  existing: string | null,
  body: string,
  frontmatter?: Record<string, unknown>,
): string => {
  // A new note has no block, like an empty file, and a merge into no block leaves
  // out the keys the caller set to null
  const { textBeforeBody } = splitNoteKeepingBlock(existing ?? "")

  if (!frontmatter) return joinNoteKeepingBlock({ textBeforeBody, body })

  const mergedTextBeforeBody = mergePropertiesForOverwrite({ textBeforeBody, updates: frontmatter })
  return joinNoteKeepingBlock({ textBeforeBody: mergedTextBeforeBody, body })
}

// ── Exported functions ──────────────────────────────────────────

/** Reads a .md note by relative path. Returns raw content including frontmatter. */
const readNote = async (
  params: { vaultPath: string; path: string },
  logger: Logger,
): Promise<string> => {
  assertPathHasExtension(params.path, ".md")
  const fullPath = resolveSafePath(params.vaultPath, params.path)
  const content = await readExistingNote({
    vaultPath: params.vaultPath,
    fullPath,
    path: params.path,
  })
  logger.info("read note", { path: params.path })
  return content
}

/** One heading and the exact UTF-8 byte length returned by a section read. */
type HeadingOutline = Readonly<{
  level: number
  text: string
  bytes: number
}>

/** The optional leading fields are omitted when absent and never overlap. */
type NoteOutline = Readonly<{
  bytes: number
  modified: string
  leading_callout?: LeadingCallout
  leading_content?: string
  /** Deepest level in the whole note, omitted when it has no headings. */
  max_heading_level?: number
  /** How many headings the filters left out, omitted when none. */
  headings_omitted?: number
  headings: HeadingOutline[]
}>

const DEEPEST_MARKDOWN_HEADING_LEVEL = 6

/** Makes heading texts comparable in any letter case. It lowercases, then uppercases,
 *  because neither step does that alone:
 *  - Lowercasing alone turns "ΚΟΣ" into "κος" and "ΚΟΣΜΟΣ" into "κοσμος", because "Σ"
 *    becomes "ς" at the end of a word and "σ" inside it, so that prefix would miss that
 *    heading. `caseFoldPath` ends in lowercase, so it would miss it too.
 *  - Uppercasing alone leaves "ẞ" as it is but turns "ß" into "SS". */
const foldHeadingLetterCase = (text: string): string => text.toLowerCase().toUpperCase()

/** Returns file metadata and the note's headings without section bodies, plus visible content above the first heading.
 *  `headingDepth` (the deepest level listed) and `headingPrefix` (in any letter case) narrow `headings` alone. */
const readNoteOutline = async (
  params: {
    vaultPath: string
    path: string
    headingDepth?: number | undefined
    headingPrefix?: string | undefined
  },
  logger: Logger,
): Promise<NoteOutline> => {
  // The defaults keep every heading, so a read without filters needs no branch of its own
  const { headingDepth = DEEPEST_MARKDOWN_HEADING_LEVEL, headingPrefix = "" } = params
  assertPathHasExtension(params.path, ".md")
  const fullPath = resolveSafePath(params.vaultPath, params.path)
  await assertVisibleStoredPath({ vaultPath: params.vaultPath, fullPath })
  const [content, fileStats] = await Promise.all([readFileOrNull(fullPath), statOrNull(fullPath)])

  if (content === null || fileStats === null) {
    throw new NoteNotFoundError(`note not found: "${params.path}"`)
  }

  // The outline returns no properties, so the block is split off without being read
  const lines = splitIntoLines(splitPropertiesBlock(content).body)
  const headings = parseHeadings(lines)
  const calloutSpan = parseLeadingCalloutSpan(lines)

  // linesBeforeFirstHeading returns a prefix of `lines`, so the callout span's
  // line indices filter it directly; a callout below the first heading lies
  // past the prefix and filters nothing.
  const leadingLines = linesBeforeFirstHeading(lines, headings)
  const leadingLinesOutsideCallout = leadingLines.filter(
    (_line, index) =>
      calloutSpan === null || index < calloutSpan.startLine || index >= calloutSpan.endLine,
  )
  const leadingContent = trimBlankEdgeLines(leadingLinesOutsideCallout).join("\n")

  const foldedPrefix = foldHeadingLetterCase(headingPrefix)
  const listedHeadings = headings.filter((heading) => {
    return (
      heading.level <= headingDepth && foldHeadingLetterCase(heading.text).startsWith(foldedPrefix)
    )
  })
  const headingsOmitted = headings.length - listedHeadings.length
  const maxHeadingLevel = headings.reduce((deepest, { level }) => Math.max(deepest, level), 0)

  const headingOutlines = listedHeadings.map((heading) => {
    // The section span runs from the heading line up to, but not including,
    // bodyEndLine (the same span a section read returns), so the size hint
    // matches what reading it would cost.
    const sectionText = lines.slice(heading.startLine, heading.bodyEndLine).join("\n")
    return {
      level: heading.level,
      text: heading.text,
      bytes: Buffer.byteLength(sectionText, "utf8"),
    }
  })
  const totalSectionBytes = headingOutlines.reduce((sum, section) => sum + section.bytes, 0)
  logger.info("read note outline", {
    path: params.path,
    headingCount: headingOutlines.length,
    headingsOmitted,
    hasCallout: calloutSpan !== null,
    hasLeadingContent: leadingContent !== "",
    fileBytes: fileStats.size,
    totalSectionBytes,
  })
  // Each optional key is omitted when it has nothing to say, rather than sent as null or 0.
  return {
    bytes: fileStats.size,
    modified: mtimeToIso(fileStats.mtimeMs),
    ...(calloutSpan ? { leading_callout: calloutSpan.callout } : {}),
    ...(leadingContent ? { leading_content: leadingContent } : {}),
    ...(maxHeadingLevel ? { max_heading_level: maxHeadingLevel } : {}),
    ...(headingsOmitted ? { headings_omitted: headingsOmitted } : {}),
    headings: headingOutlines,
  }
}

/**
 * Returns a single section of a note: the heading line plus its body, through
 * the next heading of the same-or-higher level (child headings included) —
 * the exact span vault_patch_note targets. Frontmatter is excluded.
 */
const readNoteSection = async (
  params: {
    vaultPath: string
    path: string
    heading: string
    headingLevel?: number | undefined
  },
  logger: Logger,
): Promise<string> => {
  assertPathHasExtension(params.path, ".md")
  const fullPath = resolveSafePath(params.vaultPath, params.path)
  const content = await readExistingNote({
    vaultPath: params.vaultPath,
    fullPath,
    path: params.path,
  })
  // A section read returns no properties, so the block is split off without being read
  const lines = splitIntoLines(splitPropertiesBlock(content).body)
  const headings = parseHeadings(lines)
  const target = findHeading({
    headings,
    text: params.heading,
    level: params.headingLevel,
    bodyStartFileLine: findBodyStartLine(content),
  })
  logger.info("read note section", {
    path: params.path,
    heading: target.text,
  })
  return lines.slice(target.startLine, target.bodyEndLine).join("\n")
}

/** A block holding a list or a single value returns `{}`; YAML the parser
 *  cannot read throws. */
const readNoteProperties = async (
  params: { vaultPath: string; path: string },
  logger: Logger,
): Promise<Record<string, unknown>> => {
  assertPathHasExtension(params.path, ".md")
  const fullPath = resolveSafePath(params.vaultPath, params.path)
  const content = await readExistingNote({
    vaultPath: params.vaultPath,
    fullPath,
    path: params.path,
  })
  logger.info("read note properties", { path: params.path })
  return parseNote(content).data
}

/** The properties a write merges in: the caller's, followed by each default a
 *  new note takes whose key the caller left out. A key the caller sends wins
 *  with any value, null included. Writing over an existing note takes no
 *  defaults. */
const propertiesToWrite = (params: {
  isNewNote: boolean
  body: string
  properties: Record<string, unknown> | undefined
  newNoteProperties: Record<string, unknown> | undefined
}): Record<string, unknown> | undefined => {
  const { isNewNote, body, properties, newNoteProperties } = params

  // A body that opens with its own properties block becomes the new note's
  // block, so a default written above it would push that block down into the
  // body as text.
  const bodyHasOwnBlock = splitNoteKeepingBlock(body).textBeforeBody !== ""

  if (!isNewNote || !newNoteProperties || bodyHasOwnBlock) return properties

  const callerProperties = properties ?? {}
  const defaultsLeftOut = Object.entries(newNoteProperties).filter(([key]) => {
    return !Object.hasOwn(callerProperties, key)
  })
  return { ...callerProperties, ...Object.fromEntries(defaultsLeftOut) }
}

/** Refuses an existing note unless overwrite is set.
 *  - A new note is saved without replacing a file at its path, so a note
 *    Obsidian Sync delivers after the existence check below is refused as
 *    existing, even with overwrite.
 *  - `newNoteProperties` apply only to a new note.
 *  - `advisories` says what some devices or links can't do with a name the
 *    write added. */
const writeNote = async (
  params: {
    vaultPath: string
    path: string
    body: string
    properties?: Record<string, unknown> | undefined
    newNoteProperties?: Record<string, unknown> | undefined
    overwrite?: boolean | undefined
    windowsBindMount: boolean
  },
  logger: Logger,
): Promise<{ advisories: string[] }> => {
  assertPathHasExtension(params.path, ".md")
  assertNoControlCharacters(params.body, "body")
  const fullPath = resolveSafePath(params.vaultPath, params.path)
  const noteExistsMessage = `note already exists: "${params.path}"`
  return withExclusiveFileLock(fullPath, async () => {
    // The hidden check runs first, so a refused path creates no folders
    await assertVisibleStoredPath({ vaultPath: params.vaultPath, fullPath })

    // Runs before the read below, because an edit that Obsidian Sync delivers
    // between the read and the save is lost
    const advisories = await checkNewNamesAndCreateParents({
      vaultPath: params.vaultPath,
      fullPath,
    })

    const existing = await readFileOrNull(fullPath)

    if (existing !== null && !params.overwrite) throw new Error(noteExistsMessage)
    // readFileOrNull reads a folder, a symlink to one and a broken symlink as
    // no note. lstat sees the entry itself, so anything there but a file stops
    // the write here. Without this check, the save below would fail with
    // EEXIST and report "note already exists".
    if (existing === null) {
      const occupant = await lstatOrNull(fullPath)

      if (occupant && !occupant.isFile()) {
        throw new Error(`cannot write note "${params.path}": that path is not a file`)
      }
    }

    const properties = propertiesToWrite({
      isNewNote: existing === null,
      body: params.body,
      properties: params.properties,
      newNoteProperties: params.newNoteProperties,
    })
    const serialized = serializeNote(existing, params.body, properties)

    if (existing === null) {
      try {
        await atomicWriteFileExclusive(
          {
            filePath: fullPath,
            content: serialized,
            hardLinksSupported: !params.windowsBindMount,
          },
          logger,
        )
      } catch (error) {
        // Obsidian Sync can deliver the note between the read and the save.
        // It is refused even with overwrite: the content was built for a new
        // note, and an overwrite keeps the existing note's properties.
        if (isErrnoException(error, "EEXIST")) {
          throw new Error(noteExistsMessage, { cause: error })
        }
        throw error
      }
    } else {
      await atomicWriteFile({ filePath: fullPath, content: serialized }, logger)
    }
    logger.info("wrote note", {
      path: params.path,
      beforeBytes: existing ? Buffer.byteLength(existing, "utf8") : 0,
      afterBytes: Buffer.byteLength(serialized, "utf8"),
    })
    return { advisories }
  })
}

/** Merges properties into an existing note's YAML frontmatter, leaving the
 *  lines of every other property as they are. Keys set to null are removed.
 *  The body's text is kept, and the note ends with a newline as every rewrite
 *  does; replaceProperties adds none. */
const updateProperties = async (
  params: {
    vaultPath: string
    path: string
    properties: Record<string, unknown>
  },
  logger: Logger,
): Promise<void> => {
  assertPathHasExtension(params.path, ".md")
  const fullPath = resolveSafePath(params.vaultPath, params.path)
  return withExclusiveFileLock(fullPath, async () => {
    const existing = await readExistingNote({
      vaultPath: params.vaultPath,
      fullPath,
      path: params.path,
    })
    const { textBeforeBody, body } = splitNoteKeepingBlock(existing)
    const serialized = joinNoteKeepingBlock({
      textBeforeBody: mergePropertiesIntoBlock({ textBeforeBody, updates: params.properties }),
      body,
    })
    await atomicWriteFile({ filePath: fullPath, content: serialized }, logger)
    logger.info("updated properties", {
      path: params.path,
      beforeBytes: Buffer.byteLength(existing, "utf8"),
      afterBytes: Buffer.byteLength(serialized, "utf8"),
    })
  })
}

/** Replaces a note's whole properties block, keeping the body's bytes. The
 *  old block is never parsed, so this repairs a block that is not valid
 *  YAML, holds a list or a single value, or uses a YAML tag. A null value
 *  writes an empty property; `{}` removes the block. */
const replaceProperties = async (
  params: {
    vaultPath: string
    path: string
    properties: Record<string, unknown>
  },
  logger: Logger,
): Promise<void> => {
  assertPathHasExtension(params.path, ".md")
  const fullPath = resolveSafePath(params.vaultPath, params.path)
  return withExclusiveFileLock(fullPath, async () => {
    const existing = await readExistingNote({
      vaultPath: params.vaultPath,
      fullPath,
      path: params.path,
    })
    const serialized = replacePropertiesBlock(existing, params.properties)
    await atomicWriteFile({ filePath: fullPath, content: serialized }, logger)
    logger.info("replaced properties", {
      path: params.path,
      beforeBytes: Buffer.byteLength(existing, "utf8"),
      afterBytes: Buffer.byteLength(serialized, "utf8"),
    })
  })
}

type DeleteResult = {
  /** Number of now-empty parent folders removed. Always 0 unless
   *  pruneEmptyFolders was set. */
  prunedFolderCount: number
  /** Vault-relative path in `.trash/` when the note or file was moved to
   *  trash. Undefined when permanently deleted. */
  trashLocation?: string
}

/** Ties moveToTrash's collision-exhaustion throw to deleteCanonicalPath's
 *  rethrow guard — both use this lead-in, so a message edit can't silently
 *  break the guard's prefix match. */
const TRASH_COLLISION_ERROR_PREFIX = "cannot move to trash"

/** The trash move stops after 100 numbered names, so a .trash/ crowded with
 *  copies of one name fails the delete with an error the vault owner can act
 *  on (clear old copies) instead of trying names without end. */
export const TRASH_NAME_SUFFIX_LIMIT = 100

/** The serializing-lock key that every trash move and each retention-sweep
 *  row (trash-sweeper.ts) MUST share.
 *  - It is an in-memory key for file-write-lock's map, not a lock file on disk.
 *  - The sweep decides what to unlink from a row it re-reads under this lock,
 *    so a trash move interleaving with that decision could hand it a fresh
 *    file at a stale row's path.
 *  - Every other lock is on a note's or file's own path, or on newEntryLockKey,
 *    so none can share this folder key. */
export const trashDomainLockKey = (vaultPath: string): string => {
  return join(vaultPath, ".trash")
}

/** What the retention sweep checks in a trashed file before deleting it. */
export type TrashFileState = {
  /** Inode number, size, and modification time, stored in the file's row of
   *  the search index's trash_entries table and matched exactly.
   *  - Changing the format makes every recorded row a mismatch, so the sweep
   *    drops those rows and never deletes their files.
   *  - The inode alone is not enough, because ext4 reuses freed inode numbers.
   *  - The device number is left out because, inside a Docker Desktop bind
   *    mount, it is a number Docker Desktop's VM assigned when it mounted the
   *    share, which can change when Docker Desktop restarts, and rows outlive
   *    restarts. */
  identity: string
  /** The inode change time, which the sweep compares with the moment the row
   *  was recorded.
   *  - Every attribute write moves it, and so does a rename on most file
   *    systems (POSIX leaves that optional).
   *  - It is never stored. After a container renames a file inside a Docker
   *    Desktop bind mount, the container keeps reporting the file's old change
   *    time while the host's value moves, so a stored value stops matching
   *    once the container restarts. */
  changeTimeNs: bigint
}

/** Reads a trashed file's TrashFileState without following a symlink. The
 *  trash move and the sweep (trash-sweeper.ts) MUST both read it here, so the
 *  recorded identity and the one the sweep reads share one format. Throws
 *  when nothing is at the path. */
export const readTrashFileState = async (fullPath: string): Promise<TrashFileState> => {
  // A bigint keeps every digit, because a file ID seen through a Windows bind
  // mount can exceed 2^53, and a number would round two IDs to one value.
  const fileStats = await lstat(fullPath, { bigint: true })
  return {
    identity: `${fileStats.ino}:${fileStats.size}:${fileStats.mtimeNs}`,
    changeTimeNs: fileStats.ctimeNs,
  }
}

/** Retention-sweep bookkeeping hook for a trash move. It receives the
 *  vault-relative path the trashed note or file landed at and the landed
 *  file's `TrashFileState.identity`. */
type RecordTrashEntry = (entry: { trashPath: string; fileIdentity: string }) => void

/** Renames an entry to a name in `.trash/`. Returns false when the name is
 *  occupied by anything: a regular file, a directory, or a symlink (even
 *  dangling, which a stat-based existence check would report as free). */
const renameToFreeTrashName = async (
  params: { fromPath: string; toPath: string },
  logger: Logger,
): Promise<boolean> => {
  try {
    await renameToReservedName(params, logger)
    return true
  } catch (error) {
    if (isErrnoException(error, "EEXIST")) return false
    throw error
  }
}

/** Replaces or clears the sweep row at the path a trash move landed at. The
 *  exclusive claim proved nothing occupied that path, so any row for it belongs
 *  to an earlier occupant that has since left .trash/, or, on a case-sensitive
 *  mount, to a sibling whose name differs only in case (rows are keyed by the
 *  case-folded path).
 *  - A recorded move replaces it.
 *  - An unrecorded move ("local", Obsidian's keep-forever trash) clears it. A
 *    rename keeps a file's identity, so a trash entry restored by hand and
 *    trashed again matches its old row. The sweep keeps it only when the rename
 *    moved its change time more than a minute past the time the old row was
 *    recorded. That misses a quick restore, and every restore on a file system
 *    that leaves the change time alone on rename, which POSIX permits.
 *  - The trash entry has already moved, so a failed identity read or row write
 *    is logged, not reported as a failed move. */
const replaceOrClearTrashRow = async (
  params: {
    trashPath: string
    trashFullPath: string
    recordTrashEntry: RecordTrashEntry | undefined
    clearStaleTrashEntry: ((trashRelativePath: string) => void) | undefined
  },
  logger: Logger,
): Promise<void> => {
  const { trashPath, recordTrashEntry, clearStaleTrashEntry } = params

  if (recordTrashEntry) {
    try {
      // The sweep compares against whatever is at the landed path, so the
      // identity is read there, after the rename.
      const { identity } = await readTrashFileState(params.trashFullPath)
      recordTrashEntry({ trashPath, fileIdentity: identity })
      return
    } catch (recordError) {
      // A failed record left any stale row in place, so it is cleared below
      logger.warn("failed to record trash entry", {
        path: trashPath,
        error: describeError(recordError),
      })
    }
  }

  if (!clearStaleTrashEntry) return
  try {
    clearStaleTrashEntry(trashPath)
  } catch (clearError) {
    logger.warn("failed to clear stale trash entry", {
      path: trashPath,
      error: describeError(clearError),
    })
  }
}

/** Moves a note or file into `.trash/` under the first name it can claim, and
 *  returns the vault-relative trash path. When it throws, the entry is still at
 *  its old path, or in `.trash/` on a disk that reports a failure for a rename
 *  it carried out.
 *  - Each candidate name, the original and then `name 1.ext` … `name 100.ext`,
 *    is claimed with an exclusive create before the move. The claim is the
 *    only existence check, so an existing trash copy is never overwritten,
 *    and a concurrent delete that loses a claim takes the next name.
 *  - With `recordTrashEntry`, the landed path and the landed file's identity
 *    are recorded for the retention sweep. Without it,
 *    `clearStaleTrashEntry` drops any earlier row at the landed path, so the
 *    sweep never deletes the new trash entry. A caller that passes neither
 *    leaves such a row in place. */
const moveToTrash = async (
  params: {
    vaultPath: string
    relativePath: string
    fullPath: string
    recordTrashEntry?: RecordTrashEntry | undefined
    clearStaleTrashEntry?: ((trashRelativePath: string) => void) | undefined
  },
  logger: Logger,
): Promise<string> => {
  const { dir, base, name, ext } = parse(params.relativePath)
  const trashFolder = join(".trash", dir)
  // Obsidian appends " 1", " 2", etc. for name collisions in .trash/.
  const suffixedFileNames = Array.from({ length: TRASH_NAME_SUFFIX_LIMIT }, (_, index) => {
    return `${name} ${index + 1}${ext}`
  })
  const candidateRelativePaths = [base, ...suffixedFileNames].map((fileName) => {
    return join(trashFolder, fileName)
  })

  // withFileLock queues behind the current holder instead of failing, so
  // concurrent moves and sweep rows take turns. Unlocked, a move could land a
  // fresh file at a stale row's path between the sweep's re-read of that row
  // and its unlink, and the sweep would delete the just-trashed copy.
  return withFileLock(trashDomainLockKey(params.vaultPath), async () => {
    // The folder is created under the lock because a sweep row removes the
    // .trash/ folders its unlink emptied. A folder created before the lock is
    // taken can be removed again before the claim, which would then fail.
    await mkdir(join(params.vaultPath, trashFolder), { recursive: true })

    for (const candidateRelativePath of candidateRelativePaths) {
      const candidateFullPath = join(params.vaultPath, candidateRelativePath)
      const landed = await renameToFreeTrashName(
        { fromPath: params.fullPath, toPath: candidateFullPath },
        logger,
      )

      if (!landed) continue

      await replaceOrClearTrashRow(
        {
          trashPath: candidateRelativePath,
          trashFullPath: candidateFullPath,
          recordTrashEntry: params.recordTrashEntry,
          clearStaleTrashEntry: params.clearStaleTrashEntry,
        },
        logger,
      )
      return candidateRelativePath
    }

    throw new Error(
      `${TRASH_COLLISION_ERROR_PREFIX} "${params.relativePath}" — ${TRASH_NAME_SUFFIX_LIMIT} collisions in .trash/`,
    )
  })
}

/** The two sides of the .md boundary: a markdown note, or any other file. */
type PathKind = "note" | "file"

/** The options both delete operations share. The trash hooks are the
 *  retention sweep's bookkeeping, forwarded to moveToTrash. */
type DeleteOptions = {
  vaultPath: string
  path: string
  protectedPaths: readonly string[]
  pruneEmptyFolders: boolean
  trashOption: TrashOption
  /** Retention-sweep bookkeeping hook, forwarded to moveToTrash. The caller
   *  decides which trash options are recorded; a move made without this hook
   *  is not recorded, and the sweep leaves its file in .trash/. */
  recordTrashEntry?: RecordTrashEntry | undefined
  /** Drops an earlier occupant's row at the landed trash path when the move
   *  is not recorded. Forwarded to moveToTrash, which says why. */
  clearStaleTrashEntry?: ((trashRelativePath: string) => void) | undefined
}

/** Deletes or trashes an entry at its canonical path (resolveVaultRelativePath)
 *  depending on the vault's Deleted files setting; deleteNote and deleteAsset
 *  each check their own kind before calling it. `pathKind` is the word in the
 *  not-found error and the completion log. Rejects paths under the configured
 *  protected paths. When pruneEmptyFolders is set, removes any parent folders
 *  the operation empties. */
const deleteCanonicalPath = async (
  params: DeleteOptions & { canonicalPath: string; pathKind: PathKind },
  logger: Logger,
): Promise<DeleteResult> => {
  const { canonicalPath } = params

  if (isProtectedPath({ path: canonicalPath, protectedPaths: params.protectedPaths })) {
    throw new Error(`cannot delete protected path "${canonicalPath}"`)
  }

  const fullPath = resolveSafePath(params.vaultPath, canonicalPath)
  // Locked so a concurrent write to the path (a note patch or replace, a file
  // overwrite) can't recreate it via its atomic-rename write after the unlink,
  // and so a delete throws while a move holds this path — the lock fails
  // fast, it never waits.
  return withExclusiveFileLock(fullPath, async () => {
    // The checks above read the path's spelling. A mount can open a hidden or
    // protected entry under a spelling they pass, so the entry the path opens
    // is judged too.
    const storedPath = await readVisibleStoredPath({ vaultPath: params.vaultPath, fullPath })
    const opensProtectedEntry = await isInsideProtectedFolderEntry({
      vaultPath: params.vaultPath,
      storedPath,
      protectedPaths: params.protectedPaths,
    })

    if (opensProtectedEntry) throw new Error(`cannot delete protected path "${canonicalPath}"`)

    // The existence check runs inside the lock, mirroring the mover, so a
    // missing entry fails with the "not found" error the tool documents
    // instead of Node's ENOENT text. Only a file is deletable: a folder or a
    // broken symlink at the path is reported as not found, as readNote and
    // readAsset report them.
    const pathStats = await statOrNull(fullPath)

    if (!pathStats?.isFile()) {
      throw new Error(`${params.pathKind} not found: "${canonicalPath}"`)
    }

    // "local" and "system" both land in .trash/ — a container has no host
    // trash, and Obsidian's own fallback for an unavailable system trash is
    // .trash/. Only "none" means permanent delete.
    const movesToTrash = params.trashOption !== "none"

    // Assigned inside the try, read after it — pruning and the completion
    // log below need the value, so const can't span the catch boundary
    let trashLocation: string | undefined
    try {
      if (movesToTrash) {
        // The trash path bypasses resolveSafePath because .trash/ is a hidden
        // path the guard rejects. Safe: `canonicalPath` was already validated
        // above.
        trashLocation = await moveToTrash(
          {
            vaultPath: params.vaultPath,
            relativePath: canonicalPath,
            fullPath,
            recordTrashEntry: params.recordTrashEntry,
            clearStaleTrashEntry: params.clearStaleTrashEntry,
          },
          logger,
        )
      } else {
        await unlink(fullPath)
      }
    } catch (error) {
      // Collision-exhaustion errors from moveToTrash are already vault-relative
      const isTrashCollisionError =
        error instanceof Error && error.message.startsWith(TRASH_COLLISION_ERROR_PREFIX)

      if (isTrashCollisionError) {
        throw error
      }
      // Log the raw fs detail (errno, absolute path) for the operator;
      // surface only a vault-relative message to the client.
      const action = movesToTrash ? "move to trash" : "delete"
      logger.warn(`failed to ${action}`, {
        path: canonicalPath,
        error: describeError(error),
      })
      throw new Error(`cannot ${action} "${canonicalPath}"`, { cause: error })
    }

    const prunedFolderCount = params.pruneEmptyFolders
      ? await pruneEmptyParents({ vaultPath: params.vaultPath, path: canonicalPath }, logger)
      : 0

    // In the logs, trashOption is the only record of whether a trashed entry
    // is swept later ("system") or kept forever ("local") — the result text
    // and the tool_result log say "trashed" for both.
    logger.info(`deleted ${params.pathKind}`, {
      path: canonicalPath,
      trashOption: params.trashOption,
      ...(trashLocation ? { trashLocation } : {}),
      prunedFolderCount,
    })
    return {
      prunedFolderCount,
      ...(trashLocation ? { trashLocation } : {}),
    }
  })
}

/** Deletes or trashes a markdown note; the path must end in ".md". */
const deleteNote = async (params: DeleteOptions, logger: Logger): Promise<DeleteResult> => {
  // Checked on the path as sent: canonicalizing never drops a last name that
  // ends in ".md", so a path that passes is still a ".md" path, and a spelling
  // such as "owned.md\" is refused rather than let through.
  assertPathHasExtension(params.path, ".md")
  // Canonicalized before the protected-path check so an aliased spelling —
  // traversal ("X/../About Me/x.md") or a separator variant — can't evade the
  // prefix test yet still resolve into a protected folder. Absolute input
  // throws here.
  const canonicalPath = resolveVaultRelativePath({
    vaultPath: params.vaultPath,
    notePath: params.path,
  })

  return deleteCanonicalPath({ ...params, canonicalPath, pathKind: "note" }, logger)
}

/** Deletes or trashes a non-markdown file; a path naming a note is refused. */
const deleteAsset = async (params: DeleteOptions, logger: Logger): Promise<DeleteResult> => {
  // The markdown check reads the canonical path, the one the delete acts on,
  // so canonicalizing comes first here (deleteNote checks its suffix on the
  // path as sent, then canonicalizes). On the path as sent,
  // "owned.md\" would pass: canonicalizing turns the backslash into a trailing
  // separator and drops it, leaving "owned.md". Letter case is ignored, as in
  // assetOperations.writeAssetContent, because a case-insensitive mount opens
  // "Plan.MD" as the note "Plan.md".
  const canonicalPath = resolveVaultRelativePath({
    vaultPath: params.vaultPath,
    notePath: params.path,
  })
  assertNotMarkdownNote({ resolvedPath: canonicalPath.toLowerCase(), path: params.path })

  // A mount can open a note under a spelling that does not end in ".md", so
  // the name the entry is stored under is checked too. The hidden check runs
  // first, as on every other path, so a spelling that opens a note in a
  // hidden folder is refused as hidden without saying a note is there.
  const fullPath = resolveSafePath(params.vaultPath, canonicalPath)
  const storedPath = await readVisibleStoredPath({ vaultPath: params.vaultPath, fullPath })
  assertNotMarkdownNote({
    resolvedPath: storedPath.names.join("/").toLowerCase(),
    path: params.path,
  })

  return deleteCanonicalPath({ ...params, canonicalPath, pathKind: "file" }, logger)
}

/** Recursively walks the vault (or a folder within it) and returns the sorted
 *  vault-relative paths of every file of the requested kind — "note"
 *  (.md files) or "file" (everything else). The .md extension is the
 *  single definition of that boundary. Lists a symlink to a file. Lists a
 *  symlinked folder's contents only when `folder` names that link. Skips a path
 *  with a hidden name in any segment. A folder that does not exist gives an
 *  empty list. */
const listVaultFilePaths = async (
  params: {
    vaultPath: string
    folder?: string | undefined
    fileKind: PathKind
  },
  logger: Logger,
): Promise<string[]> => {
  const searchRoot = params.folder
    ? resolveSafePath(params.vaultPath, params.folder)
    : resolve(params.vaultPath)

  // The listing below returns the names stored under the folder, and the
  // filter at the end drops hidden ones, so only the path to the folder
  // the caller named needs this check.
  if (params.folder) {
    await assertVisibleStoredPath({ vaultPath: params.vaultPath, fullPath: searchRoot })
  }

  const allEntries = await readDescendantEntriesOrNull(searchRoot)

  if (!allEntries) return []

  const normalizedVault = resolve(params.vaultPath)

  // Symlinks may point outside the vault (e.g. ARCHITECTURE.md →
  // ~/Code/repo/ARCHITECTURE.md) — Obsidian supports this natively, so we
  // follow suit. Only broken symlinks and non-file targets are excluded.
  const entries = await filterValidSymlinks({
    entries: allEntries,
    normalizedRoot: normalizedVault,
    logger,
  })

  const kindMatchingEntries = entries.filter((entry) => {
    const isNoteFile = entry.name.endsWith(".md")
    const matchesKind = params.fileKind === "note" ? isNoteFile : !isNoteFile
    return (entry.isFile() || entry.isSymbolicLink()) && matchesKind
  })
  const relativePaths = kindMatchingEntries.map((entry) =>
    relative(normalizedVault, join(entry.parentPath, entry.name)),
  )
  const visiblePaths = relativePaths.filter((relativePath) => !hasHiddenPathSegment(relativePath))
  return visiblePaths.toSorted()
}

/** A legitimate glob costs a worker's start-up (15–60 ms) plus matching (under
 *  15 ms over 50,000 paths), and 2 seconds is more than 25 times that. */
const GLOB_MATCH_TIMEOUT_MS = 2_000

/** One glob worker per CPU core, and never more than four: four already
 *  match far faster than clients send globs, and the ceiling bounds memory on
 *  machines that report many cores. */
const MAX_GLOB_WORKERS = Math.min(availableParallelism(), 4)

/** Each waiting glob call holds its vault listing, so only a few wait per
 *  worker; a call beyond them fails at once instead of adding to the queue. */
const WAITING_GLOB_CALLS_PER_WORKER = 4

const MAX_WAITING_GLOB_CALLS = WAITING_GLOB_CALLS_PER_WORKER * MAX_GLOB_WORKERS

const filterPathsByGlob = createGlobFilter({
  maxRunningWorkers: MAX_GLOB_WORKERS,
  maxWaitingCalls: MAX_WAITING_GLOB_CALLS,
})

/**
 * The vault-relative paths under `folder` (or the vault root) whose path
 * relative to that folder matches `glob`.
 * - Matching runs in a worker under a deadline, so a pathological pattern
 *   cannot stall the server.
 * - Rejects with an error starting "glob matching timed out" when the deadline
 *   passes or too many glob calls are already waiting.
 */
export const filterVaultPathsByGlob = async (
  params: {
    vaultPath: string
    folder?: string | undefined
    glob: string
    paths: readonly string[]
  },
  logger: Logger,
): Promise<string[]> => {
  const { vaultPath, folder, glob, paths } = params
  const vaultRoot = resolve(vaultPath)

  // Resolved the way listVaultFilePaths resolves the folder it walks, so
  // aliases ("Projects/", "./Projects") strip the prefix the listed paths carry
  const folderRoot = folder ? resolveSafePath(vaultPath, folder) : vaultRoot

  const folderRelativePaths = paths.map((vaultRelativePath) => {
    return relative(folderRoot, join(vaultRoot, vaultRelativePath))
  })
  const matchedFolderRelativePaths = await filterPathsByGlob(
    { glob, paths: folderRelativePaths, timeoutMs: GLOB_MATCH_TIMEOUT_MS },
    logger,
  )
  return matchedFolderRelativePaths.map((folderRelativePath) => {
    return relative(vaultRoot, join(folderRoot, folderRelativePath))
  })
}

/** Lists .md files under a folder (or vault root), optionally keeping only the
 *  notes whose path relative to that folder matches a glob. */
const listNotes = async (
  params: {
    vaultPath: string
    folder?: string | undefined
    glob?: string | undefined
  },
  logger: Logger,
): Promise<string[]> => {
  const paths = await listVaultFilePaths(
    {
      vaultPath: params.vaultPath,
      folder: params.folder,
      fileKind: "note",
    },
    logger,
  )
  const result = params.glob
    ? await filterVaultPathsByGlob(
        { vaultPath: params.vaultPath, folder: params.folder, glob: params.glob, paths },
        logger,
      )
    : paths
  logger.info("listed notes", { folder: params.folder, count: result.length })
  return result
}

/** Lists non-.md files (assets — images, canvases, PDFs, …) under a folder
 *  (or the vault root). Same walk as listNotes, without its glob; the move
 *  tools resolve file links against the vault-wide result. */
const listAssets = async (
  params: { vaultPath: string; folder?: string | undefined },
  logger: Logger,
): Promise<string[]> => {
  const paths = await listVaultFilePaths(
    {
      vaultPath: params.vaultPath,
      folder: params.folder,
      fileKind: "file",
    },
    logger,
  )
  logger.info("listed assets", { folder: params.folder, count: paths.length })
  return paths
}

/** Reads a non-.md vault file (an asset) as raw bytes, with a size cap.
 *  Markdown notes are rejected — .md reads go through readNote, which treats
 *  files as notes, not bytes. The stat-before-read cap guards memory, and the
 *  read itself goes through a handle with a buffer bounded by that stat plus
 *  one sentinel byte — a file that grows between stat and read (a sync race)
 *  is rejected instead of ballooning memory or serving torn content.
 *  The path is read as a stored name (resolveStoredPath), because
 *  pdf-extraction-requests.ts also passes names from the vault when it indexes
 *  PDFs; assetOperations.readAssetContent turns a client's "\" into "/" first. */
const readAsset = async (
  params: { vaultPath: string; path: string; maxBytes: number },
  logger: Logger,
): Promise<{ buffer: Buffer; bytes: number; extension: string }> => {
  const fullPath = resolveStoredPath(params.vaultPath, params.path)

  // Checked on the resolved path, so a trailing "/" or "/." cannot hide a note
  assertNotMarkdownNote({ resolvedPath: fullPath, path: params.path })

  const fileStats = await statOrNull(fullPath)

  if (!fileStats || !fileStats.isFile()) {
    throw new Error(`file not found: "${params.path}"`)
  }
  if (fileStats.size > params.maxBytes) {
    throw new Error(
      `file too large: "${params.path}" is ${fileStats.size} bytes ` +
        `(cap ${params.maxBytes} bytes — raise MAX_FILE_BYTES to read larger files)`,
    )
  }

  // IIFE scopes the ENOENT mapping to just the open call.
  const fileHandle = await (async () => {
    try {
      return await open(fullPath, "r")
    } catch (error) {
      if (isErrnoException(error, "ENOENT")) {
        throw new Error(`file not found: "${params.path}"`, { cause: error })
      }
      throw error
    }
  })()
  try {
    // The buffer is one sentinel byte longer than the statted size — if the
    // file grew after the stat, the sentinel fills and the read is rejected
    // as unstable.
    const readBuffer = Buffer.alloc(fileStats.size + 1)
    // A single read() may return short on some platforms, so the loop
    // accumulates until EOF or the buffer is full.
    let totalBytesRead = 0
    while (totalBytesRead < readBuffer.length) {
      const { bytesRead } = await fileHandle.read(
        readBuffer,
        totalBytesRead,
        readBuffer.length - totalBytesRead,
        totalBytesRead,
      )

      if (bytesRead === 0) break
      totalBytesRead += bytesRead
    }
    if (totalBytesRead === readBuffer.length) {
      throw new Error(
        `file changed while reading: "${params.path}" grew past its ` +
          `measured size — retry the read`,
      )
    }
    const buffer = readBuffer.subarray(0, totalBytesRead)
    logger.info("read asset", { path: params.path, bytes: buffer.length })
    return {
      buffer,
      bytes: buffer.length,
      extension: posix.extname(fullPath).toLowerCase(),
    }
  } finally {
    await fileHandle.close()
  }
}

/** Stats a page of asset paths, returning each existing file's byte size.
 *  Assets that vanished between listing and stat (a sync race) are dropped
 *  rather than thrown — the listing is a snapshot, not a lock. */
const statAssets = async (
  params: { vaultPath: string; paths: readonly string[] },
  logger: Logger,
): Promise<{ path: string; bytes: number }[]> => {
  const stattedEntries = await mapWithConcurrency({
    items: params.paths,
    // Caps how many stat calls run at once, so a listing of thousands of
    // assets is statted in batches rather than all at the same moment
    concurrency: 16,
    mapper: async (assetPath) => {
      const fileStats = await statOrNull(resolveStoredPath(params.vaultPath, assetPath))

      if (!fileStats) return null
      return { path: assetPath, bytes: fileStats.size }
    },
  })
  const existingEntries = stattedEntries.filter((entry) => entry !== null)
  logger.info("statted assets", { count: existingEntries.length })
  return existingEntries
}

export const vaultFs = {
  readNote,
  readNoteOutline,
  readNoteSection,
  readNoteProperties,
  writeNote,
  updateProperties,
  replaceProperties,
  deleteNote,
  deleteAsset,
  listNotes,
  listAssets,
  readAsset,
  statAssets,
}
