/** Undoes a move in two steps:
 *  1. The mover takes the file from its new path back to the old one. It updates
 *     the links in every note as they are now, so a note that was edited since
 *     keeps its edits and its links work.
 *  2. Each file nobody touched since gets the exact text it had. A link can keep a
 *     longer spelling after a move back, and an undo should not rest only on the
 *     code whose mistake somebody may be undoing. */

import type { Logger } from "../../../logger.js"
import { describeError } from "../../../utils/describe-error.js"
import { withExclusiveMultiFileLock, withFileLock } from "../../../utils/file-write-lock.js"
import { statOrNull } from "../../../utils/fs.js"
import { mapWithConcurrency } from "../../../utils/map-with-concurrency.js"
import { isCanvasPath } from "../../obsidian-markdown/file-kinds.js"
import { atomicWriteFile, resolveStoredPath, vaultFs } from "../vault-filesystem.js"
import type { ChangeRecording } from "./change-recorder.js"
import { wouldLinkElsewhere } from "./earlier-links.js"
import type { VaultPaths } from "./earlier-links.js"
import { contentFingerprint } from "./file-state.js"
import type { FileState } from "./file-state.js"
import type { MovedFile, NetChange, UnmovedFile } from "./net-changes.js"
import {
  decideFileUndo,
  describeStepNotAllowed,
  describeWhereItWent,
  hasText,
  isAsOperationLeftIt,
  readEarlierTextOrNull,
  readFileAt,
} from "./undo-decisions.js"
import type { DecisionContext, UndoDecision } from "./undo-decisions.js"
import { describeDecision } from "./undo-outcomes.js"
import type { FileOutcome } from "./undo-outcomes.js"

/** The files read or written at once, which bounds the open files. */
const FILE_CONCURRENCY = 10

export type MoveUndoContext = DecisionContext &
  ChangeRecording &
  Readonly<{
    /** Moves a file as the move tools do. */
    moveFile: (
      params: { fromPath: string; toPath: string },
      logger: Logger,
    ) => Promise<{
      updated_notes: string[]
      pruned_empty_folders: number
      advisories?: string[]
    }>
  }>

/** Where a moved file is, by the names the vault stores. */
type MovedFilePlace =
  /** Only the old path has a file, so nothing is left to move. `isAsBefore` is false
   *  for one that was changed since the move, or is another file. */
  | Readonly<{ kind: "at the old path"; isAsBefore: boolean }>
  | Readonly<{ kind: "at the new path"; isAsLeft: boolean }>

/** Whether a file has the content from before the move. No text is kept of an image
 *  or a PDF, but a move does not change its content, so it is compared with what the
 *  move left. */
const hasContentFromBefore = (
  params: { state: FileState; movedFile: MovedFile; context: DecisionContext },
  logger: Logger,
): boolean => {
  const { state, movedFile, context } = params
  const { versionHistory } = context
  const text = readEarlierTextOrNull({ versionHistory, file: movedFile }, logger)

  if (!text) return isAsOperationLeftIt(state, movedFile)
  return hasText(state, text)
}

/** Reads the files at the two paths of a move. While another call moves the file, both
 *  exist for an instant, so two files are read again under their write locks, which
 *  refuses while that call runs. */
const readBothPaths = async (params: {
  vaultPath: string
  oldPath: string
  newPath: string
}): Promise<[FileState, FileState]> => {
  const { vaultPath, oldPath, newPath } = params
  const readStates = (): Promise<[FileState, FileState]> => {
    return Promise.all([
      readFileAt({ vaultPath, path: oldPath }),
      readFileAt({ vaultPath, path: newPath }),
    ])
  }
  const states = await readStates()

  if (states.some((state) => state.kind === "absent")) return states
  const fullPaths = [oldPath, newPath].map((path) => resolveStoredPath(vaultPath, path))
  return withExclusiveMultiFileLock(fullPaths, readStates)
}

/** Finds the moved file. Throws, with nothing changed, when it cannot be moved
 *  back. */
export const locateMovedFile = async (
  { movedFile, context }: { movedFile: MovedFile; context: DecisionContext },
  logger: Logger,
): Promise<MovedFilePlace> => {
  const { versionHistory, vaultPath, isStepAllowed } = context
  const { path: oldPath, newPath, lastChangeId } = movedFile
  const [stateAtOldPath, stateAtNewPath] = await readBothPaths({ vaultPath, oldPath, newPath })
  const isAtOldPath = stateAtOldPath.kind !== "absent"
  const isAtNewPath = stateAtNewPath.kind !== "absent"
  const isAsLeft = isAsOperationLeftIt(stateAtNewPath, movedFile)

  if (isAtOldPath && isAtNewPath) {
    // A move that stopped halfway leaves both, and so does the undo of one. The new
    // file is the one to delete: a link that was not updated yet still leads to the
    // old one, and without it the link could reach another note of the same name.
    const isHalfMove =
      isAsLeft && hasContentFromBefore({ state: stateAtOldPath, movedFile, context }, logger)
    const nextStep = isHalfMove
      ? `"${oldPath}" has the content from before the move, and "${newPath}" is as the move left it; delete "${newPath}", then undo the operation again`
      : "compare the two, and ask the user which one to keep"
    throw new Error(
      `cannot undo the move, nothing was changed: "${oldPath}" and "${newPath}" both exist; ${nextStep}`,
    )
  }
  if (isAtOldPath) {
    const isAsBefore = hasContentFromBefore({ state: stateAtOldPath, movedFile, context }, logger)
    return { kind: "at the old path", isAsBefore }
  }

  const pathNow = versionHistory.findPathNow({ path: newPath, afterChangeId: lastChangeId }, logger)
  const whereItWent = describeWhereItWent({ path: newPath, pathNow })

  if (!isAtNewPath) {
    throw new Error(`cannot undo the move of "${newPath}", nothing was changed: ${whereItWent}`)
  }

  const isAnotherFile = !isAsLeft && pathNow !== newPath

  if (isAnotherFile) {
    throw new Error(
      `cannot undo the move, nothing was changed: another file is at "${newPath}" now, and of the moved one the history says: ${whereItWent}`,
    )
  }
  if (!isStepAllowed({ step: "move", path: newPath })) {
    throw new Error(
      `cannot undo the move of "${newPath}", nothing was changed: ${describeStepNotAllowed("move")}`,
    )
  }
  return { kind: "at the new path", isAsLeft }
}

const describeUpdatedLinks = (path: string): FileOutcome => {
  return { kind: "undone", file: { path, action: "links_updated" } }
}

/** What moving a file back does to another file of the operation, by the decision
 *  for that file. */
const describeLinkingFile = (decision: UndoDecision, path: string): FileOutcome => {
  if (decision.kind === "changed since") {
    const reason =
      "it was changed since, so it keeps its text; its links to the moved file are updated"
    return { kind: "not undone", file: { path, reason }, wasChangedSince: true }
  }
  // The mover updates the links in this file, which needs only the move tool
  if (decision.kind === "step not allowed") return describeUpdatedLinks(path)
  return describeDecision(decision, path)
}

type LinkingFile = Readonly<{ file: UnmovedFile; outcome: FileOutcome }>

/** Decides for the operation's other files while they are as they were before the
 *  move back. It returns no texts, so that they are never all in memory at once. A
 *  file that cannot be read fails the whole undo here, before anything has moved. */
const decideLinkingFiles = async (
  params: { otherFiles: readonly UnmovedFile[]; context: DecisionContext },
  logger: Logger,
): Promise<LinkingFile[]> => {
  const { otherFiles, context } = params
  return mapWithConcurrency({
    items: otherFiles,
    concurrency: FILE_CONCURRENCY,
    mapper: async (file) => {
      const decision = await decideFileUndo({ file, context }, logger)
      return { file, outcome: describeLinkingFile(decision, file.path) }
    },
  })
}

const describeMovedBack = (movedFile: MovedFile, isAsBefore: boolean): FileOutcome => {
  const { path: oldPath, newPath } = movedFile
  return {
    kind: "undone",
    file: {
      path: newPath,
      action: "moved_back",
      pathNow: oldPath,
      ...(!isAsBefore && { isAsBefore }),
    },
  }
}

type MoveToUndo = Readonly<{
  movedFile: MovedFile
  /** Whether the moved file is as the operation left it. */
  isAsLeft: boolean
  /** The files whose links the move changed. A move creates and deletes no other
   *  file. */
  otherFiles: readonly UnmovedFile[]
}>

/** What undoMove would do. It does not look for notes that link to the moved file
 *  and are not part of the operation. */
export const previewMoveUndo = async (
  params: MoveToUndo & { context: DecisionContext },
  logger: Logger,
): Promise<FileOutcome[]> => {
  const { movedFile, isAsLeft, otherFiles, context } = params
  const linkingFiles = await decideLinkingFiles({ otherFiles, context }, logger)
  return [describeMovedBack(movedFile, isAsLeft), ...linkingFiles.map(({ outcome }) => outcome)]
}

const listVaultPaths = async (vaultPath: string, logger: Logger): Promise<VaultPaths> => {
  const [allPaths, allAssetPaths] = await Promise.all([
    vaultFs.listNotes({ vaultPath }, logger),
    vaultFs.listAssets({ vaultPath }, logger),
  ])
  return { allPaths, allAssetPaths }
}

/** How far a file's change time can lie before the moment it was written. A FAT disk,
 *  such as a USB stick, stores times in steps of two seconds. Linux takes them from a
 *  clock that ticks every 10 ms at most, and the rest is room. */
const CHANGE_TIME_LAG_MS = 2_020

/** The notes and canvases that nobody has written since a time, in epoch
 *  milliseconds. When a file's times leave a doubt, it counts as written. That
 *  includes a file written just before that time, and every file of a vault that was
 *  copied since.
 *  - A write moves the inode change time, which no program can set back.
 *  - On a FAT disk that can be the file's creation time, so the modification time
 *    has to be earlier too. */
const listFilesUntouchedSince = async (
  { vaultPath, since }: { vaultPath: string; since: number },
  logger: Logger,
): Promise<ReadonlySet<string>> => {
  const { allPaths, allAssetPaths } = await listVaultPaths(vaultPath, logger)
  const untouchedPaths = await mapWithConcurrency({
    items: [...allPaths, ...allAssetPaths.filter(isCanvasPath)],
    concurrency: FILE_CONCURRENCY,
    mapper: async (path) => {
      const stats = await statOrNull(resolveStoredPath(vaultPath, path))
      const isUntouched =
        stats && Math.max(stats.ctimeMs, stats.mtimeMs) < since - CHANGE_TIME_LAG_MS
      return isUntouched ? path : null
    },
  })
  return new Set(untouchedPaths.filter((path) => path !== null))
}

/** Writes a file's text from before over what the move back left. Returns whether
 *  the file has that text now; false, with nothing written, when somebody else has
 *  changed it meanwhile. */
const writeOverMoveBack = async (
  params: {
    path: string
    text: Buffer
    /** What the file holds while nobody has changed it. */
    expectedFingerprint: string | null
    context: MoveUndoContext
  },
  logger: Logger,
): Promise<boolean> => {
  const { path, text, expectedFingerprint, context } = params
  const { vaultPath, changeRecorder } = context
  const fullPath = resolveStoredPath(vaultPath, path)

  return withFileLock(fullPath, async () => {
    const state = await readFileAt({ vaultPath, path })

    if (state.kind !== "text" || state.fingerprint !== expectedFingerprint) return false
    if (!state.bytes.equals(text)) {
      await atomicWriteFile({ filePath: fullPath, content: text, changeRecorder }, logger)
    }
    return true
  })
}

/** What the move back did to each file, by the path the file has after it. The undo
 *  still runs, but each change is on record before it is made. */
const readMoveBackChanges = (
  { versionHistory, changeRecorder }: MoveUndoContext,
  logger: Logger,
): ReadonlyMap<string, NetChange> => {
  const undoId = changeRecorder.getOperationId()
  const undoOperation = undoId ? versionHistory.readOperation(undoId, logger) : null
  const files = undoOperation?.files ?? []
  return new Map(files.map((file) => [file.change === "moved" ? file.newPath : file.path, file]))
}

/** Puts the exact earlier text back into a file of the undone operation. Returns
 *  whether the file has it now.
 *  - Where the move back changed the file, that change has to start from what the
 *    undone operation left, or from the earlier text. It does not when somebody
 *    saved the file in between.
 *  - Where it did not, the file has to be as the undone operation left it.
 *  - A file whose earlier link would lead to another note now keeps the mover's text,
 *    which spells that link out. */
const putExactTextBack = async (
  params: {
    /** The path the file has after the move back. */
    path: string
    file: NetChange
    moveBackChange: NetChange | undefined
    movedFilePath: string
    /** The vault's files after the move back. */
    vaultPaths: VaultPaths
    context: MoveUndoContext
  },
  logger: Logger,
): Promise<boolean> => {
  const { path, file, moveBackChange, movedFilePath, vaultPaths, context } = params
  const { versionHistory, vaultPath } = context
  const text = readEarlierTextOrNull({ versionHistory, file }, logger)

  // Only the moved file can have no kept text here, and a move leaves its content as
  // it is
  if (!text) return true
  const textBeforeMoveBack =
    moveBackChange && readEarlierTextOrNull({ versionHistory, file: moveBackChange }, logger)
  const expectedFingerprintsBeforeMoveBack = [file.resultFingerprint, contentFingerprint(text)]
  const wasSavedInBetween =
    textBeforeMoveBack &&
    !expectedFingerprintsBeforeMoveBack.includes(contentFingerprint(textBeforeMoveBack))

  if (wasSavedInBetween) return false
  const stateNow = await readFileAt({ vaultPath, path })
  const linksToCheck = { path, earlierText: text, movedFilePath, vaultPaths }
  const canTakeEarlierText =
    stateNow.kind === "text" && !wouldLinkElsewhere({ ...linksToCheck, textNow: stateNow.bytes })

  if (!canTakeEarlierText) return false
  const expectedFingerprint = (moveBackChange ?? file).resultFingerprint
  return writeOverMoveBack({ path, text, expectedFingerprint, context }, logger)
}

/** Takes back what the move back did to a note that the undone operation left as it
 *  was and that nobody has written since. Such a note was right as it stood. An
 *  example is a link `[[Plan]]` from when no note had that name: after the undone
 *  move of `Draft.md` to `Plan.md`, the move back turns it into `[[Draft]]`. Returns
 *  whether the note has its text now. */
const restoreTextBeforeMoveBack = async (
  params: { path: string; moveBackChange: NetChange | undefined; context: MoveUndoContext },
  logger: Logger,
): Promise<boolean> => {
  const { path, moveBackChange, context } = params
  const text =
    moveBackChange &&
    readEarlierTextOrNull({ versionHistory: context.versionHistory, file: moveBackChange }, logger)

  if (!text) return false
  const expectedFingerprint = moveBackChange.resultFingerprint
  return writeOverMoveBack({ path, text, expectedFingerprint, context }, logger)
}

/** Moves the file back, then puts the exact earlier texts back. */
export const undoMove = async (
  params: MoveToUndo & {
    /** Epoch milliseconds. */
    operationStartedAt: number
    context: MoveUndoContext
  },
  logger: Logger,
): Promise<FileOutcome[]> => {
  const { operationStartedAt, movedFile, isAsLeft, otherFiles, context } = params
  const { path: oldPath, newPath } = movedFile

  // Both of these look at the files before the mover writes to any of them
  const untouchedPaths = await listFilesUntouchedSince(
    { vaultPath: context.vaultPath, since: operationStartedAt },
    logger,
  )
  const linkingFiles = await decideLinkingFiles({ otherFiles, context }, logger)

  const moveResult = await context.moveFile({ fromPath: newPath, toPath: oldPath }, logger)
  const moveBackChanges = readMoveBackChanges(context, logger)
  const vaultPaths = await listVaultPaths(context.vaultPath, logger)

  /** The links work by now, so a text that cannot be written fails nothing. */
  const tryToWriteText = async (
    path: string,
    writeText: () => Promise<boolean>,
  ): Promise<boolean> => {
    try {
      return await writeText()
    } catch (error) {
      logger.warn("undo could not put a file's exact text back", {
        path,
        error: describeError(error),
      })
      return false
    }
  }

  const tryToPutExactTextBack = (path: string, file: NetChange): Promise<boolean> => {
    const moveBackChange = moveBackChanges.get(path)
    return tryToWriteText(path, () => {
      return putExactTextBack(
        { path, file, moveBackChange, movedFilePath: oldPath, vaultPaths, context },
        logger,
      )
    })
  }

  const isAsBefore = isAsLeft && (await tryToPutExactTextBack(oldPath, movedFile))

  const linkingOutcomes = await mapWithConcurrency({
    items: linkingFiles,
    concurrency: FILE_CONCURRENCY,
    mapper: async ({ file, outcome }): Promise<FileOutcome> => {
      const { path } = file
      const isTextRestored = outcome.kind === "undone" && outcome.file.action === "text_restored"

      // The mover can change a file that had its earlier text already: a link in it
      // led to another note of the same name while the moved one was away
      const isChangedByMoveBack = outcome.kind === "unchanged" && moveBackChanges.has(path)
      const needsExactText = isTextRestored || isChangedByMoveBack

      if (!needsExactText || (await tryToPutExactTextBack(path, file))) return outcome
      return describeUpdatedLinks(path)
    },
  })

  const operationPaths = new Set(otherFiles.map(({ path }) => path))
  const noteOutcomes = await mapWithConcurrency({
    items: moveResult.updated_notes.filter((path) => !operationPaths.has(path)),
    concurrency: FILE_CONCURRENCY,
    mapper: async (path): Promise<FileOutcome[]> => {
      const moveBackChange = moveBackChanges.get(path)
      const hasTextBeforeMoveBack =
        untouchedPaths.has(path) &&
        (await tryToWriteText(path, () => {
          return restoreTextBeforeMoveBack({ path, moveBackChange, context }, logger)
        }))
      return hasTextBeforeMoveBack ? [] : [describeUpdatedLinks(path)]
    },
  })

  const movedOutcome = {
    ...describeMovedBack(movedFile, isAsBefore),
    prunedFolderCount: moveResult.pruned_empty_folders,
    advisories: moveResult.advisories ?? [],
  }
  return [movedOutcome, ...linkingOutcomes, ...noteOutcomes.flat()]
}
