/** The checks every move runs, whichever kind of entry it moves: the entries its
 *  paths open, the spellings they are stored under, what counts as a letter-case
 *  rename, and which moves may run at the same time. */

import { isInsideProtectedFolderEntry } from "./vault-filesystem.js"
import { readVisibleStoredPath } from "./stored-path.js"
import type { StoredPath } from "./stored-path.js"
import { UnkeepableOpeningBlockError } from "../obsidian-markdown/frontmatter.js"
import { foldPathAsMacDisk } from "../../utils/case-fold-path.js"

/** The error a move aborts with when a note or Canvas it must rewrite cannot be
 *  planned. The message says which step failed:
 *  - "could not rewrite": the rewrite would leave `---` lines at the top of
 *    the note that the server cannot keep as properties. The error keeps its
 *    class, because the tool layer picks the remedy it appends by that class
 *    (tool-helpers.ts).
 *  - "could not read": any other failure. */
export const buildMoveAbortError = (params: { subject: string; error: unknown }): Error => {
  const { subject, error } = params

  if (error instanceof UnkeepableOpeningBlockError) {
    return new UnkeepableOpeningBlockError(
      `move aborted: could not rewrite ${subject}: ${error.message}. Nothing was written.`,
      { cause: error },
    )
  }
  return new Error(`move aborted: could not read ${subject}. Nothing was written.`, {
    cause: error,
  })
}

/** Refuses a move whose source or destination opens a hidden entry or one
 *  inside a protected folder, judged by the entries the paths open, and
 *  returns both stored paths for the checks that follow. moveNoteOrFile runs
 *  the same checks on the canonical spellings before the lock; a mount can
 *  open a guarded entry under a spelling they pass. The protected-folder
 *  errors quote the canonical paths. */
export const readGuardedStoredPaths = async (params: {
  vaultPath: string
  oldFullPath: string
  canonicalOldPath: string
  newFullPath: string
  canonicalNewPath: string
  protectedPaths: readonly string[]
}): Promise<{ oldStoredPath: StoredPath; newStoredPath: StoredPath }> => {
  const { vaultPath, protectedPaths } = params
  const oldStoredPath = await readVisibleStoredPath({ vaultPath, fullPath: params.oldFullPath })
  const newStoredPath = await readVisibleStoredPath({ vaultPath, fullPath: params.newFullPath })
  const sourceIsProtected = await isInsideProtectedFolderEntry({
    vaultPath,
    storedPath: oldStoredPath,
    protectedPaths,
  })

  if (sourceIsProtected) {
    throw new Error(`cannot move protected path "${params.canonicalOldPath}"`)
  }

  const destinationIsProtected = await isInsideProtectedFolderEntry({
    vaultPath,
    storedPath: newStoredPath,
    protectedPaths,
  })

  if (destinationIsProtected) {
    throw new Error(`cannot move into protected path "${params.canonicalNewPath}"`)
  }
  return { oldStoredPath, newStoredPath }
}

/** The refusal for a spelling that opens an entry stored under another name:
 *  a character the filesystem ignores in names, a trailing dot a mount drops,
 *  or, for a destination folder, letter case as well. The message takes a
 *  filesystem error's form, which the path tools' "filesystem error code"
 *  entry covers. */
const storedUnderAnotherNameMessage = (params: { path: string; storedPath: string }): string => {
  return `ENOENT: "${params.path}" is stored as "${params.storedPath}"; use the spelling a listing returns`
}

/** Refuses a move whose existing source, or whose destination's existing
 *  parent folders, are stored under names other than the ones the move works
 *  with. The path lists, the backlink scan and every rewritten link carry the
 *  working spelling, so a source or a destination folder opened through an
 *  alias beyond the case fold would move the entry under its stored name
 *  while the links pointed at the alias. The destination's final name is the
 *  caller's to choose, so only its existing parents are compared. A source
 *  refusal quotes the canonical spelling the caller sent. */
export const assertMoveWorksWithStoredSpellings = (params: {
  oldPath: string
  oldStoredPath: StoredPath
  canonicalOldPath: string
  newPath: string
  newStoredPath: StoredPath
}): void => {
  const { names: oldStoredNames, identities: oldStoredIdentities } = params.oldStoredPath
  const storedOldPath = oldStoredNames.join("/")
  // A missing source has no stored name, only the requested names past its
  // last existing folder, so the not-found check reports it instead.
  const sourceExists = oldStoredIdentities.length === oldStoredNames.length
  const sourceStoredElsewhere = sourceExists && storedOldPath !== params.oldPath

  if (sourceStoredElsewhere) {
    throw new Error(
      storedUnderAnotherNameMessage({ path: params.canonicalOldPath, storedPath: storedOldPath }),
    )
  }

  const { names, identities } = params.newStoredPath
  const existingSegmentCount = identities.length
  const parentCount = names.length - 1
  const existingParentCount = Math.min(existingSegmentCount, parentCount)
  const requestedNames = params.newPath.split("/")
  const requestedParents = requestedNames.slice(0, existingParentCount)
  const storedParents = names.slice(0, existingParentCount)
  const parentsMatch = requestedParents.every((name, index) => name === storedParents[index])

  if (parentsMatch) return
  const storedNewPath = [...storedParents, ...requestedNames.slice(existingParentCount)].join("/")
  throw new Error(
    storedUnderAnotherNameMessage({ path: params.newPath, storedPath: storedNewPath }),
  )
}

/** Also true for two Unicode forms of one name and for "Maße" and "Masse",
 *  because a Mac's disk holds each pair as one file too. */
export const differOnlyInLetterCase = (params: { oldPath: string; newPath: string }): boolean => {
  return foldPathAsMacDisk(params.oldPath) === foldPathAsMacDisk(params.newPath)
}

/** The moves running now, each from before it lists the vault to its last save. */
const runningMoves = new Set<{ vaultPath: string; runsAlone: boolean }>()

/** Runs a whole move, its listing of the vault included, unless it would overlap
 *  a move that runs alone in the same vault, or runs alone itself while another
 *  move is running.
 *  - The later call is refused, as it is when a file lock is taken.
 *  - A move that runs alone takes notes away from the paths another move listed,
 *    so that move would miss them and leave their links broken.
 *  - Other moves can overlap, because nothing is missing while they run. */
export const runUnlessMovesOverlap = async <T>(
  params: { vaultPath: string; runsAlone: boolean },
  listVaultAndMove: () => Promise<T>,
): Promise<T> => {
  const { vaultPath, runsAlone } = params
  const overlaps = [...runningMoves].some((running) => {
    return running.vaultPath === vaultPath && (running.runsAlone || runsAlone)
  })

  if (overlaps) throw new Error("concurrent write in progress")

  const move = { vaultPath, runsAlone }
  runningMoves.add(move)
  try {
    return await listVaultAndMove()
  } finally {
    runningMoves.delete(move)
  }
}

/** runUnlessMovesOverlap for the move of one note or file. Both paths are
 *  canonical. Only a letter-case rename runs alone, because it takes its note or
 *  file out of the vault for seconds (letter-case-renamer.ts). */
export const runUnlessLetterCaseRenameOverlaps = async <T>(
  params: { vaultPath: string; oldPath: string; newPath: string },
  listVaultAndMove: () => Promise<T>,
): Promise<T> => {
  const runsAlone = differOnlyInLetterCase(params)
  return runUnlessMovesOverlap({ vaultPath: params.vaultPath, runsAlone }, listVaultAndMove)
}
