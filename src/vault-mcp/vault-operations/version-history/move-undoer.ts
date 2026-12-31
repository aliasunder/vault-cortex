/** Undoes a move in two steps:
 *  1. The mover takes the file from its new path back to the old one. It updates
 *     the links in every note as they are now, so a note that was edited since
 *     keeps its edits and its links work.
 *  2. Each file nobody touched since gets the exact text it had. A link can keep a
 *     longer spelling after a move back, and an undo should not rest only on the
 *     code whose mistake somebody may be undoing. */

import type { Logger } from "../../../logger.js"
import { describeError } from "../../../utils/describe-error.js"
import { withExclusiveFileLock } from "../../../utils/file-write-lock.js"
import { statOrNull } from "../../../utils/fs.js"
import { mapWithConcurrency } from "../../../utils/map-with-concurrency.js"
import { isCanvasPath } from "../../obsidian-markdown/file-kinds.js"
import { atomicWriteFile, resolveStoredPath, vaultFs } from "../vault-filesystem.js"
import type { ChangeRecording } from "./change-recorder.js"
import type { Operation } from "./db/versions-store.js"
import { contentFingerprint } from "./file-state.js"
import type { FileState } from "./file-state.js"
import type { MovedFile, NetChange, UnmovedFile } from "./net-changes.js"
import {
  decideFileUndo,
  describeStepNotAllowed,
  describeWhereItWent,
  isAsOperationLeftIt,
  readEarlierText,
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
      params: { oldPath: string; newPath: string },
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
  | Readonly<{ kind: "at the new path"; keepsLaterEdits: boolean }>

/** Whether a file has the content from before the move. A move leaves a file of
 *  which no text is kept as it is, so the content from after it is the same. */
const hasContentFromBefore = (
  params: { state: FileState; movedFile: MovedFile; context: DecisionContext },
  logger: Logger,
): boolean => {
  const { state, movedFile, context } = params
  const { versionHistory } = context
  const text = readEarlierText({ versionHistory, file: movedFile }, logger)

  if (!text) return isAsOperationLeftIt(state, movedFile)
  return state.kind !== "absent" && state.fingerprint === contentFingerprint(text)
}

/** Finds the moved file. Throws, with nothing changed, when it cannot be moved
 *  back. */
export const locateMovedFile = async (
  { movedFile, context }: { movedFile: MovedFile; context: DecisionContext },
  logger: Logger,
): Promise<MovedFilePlace> => {
  const { versionHistory, vaultPath, isStepAllowed } = context
  const { path: oldPath, newPath, lastChangeId } = movedFile
  const [stateAtOldPath, stateAtNewPath] = await Promise.all([
    readFileAt({ vaultPath, path: oldPath }),
    readFileAt({ vaultPath, path: newPath }),
  ])
  const isAtOldPath = stateAtOldPath.kind !== "absent"
  const isAtNewPath = stateAtNewPath.kind !== "absent"
  const isAsLeft = isAsOperationLeftIt(stateAtNewPath, movedFile)

  if (isAtOldPath && isAtNewPath) {
    // A move that stopped halfway leaves both, and so does the undo of one. The new
    // file is the one to delete: a link that was not updated yet still leads to the
    // old one, and without it the link could reach another note of the same name.
    const isHalfMove =
      isAsLeft && hasContentFromBefore({ state: stateAtOldPath, movedFile, context }, logger)
    const wayOn = isHalfMove
      ? `"${oldPath}" has the content from before the move, and "${newPath}" is as the move left it; delete "${newPath}", then undo the operation again`
      : "compare the two, and ask the user which one to keep"
    throw new Error(
      `cannot undo the move, nothing was changed: "${oldPath}" and "${newPath}" both exist; ${wayOn}`,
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
  if (!isAsLeft && pathNow !== newPath) {
    throw new Error(
      `cannot undo the move, nothing was changed: another file is at "${newPath}" now, and of the moved one the history says: ${whereItWent}`,
    )
  }
  if (!isStepAllowed({ step: "move", path: newPath })) {
    throw new Error(
      `cannot undo the move of "${newPath}", nothing was changed: ${describeStepNotAllowed("move")}`,
    )
  }
  return { kind: "at the new path", keepsLaterEdits: !isAsLeft }
}

/** What moving a file back does to another file of the operation, by the decision
 *  for that file. */
const describeLinkingFile = (decision: UndoDecision, path: string): FileOutcome => {
  if (decision.kind === "changed since") {
    const reason =
      "it was changed since, so it keeps its text; its links to the moved file are updated"
    return { kind: "not undone", file: { path, reason } }
  }
  // The mover updates the links in it without the tool that writes such a file
  if (decision.kind === "step not allowed") {
    return { kind: "undone", file: { path, action: "links_updated" } }
  }
  return describeDecision(decision, path)
}

type LinkingFile = Readonly<{ file: UnmovedFile; outcome: FileOutcome }>

/** Decides for the operation's other files while they are as they were before the
 *  move back. The texts are read again later, so that no move holds all of them. */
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

const describeMovedBack = (movedFile: MovedFile, keepsLaterEdits: boolean): FileOutcome => {
  const { path: oldPath, newPath } = movedFile
  return {
    kind: "undone",
    file: {
      path: newPath,
      action: "moved_back",
      newPath: oldPath,
      ...(keepsLaterEdits && { keepsLaterEdits }),
    },
  }
}

type MoveToUndo = Readonly<{
  movedFile: MovedFile
  keepsLaterEdits: boolean
  otherFiles: readonly UnmovedFile[]
}>

/** What undoMove would do. It does not look for notes that link to the moved file
 *  and are not part of the operation. */
export const previewMoveUndo = async (
  params: MoveToUndo & { context: DecisionContext },
  logger: Logger,
): Promise<FileOutcome[]> => {
  const { movedFile, keepsLaterEdits, otherFiles, context } = params
  const linkingFiles = await decideLinkingFiles({ otherFiles, context }, logger)
  return [
    describeMovedBack(movedFile, keepsLaterEdits),
    ...linkingFiles.map(({ outcome }) => outcome),
  ]
}

/** How far a file's change time can lie before the moment it was written. Linux
 *  takes it from a clock that ticks every 10 ms at most, and the rest is room. */
const CHANGE_TIME_LAG_MS = 20

/** The notes and canvases that nobody has written since a time, in epoch
 *  milliseconds. In doubt a file counts as written: one written just before that
 *  time does, and so does every file of a vault copied since.
 *  - A write moves the inode change time, which no program can set back.
 *  - On a FAT disk that can be the file's creation time, so the modification time
 *    has to be earlier too. */
const listFilesUntouchedSince = async (
  { vaultPath, since }: { vaultPath: string; since: number },
  logger: Logger,
): Promise<ReadonlySet<string>> => {
  const [notePaths, assetPaths] = await Promise.all([
    vaultFs.listNotes({ vaultPath }, logger),
    vaultFs.listAssets({ vaultPath }, logger),
  ])
  const untouchedPaths = await mapWithConcurrency({
    items: [...notePaths, ...assetPaths.filter(isCanvasPath)],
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

  return withExclusiveFileLock(fullPath, async () => {
    const state = await readFileAt({ vaultPath, path })

    if (state.kind !== "text" || state.fingerprint !== expectedFingerprint) return false
    if (!state.bytes.equals(text)) {
      await atomicWriteFile({ filePath: fullPath, content: text, changeRecorder }, logger)
    }
    return true
  })
}

/** What the move back did to each file, by the path the file has after it. */
const readOwnChanges = (
  { versionHistory, changeRecorder }: MoveUndoContext,
  logger: Logger,
): ReadonlyMap<string, NetChange> => {
  const undoId = changeRecorder.getOperationId()
  const files = (undoId && versionHistory.readOperation(undoId, logger)?.files) || []
  return new Map(files.map((file) => [file.change === "moved" ? file.newPath : file.path, file]))
}

/** Puts the exact earlier text back into a file of the undone operation. Returns
 *  whether the file has it now.
 *  - Where the move back changed the file, that change has to start from what the
 *    undone operation left, or from the earlier text. It does not when somebody
 *    saved the file in between.
 *  - Where it did not, the file has to be as the undone operation left it. */
const putExactTextBack = async (
  params: {
    /** The path the file has after the move back. */
    path: string
    file: NetChange
    ownChange: NetChange | undefined
    context: MoveUndoContext
  },
  logger: Logger,
): Promise<boolean> => {
  const { path, file, ownChange, context } = params
  const { versionHistory } = context
  const text = readEarlierText({ versionHistory, file }, logger)

  // A file of which no text is kept was moved with its content as it is
  if (!text) return true
  const textBeforeOwnChange =
    ownChange && readEarlierText({ versionHistory, file: ownChange }, logger)
  const expectedStarts = [file.resultFingerprint, contentFingerprint(text)]
  const wasSavedInBetween =
    textBeforeOwnChange && !expectedStarts.includes(contentFingerprint(textBeforeOwnChange))

  if (wasSavedInBetween) return false
  const expectedFingerprint = (ownChange ?? file).resultFingerprint
  return writeOverMoveBack({ path, text, expectedFingerprint, context }, logger)
}

/** Takes back what the move back did to a note that the undone operation left as it
 *  was and that nobody has written since. Such a note was right as it stood. An
 *  example is a link to a name that no note had until the undone move gave it to
 *  one. Returns whether the note has its text now. */
const leaveNoteAsItWas = async (
  params: { path: string; ownChange: NetChange | undefined; context: MoveUndoContext },
  logger: Logger,
): Promise<boolean> => {
  const { path, ownChange, context } = params
  const text =
    ownChange &&
    readEarlierText({ versionHistory: context.versionHistory, file: ownChange }, logger)

  if (!text) return false
  const expectedFingerprint = ownChange.resultFingerprint
  return writeOverMoveBack({ path, text, expectedFingerprint, context }, logger)
}

const describeUpdatedLinks = (path: string): FileOutcome => {
  return { kind: "undone", file: { path, action: "links_updated" } }
}

/** Moves the file back, then puts the exact earlier texts back. */
export const undoMove = async (
  params: MoveToUndo & { operation: Operation; context: MoveUndoContext },
  logger: Logger,
): Promise<FileOutcome[]> => {
  const { operation, movedFile, keepsLaterEdits, otherFiles, context } = params
  const { path: oldPath, newPath } = movedFile
  const since = operation.startedAt
  const untouchedPaths = await listFilesUntouchedSince(
    { vaultPath: context.vaultPath, since },
    logger,
  )
  const linkingFiles = await decideLinkingFiles({ otherFiles, context }, logger)
  const moveResult = await context.moveFile({ oldPath: newPath, newPath: oldPath }, logger)
  const ownChanges = readOwnChanges(context, logger)

  /** The links work by now, so a text that cannot be written fails nothing. */
  const succeeds = async (path: string, writeText: () => Promise<boolean>): Promise<boolean> => {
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

  const givesExactText = (path: string, file: NetChange): Promise<boolean> => {
    const ownChange = ownChanges.get(path)
    return succeeds(path, () => putExactTextBack({ path, file, ownChange, context }, logger))
  }

  // Also true for a file that somebody saved while the move back ran
  const wentBackWithLaterEdits = keepsLaterEdits || !(await givesExactText(oldPath, movedFile))

  const linkingOutcomes = await mapWithConcurrency({
    items: linkingFiles,
    concurrency: FILE_CONCURRENCY,
    mapper: async ({ file, outcome }): Promise<FileOutcome> => {
      const { path } = file
      const isTextRestored = outcome.kind === "undone" && outcome.file.action === "text_restored"

      // The mover can change a file that had its earlier text already: a link in it
      // led to another note of the same name while the moved one was away
      const isChangedByMoveBack = outcome.kind === "unchanged" && ownChanges.has(path)
      const getsExactText = isTextRestored || isChangedByMoveBack

      if (!getsExactText || (await givesExactText(path, file))) return outcome
      return describeUpdatedLinks(path)
    },
  })

  const operationPaths = new Set(otherFiles.map(({ path }) => path))
  const noteOutcomes = await mapWithConcurrency({
    items: moveResult.updated_notes.filter((path) => !operationPaths.has(path)),
    concurrency: FILE_CONCURRENCY,
    mapper: async (path): Promise<FileOutcome[]> => {
      const ownChange = ownChanges.get(path)
      const isLeftAsItWas =
        untouchedPaths.has(path) &&
        (await succeeds(path, () => leaveNoteAsItWas({ path, ownChange, context }, logger)))
      return isLeftAsItWas ? [] : [describeUpdatedLinks(path)]
    },
  })

  const movedOutcome = {
    ...describeMovedBack(movedFile, wentBackWithLaterEdits),
    prunedFolderCount: moveResult.pruned_empty_folders,
    advisories: moveResult.advisories ?? [],
  }
  return [movedOutcome, ...linkingOutcomes, ...noteOutcomes.flat()]
}
