/** Moves/renames a folder and rewrites the links the move would break or send to
 *  another file, mirroring a folder move in Obsidian's file explorer.
 *
 *  How a move runs (moveFolder):
 *    1. Check the names, then list the vault once and pair each path in the
 *       folder with its new one.
 *    2. Lock the folder's notes and files at both paths, and check the entries
 *       on disk.
 *    3. Scan every note and canvas for links the move changes. The scan does not
 *       ask the search index, which can lag a save, so a note saved a moment ago
 *       is not missed.
 *    4. Lock the files to rewrite, check that nothing changed since the listing,
 *       and rename the folder on disk.
 *    5. Rewrite the links in each file, then remove the parent folders the move
 *       left empty if the caller asked for that.
 *
 *  - The folder is renamed in one step with everything in it, hidden files and
 *    empty subfolders included, so nothing is copied and nothing can be lost or
 *    doubled.
 *  - The rename comes before the link saves. A refusal or a failed rename then
 *    leaves every note as it was. A save that fails afterwards is reported by
 *    path, and the other saves go on.
 *  - Each file is read again right before its save, so a change that Obsidian or
 *    its Sync client made since the scan is kept, and no text is held in memory
 *    between the two. */

import { lstat, readFile, readlink, rename } from "node:fs/promises"
import { join, posix, resolve } from "node:path"
import { UnkeepableOpeningBlockError } from "../obsidian-markdown/frontmatter.js"
import {
  listPathsBeforeAndAfterMove,
  rewriteLinksForMove,
} from "../obsidian-markdown/link-rewriter.js"
import type { PathsBeforeAndAfterMove } from "../obsidian-markdown/link-rewriter.js"
import { isCanvasPath } from "../obsidian-markdown/file-kinds.js"
import {
  assertPathsAreSpelledAsStored,
  buildMoveAbortError,
  differOnlyInLetterCase,
  readUnprotectedStoredPaths,
  runMoveUnlessConflicting,
} from "./move-guards.js"
import type { StoredPath } from "./stored-path.js"
import {
  atomicWriteFile,
  checkNewNamesAndMoveFolder,
  overlapsProtectedFolderOnDisk,
  overlapsProtectedFolderByName,
  isProtectedFolderOrInsideOne,
  isProtectedPath,
  pruneEmptyParents,
  resolveStoredPath,
  resolveVaultRelativePath,
  vaultFs,
} from "./vault-filesystem.js"
import { caseFoldPath, foldPathAsMacDisk } from "../../utils/case-fold-path.js"
import { describeError } from "../../utils/describe-error.js"
import {
  isOtherWriteInsideFolder,
  withExclusiveMultiFileLock,
} from "../../utils/file-write-lock.js"
import {
  isMissingPathError,
  lstatOrNull,
  readDescendantEntriesOrNull,
  readFileOrNull,
} from "../../utils/fs.js"
import { isErrnoException } from "../../utils/is-errno-exception.js"
import { mapWithConcurrency } from "../../utils/map-with-concurrency.js"
import type { Logger } from "../../logger.js"

type FolderMoveResult = {
  /** The folder's new vault-relative path. */
  moved_to: string
  /** How many notes and how many other files moved with it. Hidden files move
   *  too and are not counted. */
  notes_moved: number
  files_moved: number
  /** Number of individual link occurrences rewritten. */
  links_updated: number
  /** The notes and Canvas files whose links were rewritten, inside the folder
   *  and outside it, at their paths after the move, sorted. */
  updated_notes: string[]
  /** Number of now-empty parent folders removed after the move. Always 0 unless
   *  pruneEmptyFolders was set. */
  pruned_empty_folders: number
  /** What some devices or links can't do with a name the move added, and which
   *  files could not be checked for links. Present only when there is something
   *  to say. */
  advisories?: string[]
}

type FolderMoveParams = {
  vaultPath: string
  oldPath: string
  newPath: string
  protectedPaths: readonly string[]
  /** When set, remove any parent folders the move leaves empty. */
  pruneEmptyFolders: boolean
}

/** The folder's two canonical vault-relative paths and where they are on disk. */
type FolderPaths = {
  oldPath: string
  newPath: string
  oldFullPath: string
  newFullPath: string
}

/** Caps concurrent file handles during the scan and the saves. */
const FILE_CONCURRENCY = 10

// ── Names ───────────────────────────────────────────────────────

/** Whether a path is a folder or lies in it. */
const isAtOrInside = (params: { path: string; folder: string }): boolean => {
  return params.path === params.folder || params.path.startsWith(`${params.folder}/`)
}

/** The path something in a folder has once the folder is at its new path. */
const toMovedPath = (params: { path: string; oldFolder: string; newFolder: string }): string => {
  return `${params.newFolder}${params.path.slice(params.oldFolder.length)}`
}

const protectedFolderMessage = (folder: string): string => {
  return `cannot move protected path "${folder}": a protected folder can't be moved, nor a folder that holds one`
}

/** Canonicalizes both paths and refuses a move its names alone rule out. */
const resolveFolderPaths = (
  params: Pick<FolderMoveParams, "vaultPath" | "oldPath" | "newPath" | "protectedPaths">,
): FolderPaths => {
  const { vaultPath, protectedPaths } = params
  const oldPath = resolveVaultRelativePath({ vaultPath, notePath: params.oldPath })
  const newPath = resolveVaultRelativePath({ vaultPath, notePath: params.newPath })

  if (oldPath === newPath) throw new Error("source and destination are the same path")
  if (overlapsProtectedFolderByName({ folder: oldPath, protectedPaths })) {
    throw new Error(protectedFolderMessage(oldPath))
  }
  if (isProtectedFolderOrInsideOne({ folder: newPath, protectedPaths })) {
    throw new Error(`cannot move into protected path "${newPath}"`)
  }
  if (differOnlyInLetterCase({ oldPath, newPath })) {
    throw new Error(
      `cannot change only the letter case of the folder "${oldPath}": a synced device that ignores letter case can't keep the two spellings apart; rename it to another name first, wait until every device has synced, then rename it to "${newPath}"`,
    )
  }

  // Compared as a Mac's disk compares names, because "projects/x" lies in
  // "Projects" there.
  const newPathIsInside = isAtOrInside({
    path: foldPathAsMacDisk(newPath),
    folder: foldPathAsMacDisk(oldPath),
  })

  if (newPathIsInside) {
    throw new Error(`cannot move folder "${oldPath}" into itself: "${newPath}"`)
  }
  return {
    oldPath,
    newPath,
    oldFullPath: resolveStoredPath(vaultPath, oldPath),
    newFullPath: resolveStoredPath(vaultPath, newPath),
  }
}

// ── What moves ──────────────────────────────────────────────────

/** Lists the vault and pairs each note and file in the folder with its new
 *  path. */
const listPathsForFolderMove = async (
  params: { vaultPath: string; paths: FolderPaths },
  logger: Logger,
): Promise<PathsBeforeAndAfterMove> => {
  const { vaultPath, paths } = params
  const { oldPath: oldFolder, newPath: newFolder } = paths
  const [allNotePaths, allAssetPaths] = await Promise.all([
    vaultFs.listNotes({ vaultPath }, logger),
    vaultFs.listAssets({ vaultPath }, logger),
  ])
  const pathsInFolder = [...allNotePaths, ...allAssetPaths].filter((path) => {
    return isAtOrInside({ path, folder: oldFolder })
  })
  const newPathsByOldPath = new Map(
    pathsInFolder.map((path) => [path, toMovedPath({ path, oldFolder, newFolder })]),
  )
  return listPathsBeforeAndAfterMove({ allNotePaths, allAssetPaths, newPathsByOldPath })
}

/** Refuses a move that would put a note or file in a protected folder although
 *  the folder's own new path is not in one: "X" moved to "Life" puts
 *  "X/Journal/a.md" in a protected "Life/Journal". */
const assertNothingLandsInProtectedFolder = (params: {
  newPathsByOldPath: ReadonlyMap<string, string>
  protectedPaths: readonly string[]
}): void => {
  const { newPathsByOldPath, protectedPaths } = params
  const pathInProtectedFolder = [...newPathsByOldPath.values()].find((path) => {
    return isProtectedPath({ path, protectedPaths })
  })

  if (!pathInProtectedFolder) return
  throw new Error(`cannot move into protected path "${pathInProtectedFolder}"`)
}

// ── Checks on disk ──────────────────────────────────────────────

/** The first symlink among the existing entries on a path, vault-relative. */
const findSymlinkOnPath = async (params: {
  vaultPath: string
  storedPath: StoredPath
}): Promise<string | undefined> => {
  const { vaultPath, storedPath } = params
  const existingNames = storedPath.names.slice(0, storedPath.identities.length)
  const entryPaths = existingNames.map((_name, index) => {
    return existingNames.slice(0, index + 1).join("/")
  })

  // Sequential, so the check stops at the first symlink from the vault root.
  for (const entryPath of entryPaths) {
    const entryStats = await lstat(join(vaultPath, entryPath))

    if (entryStats.isSymbolicLink()) return entryPath
  }
  return undefined
}

/** Refuses a move of, through or into a symlinked folder. The vault's listing
 *  does not enter one, so the server would find none of its notes and rewrite
 *  no link to them. */
const assertNoSymlinkedFolder = async (params: {
  vaultPath: string
  paths: FolderPaths
  oldStoredPath: StoredPath
  newStoredPath: StoredPath
}): Promise<void> => {
  const { vaultPath, paths, oldStoredPath, newStoredPath } = params
  const symlinkedFolder =
    (await findSymlinkOnPath({ vaultPath, storedPath: oldStoredPath })) ??
    (await findSymlinkOnPath({ vaultPath, storedPath: newStoredPath }))

  if (!symlinkedFolder) return
  throw new Error(
    `cannot move folder "${paths.oldPath}" to "${paths.newPath}": "${symlinkedFolder}" is a symlink, and the server lists no notes behind one; ask the vault's owner to move it`,
  )
}

/** Refuses the move when a symlink in the folder would point somewhere else
 *  afterwards. A symlink moves as the link, and a relative target is read from
 *  the link's own folder.
 *  - The target it has now, moved along when it is in the folder, must be the
 *    target it has at its new place. So a relative link between two files of
 *    the folder passes, and so does an absolute one to a file outside it. An
 *    absolute link to a file in the folder is refused.
 *  - The entries are read from disk, because the vault's listing leaves out
 *    hidden and broken symlinks and those to folders. */
const assertSymlinksKeepTheirTargets = async (paths: FolderPaths): Promise<void> => {
  const { oldFullPath, newFullPath } = paths
  const entries = (await readDescendantEntriesOrNull(oldFullPath)) ?? []

  for (const entry of entries.filter((descendant) => descendant.isSymbolicLink())) {
    const linkPath = join(entry.parentPath, entry.name)
    const newLinkPath = toMovedPath({
      path: linkPath,
      oldFolder: oldFullPath,
      newFolder: newFullPath,
    })
    const writtenTarget = await readlink(linkPath)
    const targetNow = resolve(entry.parentPath, writtenTarget)
    const targetAfterMove = resolve(posix.dirname(newLinkPath), writtenTarget)
    const targetIsInFolder = isAtOrInside({ path: targetNow, folder: oldFullPath })
    const targetItMustReach = targetIsInFolder
      ? toMovedPath({ path: targetNow, oldFolder: oldFullPath, newFolder: newFullPath })
      : targetNow

    if (targetAfterMove === targetItMustReach) continue

    const pathInFolder = linkPath.slice(oldFullPath.length)
    throw new Error(
      `cannot move folder "${paths.oldPath}": the symlink "${paths.oldPath}${pathInFolder}" would lose its target; ask the vault's owner to move the folder`,
    )
  }
}

/** Refuses a move whose source is no folder, or whose new path is taken, by an
 *  empty folder too. */
const assertSourceIsFolderAndDestinationIsFree = async (paths: FolderPaths): Promise<void> => {
  const sourceStats = await lstatOrNull(paths.oldFullPath)

  if (!sourceStats?.isDirectory()) throw new Error(`folder not found: "${paths.oldPath}"`)
  if (await lstatOrNull(paths.newFullPath)) {
    throw new Error(`destination exists: "${paths.newPath}"`)
  }
}

/** Refuses a move whose entries on disk rule it out. Runs inside the lock. */
const assertFolderCanMove = async (params: {
  vaultPath: string
  paths: FolderPaths
  protectedPaths: readonly string[]
}): Promise<void> => {
  const { vaultPath, paths, protectedPaths } = params
  const { oldPath, newPath, oldFullPath, newFullPath } = paths
  // canonicalOldPath is the spelling that errors quote. A note's listed spelling
  // can differ from it, but the vault's listing holds no folders, so a folder has
  // only the one.
  const storedPaths = await readUnprotectedStoredPaths({
    vaultPath,
    oldFullPath,
    canonicalOldPath: oldPath,
    newFullPath,
    canonicalNewPath: newPath,
    protectedPaths,
  })
  const { oldStoredPath, newStoredPath } = storedPaths
  // readUnprotectedStoredPaths refuses only a path inside a protected folder. A
  // folder can also be one, or hold one.
  const overlapsProtected = await overlapsProtectedFolderOnDisk({
    vaultPath,
    storedPath: oldStoredPath,
    protectedPaths,
  })

  if (overlapsProtected) throw new Error(protectedFolderMessage(oldPath))

  assertPathsAreSpelledAsStored({
    oldPath,
    canonicalOldPath: oldPath,
    newPath,
    ...storedPaths,
  })
  await assertNoSymlinkedFolder({ vaultPath, paths, oldStoredPath, newStoredPath })

  await assertSourceIsFolderAndDestinationIsFree(paths)
  await assertSymlinksKeepTheirTargets(paths)
}

// ── Scan ────────────────────────────────────────────────────────

/** What the scan learned about one note or canvas. */
type ScanOutcome = "needs-rewrite" | "unaffected" | "unchecked"

const scanFile = async (
  params: { vaultPath: string; path: string; pathsBeforeAndAfter: PathsBeforeAndAfterMove },
  logger: Logger,
): Promise<ScanOutcome> => {
  const { vaultPath, path, pathsBeforeAndAfter } = params
  try {
    const rawContent = await readFile(resolveStoredPath(vaultPath, path), "utf8")

    // An empty file holds no links. Obsidian also creates a canvas as an empty
    // file, which would fail to parse as JSON.
    if (!rawContent.trim()) return "unaffected"
    return rewriteLinksForMove({ sourcePath: path, rawContent }, pathsBeforeAndAfter)
      ? "needs-rewrite"
      : "unaffected"
  } catch (error) {
    // The note needs a rewrite, and the result would open with a properties
    // block the server cannot keep. The move stops here, before it changes
    // anything.
    if (error instanceof UnkeepableOpeningBlockError) {
      throw buildMoveAbortError({ subject: `"${path}"`, error })
    }
    // Deleted since the vault was listed.
    if (isMissingPathError(error)) return "unaffected"

    // One damaged canvas anywhere in the vault would otherwise stop every
    // folder move, so the file is named in the result instead.
    logger.warn("folder move: a file could not be checked for links", {
      path,
      error: describeError(error),
    })
    return "unchecked"
  }
}

/** Reads every note and canvas once. Returns the paths whose links the move
 *  changes and the ones that could not be checked, both as they are before the
 *  move. */
const scanVault = async (
  params: { vaultPath: string; pathsBeforeAndAfter: PathsBeforeAndAfterMove },
  logger: Logger,
): Promise<{ pathsToRewrite: string[]; uncheckedPaths: string[] }> => {
  const { vaultPath, pathsBeforeAndAfter } = params
  const scannedPaths = [
    ...pathsBeforeAndAfter.allNotePaths,
    ...pathsBeforeAndAfter.allAssetPaths.filter(isCanvasPath),
  ]
  const outcomes = await mapWithConcurrency({
    items: scannedPaths,
    concurrency: FILE_CONCURRENCY,
    mapper: async (path) => ({
      path,
      outcome: await scanFile({ vaultPath, path, pathsBeforeAndAfter }, logger),
    }),
  })
  const pathsWith = (wantedOutcome: ScanOutcome): string[] => {
    return outcomes.filter(({ outcome }) => outcome === wantedOutcome).map(({ path }) => path)
  }
  return { pathsToRewrite: pathsWith("needs-rewrite"), uncheckedPaths: pathsWith("unchecked") }
}

// ── Commit ──────────────────────────────────────────────────────

/** Refuses the move when the folder's notes and files are no longer the ones
 *  that were listed: a new one would move without its links being rewritten. */
const assertFolderUnchanged = async (
  params: { vaultPath: string; paths: FolderPaths; pathsBeforeAndAfter: PathsBeforeAndAfterMove },
  logger: Logger,
): Promise<void> => {
  const { vaultPath, paths, pathsBeforeAndAfter } = params
  const [notePaths, assetPaths] = await Promise.all([
    vaultFs.listNotes({ vaultPath, folder: paths.oldPath }, logger),
    vaultFs.listAssets({ vaultPath, folder: paths.oldPath }, logger),
  ])
  const currentPaths = [...notePaths, ...assetPaths]
  const { newPathsByOldPath } = pathsBeforeAndAfter
  const isUnchanged =
    currentPaths.length === newPathsByOldPath.size &&
    currentPaths.every((path) => newPathsByOldPath.has(path))

  if (isUnchanged) return
  throw new Error(
    `move aborted: a note or file was added to or removed from "${paths.oldPath}" while the move prepared. Nothing was moved.`,
  )
}

/** Renames the folder on disk. An error does not prove that nothing happened,
 *  because some network disks report a failure for a rename they carried out, so
 *  both paths are looked at before the move is given up. */
const renameFolder = async (paths: FolderPaths, logger: Logger): Promise<void> => {
  const { oldPath, newPath, oldFullPath, newFullPath } = paths
  try {
    await rename(oldFullPath, newFullPath)
  } catch (error) {
    const folderHasMoved = !(await lstatOrNull(oldFullPath)) && (await lstatOrNull(newFullPath))

    if (folderHasMoved) {
      logger.warn("the disk reported a failure for a folder rename it carried out", {
        from: oldPath,
        to: newPath,
        error: describeError(error),
      })
      return
    }
    logger.error("folder move aborted: could not rename the folder", {
      from: oldPath,
      to: newPath,
      error: describeError(error),
    })
    const errorCode = isErrnoException(error) ? ` (${error.code})` : ""
    throw new Error(
      `move aborted: the disk could not rename "${oldPath}" to "${newPath}"${errorCode}. Nothing was moved.`,
      { cause: error },
    )
  }
}

/** The outcome of one file's save, at its path after the move. */
type SaveOutcome =
  | { status: "saved"; path: string; linksRewritten: number }
  | { status: "failed"; path: string }
  /** The file is gone, or another program removed its last affected link. */
  | { status: "nothing-to-save" }

const rewriteFile = async (
  params: {
    vaultPath: string
    pathBeforeMove: string
    pathsBeforeAndAfter: PathsBeforeAndAfterMove
  },
  logger: Logger,
): Promise<SaveOutcome> => {
  const { vaultPath, pathBeforeMove, pathsBeforeAndAfter } = params
  const path = pathsBeforeAndAfter.newPathsByOldPath.get(pathBeforeMove) ?? pathBeforeMove
  const fullPath = resolveStoredPath(vaultPath, path)
  try {
    const rawContent = await readFileOrNull(fullPath)

    if (rawContent === null) return { status: "nothing-to-save" }
    const rewrite = rewriteLinksForMove(
      { sourcePath: pathBeforeMove, rawContent },
      pathsBeforeAndAfter,
    )

    if (!rewrite) return { status: "nothing-to-save" }
    await atomicWriteFile({ filePath: fullPath, content: rewrite.content }, logger)
    return { status: "saved", path, linksRewritten: rewrite.linksRewritten }
  } catch (error) {
    logger.error("folder move: could not rewrite the links in a file", {
      path,
      error: describeError(error),
    })
    return { status: "failed", path }
  }
}

const quotePaths = (paths: readonly string[]): string => {
  return paths.map((path) => `"${path}"`).join(", ")
}

/** Rewrites every file the scan found, once the folder is at its new path. */
const rewriteFilesFoundByScan = async (
  params: {
    vaultPath: string
    paths: FolderPaths
    pathsToRewrite: readonly string[]
    pathsBeforeAndAfter: PathsBeforeAndAfterMove
  },
  logger: Logger,
): Promise<{ linksUpdated: number; updatedPaths: string[] }> => {
  const { vaultPath, paths, pathsToRewrite, pathsBeforeAndAfter } = params
  const outcomes = await mapWithConcurrency({
    items: pathsToRewrite,
    concurrency: FILE_CONCURRENCY,
    mapper: (pathBeforeMove) =>
      rewriteFile({ vaultPath, pathBeforeMove, pathsBeforeAndAfter }, logger),
  })
  const failedPaths = outcomes.flatMap((outcome) => {
    return outcome.status === "failed" ? [outcome.path] : []
  })

  if (failedPaths.length > 0) {
    throw new Error(
      `move incomplete: the folder is now at "${paths.newPath}", but the links in ${failedPaths.length} of ${pathsToRewrite.length} files could not be updated: ${quotePaths(failedPaths)}. Update the links in those files directly.`,
    )
  }

  const saved = outcomes.filter((outcome) => outcome.status === "saved")
  return {
    linksUpdated: saved.reduce((sum, outcome) => sum + outcome.linksRewritten, 0),
    updatedPaths: saved.map((outcome) => outcome.path).toSorted(),
  }
}

/** The last look at the vault before the rename. It refuses the move when another
 *  call changed something while the move scanned. */
const assertNothingChangedDuringScan = async (
  params: {
    vaultPath: string
    paths: FolderPaths
    pathsBeforeAndAfter: PathsBeforeAndAfterMove
    ownLockedPaths: readonly string[]
  },
  logger: Logger,
): Promise<void> => {
  const { vaultPath, paths, pathsBeforeAndAfter, ownLockedPaths } = params
  // Another call could remove the folder if it was empty, or create one at the
  // new path by writing a note below it.
  await assertSourceIsFolderAndDestinationIsFree(paths)

  // Running writes are checked before the folder is listed again. A new note's
  // path stays locked until the note is saved, so a note that is not on disk yet
  // is found here, and one already saved is found by the listing. In the other
  // order, a note saved during the listing could be missed by both.
  if (isOtherWriteInsideFolder({ folderPath: paths.oldFullPath, ownLockedPaths })) {
    throw new Error("concurrent write in progress")
  }
  await assertFolderUnchanged({ vaultPath, paths, pathsBeforeAndAfter }, logger)
}

// ── Orchestration ───────────────────────────────────────────────

/** Renames the folder, rewrites the files the scan found, then prunes. The
 *  caller holds the lock on each of those files. A failed save throws, so
 *  nothing is pruned after one. */
const renameAndRewrite = async (
  params: {
    vaultPath: string
    pruneEmptyFolders: boolean
    paths: FolderPaths
    pathsBeforeAndAfter: PathsBeforeAndAfterMove
    pathsToRewrite: readonly string[]
    uncheckedPaths: readonly string[]
    ownLockedPaths: readonly string[]
  },
  logger: Logger,
): Promise<FolderMoveResult> => {
  const { vaultPath, paths, pathsBeforeAndAfter, pathsToRewrite, uncheckedPaths } = params
  const { oldPath, newPath } = paths
  const nameAdvisories = await checkNewNamesAndMoveFolder({
    vaultPath,
    fullPath: paths.newFullPath,
    sourcePath: oldPath,
    checkBeforeCreatingParents: () => assertNothingChangedDuringScan(params, logger),
    renameIntoPlace: async () => {
      // Logged first: if the server stops before the last save, this line is the
      // only record of which files the move had to rewrite.
      logger.info("renaming a folder, then rewriting links", {
        from: oldPath,
        to: newPath,
        pathsToRewrite,
      })
      await renameFolder(paths, logger)
    },
  })
  const { linksUpdated, updatedPaths } = await rewriteFilesFoundByScan(
    { vaultPath, paths, pathsToRewrite, pathsBeforeAndAfter },
    logger,
  )
  const prunedFolderCount = params.pruneEmptyFolders
    ? await pruneEmptyParents({ vaultPath, path: oldPath }, logger)
    : 0
  const uncheckedPathsAfterMove = uncheckedPaths.map((path) => {
    return pathsBeforeAndAfter.newPathsByOldPath.get(path) ?? path
  })
  const advisories =
    uncheckedPathsAfterMove.length > 0
      ? [
          ...nameAdvisories,
          `These files could not be read, so their links were not checked: ${quotePaths(uncheckedPathsAfterMove)}.`,
        ]
      : nameAdvisories
  const movedPaths = [...pathsBeforeAndAfter.newPathsByOldPath.keys()]
  const notesMoved = movedPaths.filter((path) => path.endsWith(".md")).length
  const filesMoved = movedPaths.length - notesMoved

  logger.info("folder move complete", {
    from: oldPath,
    to: newPath,
    notesMoved,
    filesMoved,
    linksUpdated,
    sourcesUpdated: updatedPaths.length,
    uncheckedCount: uncheckedPaths.length,
    prunedFolderCount,
  })
  return {
    moved_to: newPath,
    notes_moved: notesMoved,
    files_moved: filesMoved,
    links_updated: linksUpdated,
    updated_notes: updatedPaths,
    pruned_empty_folders: prunedFolderCount,
    ...(advisories.length > 0 && { advisories }),
  }
}

/** The paths to lock for the whole move: the folder's own two, and those of each
 *  note and file in it, before and after the move. */
const listFolderLockPaths = (params: {
  vaultPath: string
  paths: FolderPaths
  newPathsByOldPath: ReadonlyMap<string, string>
}): string[] => {
  const { vaultPath, paths, newPathsByOldPath } = params
  // A lock covers one path and nothing below it, so each note and file has its
  // own.
  const pathsInFolder = [...newPathsByOldPath.keys(), ...newPathsByOldPath.values()]
  return [
    // A folder can have a note's name, such as "Old.md". These two locks keep
    // another call from saving a note at either path between the last check and
    // the rename, which would then move that note instead of the folder.
    paths.oldFullPath,
    paths.newFullPath,
    ...pathsInFolder.map((path) => resolveStoredPath(vaultPath, path)),
  ]
}

/** The paths no lock is held on yet. The locks are not re-entrant, so taking one
 *  twice would refuse the move. Compared as the locks fold their keys: "old/a.md"
 *  outside the folder shares a key with "Old/a.md" in it. */
const listPathsNotYetLocked = (params: {
  fullPaths: readonly string[]
  lockedPaths: readonly string[]
}): string[] => {
  const foldedLockedPaths = new Set(params.lockedPaths.map(caseFoldPath))
  return params.fullPaths.filter((fullPath) => !foldedLockedPaths.has(caseFoldPath(fullPath)))
}

/** Moves a folder to a new path and rewrites every link the move would break or
 *  redirect, in the folder and outside it.
 *  - Both paths name the folder itself; the last name of newPath is the folder's
 *    new name.
 *  - The folder's two paths and its own notes and files are locked for the whole
 *    move, and the other files to rewrite from the end of the scan. Either lock is
 *    refused when one of its paths is being written.
 *  - A write to any other path in the folder, such as a new note's, refuses the
 *    move right before the rename.
 *  - No other move runs meanwhile (runMoveUnlessConflicting). */
const moveFolder = async (params: FolderMoveParams, logger: Logger): Promise<FolderMoveResult> => {
  const { vaultPath, protectedPaths, pruneEmptyFolders } = params
  const paths = resolveFolderPaths(params)

  return runMoveUnlessConflicting({ vaultPath, mustRunAlone: true }, async () => {
    const pathsBeforeAndAfter = await listPathsForFolderMove({ vaultPath, paths }, logger)
    const { newPathsByOldPath } = pathsBeforeAndAfter
    assertNothingLandsInProtectedFolder({ newPathsByOldPath, protectedPaths })
    const folderLockPaths = listFolderLockPaths({ vaultPath, paths, newPathsByOldPath })

    return withExclusiveMultiFileLock(folderLockPaths, async () => {
      await assertFolderCanMove({ vaultPath, paths, protectedPaths })
      const { pathsToRewrite, uncheckedPaths } = await scanVault(
        { vaultPath, pathsBeforeAndAfter },
        logger,
      )
      const rewriteLockPaths = listPathsNotYetLocked({
        fullPaths: pathsToRewrite.map((path) => resolveStoredPath(vaultPath, path)),
        lockedPaths: folderLockPaths,
      })

      return withExclusiveMultiFileLock(rewriteLockPaths, () => {
        return renameAndRewrite(
          {
            vaultPath,
            pruneEmptyFolders,
            paths,
            pathsBeforeAndAfter,
            pathsToRewrite,
            uncheckedPaths,
            ownLockedPaths: [...folderLockPaths, ...rewriteLockPaths],
          },
          logger,
        )
      })
    })
  })
}

export const folderMover = { moveFolder }
