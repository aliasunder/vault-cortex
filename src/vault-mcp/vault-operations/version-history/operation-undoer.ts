/** Puts back everything one operation changed. A file that is not as the operation
 *  left it is left alone and named. What the undo changes is recorded like any
 *  call's changes, so an undo can be undone.
 *  - Each file the operation created, edited or deleted is undone on its own.
 *  - A moved file goes back with every link to it (move-undoer.ts). */

import type { Logger } from "../../../logger.js"
import { caseFoldPath } from "../../../utils/case-fold-path.js"
import { describeError } from "../../../utils/describe-error.js"
import { withExclusiveFileLock } from "../../../utils/file-write-lock.js"
import { isErrnoException } from "../../../utils/is-errno-exception.js"
import { mapWithConcurrency } from "../../../utils/map-with-concurrency.js"
import { atomicWriteFile, resolveStoredPath } from "../vault-filesystem.js"
import { EarlierTextNotKeptError } from "./change-recorder.js"
import { createFileAgain } from "./create-file-again.js"
import type { Operation } from "./db/versions-store.js"
import { locateMovedFile, previewMoveUndo, undoMove } from "./move-undoer.js"
import type { MoveUndoContext } from "./move-undoer.js"
import { isMovedFile } from "./net-changes.js"
import type { MovedFile, NetChange, UnmovedFile } from "./net-changes.js"
import { decideFileUndo } from "./undo-decisions.js"
import { describeDecision } from "./undo-outcomes.js"
import type { FileOutcome, NotUndoneFile, UndoneFile } from "./undo-outcomes.js"
import type { OperationChanges } from "./version-history.js"

/** The files put back at once, which bounds the open files. */
const FILE_CONCURRENCY = 10

export type UndoResult = Readonly<{
  /** The operation that was undone. */
  operation: Operation
  undone: UndoneFile[]
  notUndone: NotUndoneFile[]
  /** How many files were already as they were before the operation. */
  unchangedCount: number
  prunedFolderCount: number
  advisories: string[]
}>

type UndoContext = MoveUndoContext &
  Readonly<{
    windowsBindMount: boolean
    /** Deletes a file as the delete tools do. `checkBeforeDelete` runs inside the
     *  file's lock and stops the delete by throwing. */
    deleteFile: (
      params: { path: string; checkBeforeDelete: () => Promise<void> },
      logger: Logger,
    ) => Promise<{ prunedFolderCount: number }>
  }>

type FileInContext = Readonly<{ file: UnmovedFile; context: UndoContext }>

// ── One file ───────────────────────────────────────────────────

const decideFileOutcome = async (
  { file, context }: FileInContext,
  logger: Logger,
): Promise<FileOutcome> => {
  const decision = await decideFileUndo({ file, context }, logger)
  return describeDecision(decision, file.path)
}

/** Deletes a file the operation created. The delete takes the file's lock itself,
 *  so the decision is made again inside it. */
const deleteCreatedFile = async (
  { file, context }: FileInContext,
  logger: Logger,
): Promise<FileOutcome> => {
  const { path } = file
  const outcome = await decideFileOutcome({ file, context }, logger)

  if (outcome.kind !== "undone") return outcome

  const checkBeforeDelete = async (): Promise<void> => {
    const outcomeNow = await decideFileOutcome({ file, context }, logger)

    switch (outcomeNow.kind) {
      case "undone":
        return
      case "not undone":
        throw new Error(outcomeNow.file.reason)
      case "unchanged":
        // Nothing has this exact name any more, so the delete could only reach
        // another spelling of it
        throw new Error("it is no longer at this path")
    }
  }
  const { prunedFolderCount } = await context.deleteFile({ path, checkBeforeDelete }, logger)
  return { ...outcome, prunedFolderCount }
}

/** Puts the earlier text of an edited or deleted file back. */
const putTextBack = async (
  { file, context }: FileInContext,
  logger: Logger,
): Promise<FileOutcome> => {
  const { path, modeBefore } = file
  const { vaultPath, windowsBindMount, changeRecorder } = context
  const fullPath = resolveStoredPath(vaultPath, path)

  return withExclusiveFileLock(fullPath, async () => {
    const decision = await decideFileUndo({ file, context }, logger)
    const outcome = describeDecision(decision, path)

    if (decision.kind === "write text") {
      const { text } = decision
      await atomicWriteFile({ filePath: fullPath, content: text, changeRecorder }, logger)
      return outcome
    }
    if (decision.kind === "create again") {
      const { text } = decision
      const advisories = await createFileAgain(
        { vaultPath, fullPath, text, modeBefore, windowsBindMount, changeRecorder },
        logger,
      )
      return { ...outcome, advisories }
    }
    return outcome
  })
}

const undoFile = ({ file, context }: FileInContext, logger: Logger): Promise<FileOutcome> => {
  return file.change === "created"
    ? deleteCreatedFile({ file, context }, logger)
    : putTextBack({ file, context }, logger)
}

/** Why a file could not be put back. The server's own errors say what is wrong. A
 *  Node error's text can hold the server's paths, so only its code is given. */
const describeFailure = (error: unknown): string => {
  // Checked first, because this error carries an error code too
  if (error instanceof EarlierTextNotKeptError) return error.message
  if (isErrnoException(error)) return `it could not be changed (${error.code})`
  return error instanceof Error ? error.message : "it could not be changed"
}

/** Handles each file, a few at a time, and goes on after one that fails. Two files
 *  that share a write lock go one after the other, because the second would fail
 *  while the first holds it: `Spec.md` and `spec.md`, or `Sınır.md` and `Sinir.md`. */
const handleEachFile = async (
  params: {
    files: readonly UnmovedFile[]
    handleFile: (file: UnmovedFile) => Promise<FileOutcome>
  },
  logger: Logger,
): Promise<FileOutcome[]> => {
  const handleOrExplain = async (file: UnmovedFile): Promise<FileOutcome> => {
    try {
      return await params.handleFile(file)
    } catch (error) {
      const { path } = file
      logger.warn("undo left a file alone", { path, error: describeError(error) })
      return { kind: "not undone", file: { path, reason: describeFailure(error) } }
    }
  }
  // The locks fold their paths in the same way (file-write-lock.ts)
  const filesByLock = Map.groupBy(params.files, ({ path }) => caseFoldPath(path))
  const outcomesByLock = await mapWithConcurrency({
    items: [...filesByLock.values()],
    concurrency: FILE_CONCURRENCY,
    mapper: (files) => {
      return mapWithConcurrency({ items: files, concurrency: 1, mapper: handleOrExplain })
    },
  })
  return outcomesByLock.flat()
}

// ── The operation ──────────────────────────────────────────────

/** Separates the moved file from the others, which are sorted by path: a call that
 *  changes several files at once records them in no fixed order. No tool moves more
 *  than one file in a call. */
const splitMovedFile = (
  files: readonly NetChange[],
): Readonly<{ movedFile: MovedFile | undefined; otherFiles: UnmovedFile[] }> => {
  const [movedFile, ...furtherMovedFiles] = files.filter(isMovedFile)

  if (furtherMovedFiles.length > 0) {
    throw new Error("cannot undo an operation that moved several files, nothing was changed")
  }
  const isUnmovedFile = (file: NetChange): file is UnmovedFile => !isMovedFile(file)
  const otherFiles = files.filter(isUnmovedFile)
  return { movedFile, otherFiles: otherFiles.toSorted((a, b) => (a.path < b.path ? -1 : 1)) }
}

/** With the moved file at its old path again, a file that was changed since can
 *  still link to the new one. */
const nameLinksLeftBehind = (outcome: FileOutcome, movedFile: MovedFile): FileOutcome => {
  const canLinkToNewPath = outcome.kind === "not undone" && outcome.wasChangedSince

  if (!canLinkToNewPath) return outcome
  const { path, reason } = outcome.file
  return {
    ...outcome,
    file: { path, reason: `${reason}; a link in it can still lead to "${movedFile.newPath}"` },
  }
}

const undoFiles = async (
  params: OperationChanges & { dryRun: boolean; context: UndoContext },
  logger: Logger,
): Promise<FileOutcome[]> => {
  const { operation, files, dryRun, context } = params
  const { movedFile, otherFiles } = splitMovedFile(files)
  const handleFile = (file: UnmovedFile): Promise<FileOutcome> => {
    return dryRun
      ? decideFileOutcome({ file, context }, logger)
      : undoFile({ file, context }, logger)
  }

  if (!movedFile) return handleEachFile({ files: otherFiles, handleFile }, logger)

  const place = await locateMovedFile({ movedFile, context }, logger)

  // An earlier undo put the file back but left others out, or somebody moved it back
  if (place.kind === "at the old path") {
    const outcomes = await handleEachFile({ files: otherFiles, handleFile }, logger)
    const reason = "the file at this path now was changed since, or is another one"
    const movedOutcome: FileOutcome = place.isAsBefore
      ? { kind: "unchanged" }
      : { kind: "not undone", file: { path: movedFile.path, reason } }
    return [movedOutcome, ...outcomes.map((outcome) => nameLinksLeftBehind(outcome, movedFile))]
  }
  const { keepsLaterEdits } = place
  const moveToUndo = { movedFile, keepsLaterEdits, otherFiles, context }
  return dryRun
    ? previewMoveUndo(moveToUndo, logger)
    : undoMove({ ...moveToUndo, operationStartedAt: operation.startedAt }, logger)
}

const sumUpOutcomes = (operation: Operation, outcomes: readonly FileOutcome[]): UndoResult => {
  const undoneOutcomes = outcomes.filter((outcome) => outcome.kind === "undone")
  const notUndoneOutcomes = outcomes.filter((outcome) => outcome.kind === "not undone")
  return {
    operation,
    undone: undoneOutcomes.map(({ file }) => file),
    notUndone: notUndoneOutcomes.map(({ file }) => file),
    unchangedCount: outcomes.length - undoneOutcomes.length - notUndoneOutcomes.length,
    prunedFolderCount: undoneOutcomes
      .map(({ prunedFolderCount }) => prunedFolderCount ?? 0)
      .reduce((sum, count) => sum + count, 0),
    advisories: undoneOutcomes.flatMap(({ advisories }) => advisories ?? []),
  }
}

/** Undoes an operation, or with `dryRun` says what an undo would do now.
 *  - Throws, with nothing changed, for an operation the history does not hold, for
 *    one that is still running or being undone, and for a move that cannot be
 *    undone.
 *  - A file that cannot be put back is named in the result, and the others are put
 *    back. The same call again finishes the rest. */
const undoOperation = async (
  params: UndoContext & { operationId: string; dryRun: boolean },
  logger: Logger,
): Promise<UndoResult> => {
  const { operationId, dryRun, ...context } = params
  const { versionHistory } = context

  const undoOrPreview = async (): Promise<UndoResult> => {
    const operationChanges = versionHistory.readOperation(operationId, logger)

    if (!operationChanges) throw new Error(`no such operation: "${operationId}"`)
    const outcomes = await undoFiles({ ...operationChanges, dryRun, context }, logger)
    const result = sumUpOutcomes(operationChanges.operation, outcomes)
    logger.info(dryRun ? "previewed an undo" : "undid an operation", {
      operationId,
      undone: result.undone.length,
      notUndone: result.notUndone.length,
      unchanged: result.unchangedCount,
    })
    return result
  }

  // A preview does not hold the operation, so it never blocks an undo
  if (dryRun) {
    versionHistory.assertOperationNotInUse(operationId)
    return undoOrPreview()
  }
  return versionHistory.holdOperation(operationId, undoOrPreview)
}

export const operationUndoer = { undoOperation }
