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
import { describeDecision, describeFailure } from "./undo-outcomes.js"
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
const locateMovedFile = async (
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

  const placeNow = versionHistory.findPlaceNow(
    { path: newPath, afterChangeId: lastChangeId },
    logger,
  )
  const whereItWent = describeWhereItWent({ path: newPath, placeNow })

  if (!isAtNewPath) {
    throw new Error(`cannot undo the move of "${newPath}", nothing was changed: ${whereItWent}`)
  }

  const isStillThere = placeNow.kind === "at a path" && placeNow.path === newPath
  const isAnotherFile = !isAsLeft && !isStillThere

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

/** What the undo comes to for another file of the operation when the mover updates
 *  the links in it. That needs neither the tool that writes the file nor a kept
 *  text. */
const describeLinkingFile = (decision: UndoDecision, path: string): FileOutcome => {
  switch (decision.kind) {
    case "changed since": {
      const reason =
        "it was changed since, so it keeps its text; any link in it to the moved file is updated"
      return { kind: "not undone", file: { path, reason } }
    }
    case "step not allowed":
    case "no earlier version":
    case "left alone":
      return describeUpdatedLinks(path)
    default:
      return describeDecision(decision, path)
  }
}

type LinkingFile = Readonly<{
  file: UnmovedFile
  /** What to report when the mover updates the links in it. */
  outcome: FileOutcome
  /** What to report when the mover leaves it, for example because somebody has
   *  removed the link since. */
  outcomeWithoutUpdate: FileOutcome
}>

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
      return {
        file,
        outcome: describeLinkingFile(decision, file.path),
        outcomeWithoutUpdate: describeDecision(decision, file.path),
      }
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

/** What undoMove would do. It does not look for links: neither for notes outside the
 *  operation that link to the moved file, nor whether the operation's files still
 *  do. */
const previewMoveUndo = async (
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

/** What a link in an earlier text is checked against: the moved file's path and the
 *  vault's files, both after the move back. */
type LinkCheck = Readonly<{ movedFilePath: string; vaultPaths: VaultPaths }>

/** Whether a file has its exact earlier text after the move back, or why not. */
type ExactTextResult = Readonly<{ isBack: true }> | Readonly<{ isBack: false; reason: string }>

const CHANGED_IN_BETWEEN: ExactTextResult = { isBack: false, reason: "it was changed since" }

/** Puts a file's exact earlier text back after the move back.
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
    /** What the undone operation did to the file. For a note it never touched, this is
     *  what the move back did. */
    file: NetChange
    moveBackChange: NetChange | undefined
    /** Left out for a note that was right as it stood, wherever its links lead. */
    linkCheck?: LinkCheck
    context: MoveUndoContext
  },
  logger: Logger,
): Promise<ExactTextResult> => {
  const { path, file, moveBackChange, linkCheck, context } = params
  const { versionHistory, vaultPath, changeRecorder } = context
  const text = readEarlierTextOrNull({ versionHistory, file }, logger)

  // Only the moved file can have no kept text here, and a move leaves its content as
  // it is
  if (!text) return { isBack: true }
  const textBeforeMoveBack =
    moveBackChange && readEarlierTextOrNull({ versionHistory, file: moveBackChange }, logger)
  const expectedFingerprintsBeforeMoveBack = [file.resultFingerprint, contentFingerprint(text)]
  const wasSavedInBetween =
    textBeforeMoveBack &&
    !expectedFingerprintsBeforeMoveBack.includes(contentFingerprint(textBeforeMoveBack))

  if (wasSavedInBetween) return CHANGED_IN_BETWEEN
  const expectedFingerprint = (moveBackChange ?? file).resultFingerprint
  const fullPath = resolveStoredPath(vaultPath, path)

  return withFileLock(fullPath, async () => {
    const state = await readFileAt({ vaultPath, path })

    if (state.kind !== "text" || state.fingerprint !== expectedFingerprint) {
      return CHANGED_IN_BETWEEN
    }
    if (state.bytes.equals(text)) return { isBack: true }
    const leadsElsewhere =
      linkCheck &&
      wouldLinkElsewhere({ ...linkCheck, path, earlierText: text, textNow: state.bytes })

    if (leadsElsewhere) {
      return { isBack: false, reason: "a link in its earlier text would lead to another file now" }
    }
    await atomicWriteFile({ filePath: fullPath, content: text, changeRecorder }, logger)
    return { isBack: true }
  })
}

/** Moves the file back, then puts the exact earlier texts back. */
const undoMove = async (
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
  const updatedPaths = new Set(moveResult.updated_notes)
  const moveBackChanges = readMoveBackChanges(context, logger)
  const linkCheck = {
    movedFilePath: oldPath,
    vaultPaths: await listVaultPaths(context.vaultPath, logger),
  }

  /** The links work by now, so a text that cannot be written fails nothing. */
  const tryToPutExactTextBack = async (params: {
    path: string
    file: NetChange
    linkCheck?: LinkCheck
  }): Promise<ExactTextResult> => {
    const { path } = params
    const moveBackChange = moveBackChanges.get(path)
    try {
      return await putExactTextBack({ ...params, moveBackChange, context }, logger)
    } catch (error) {
      logger.warn("undo could not put a file's exact text back", {
        path,
        error: describeError(error),
      })
      return { isBack: false, reason: describeFailure(error) }
    }
  }

  const movedText = isAsLeft
    ? await tryToPutExactTextBack({ path: oldPath, file: movedFile, linkCheck })
    : CHANGED_IN_BETWEEN

  const linkingOutcomes = await mapWithConcurrency({
    items: linkingFiles,
    concurrency: FILE_CONCURRENCY,
    mapper: async (linkingFile): Promise<FileOutcome> => {
      const { file, outcomeWithoutUpdate } = linkingFile
      const { path } = file
      const isUpdatedByMover = updatedPaths.has(path)
      const outcome = isUpdatedByMover ? linkingFile.outcome : outcomeWithoutUpdate
      const isTextRestored = outcome.kind === "undone" && outcome.file.action === "text_restored"

      // The mover can change a file that had its earlier text already: a link in it
      // led to another note of the same name while the moved one was away
      const isChangedByMoveBack = outcome.kind === "unchanged" && isUpdatedByMover
      const needsExactText = isTextRestored || isChangedByMoveBack

      if (!needsExactText) return outcome
      const exactText = await tryToPutExactTextBack({ path, file, linkCheck })

      if (exactText.isBack) return outcome
      if (isUpdatedByMover) return describeUpdatedLinks(path)
      return { kind: "not undone", file: { path, reason: exactText.reason } }
    },
  })

  const operationPaths = new Set(otherFiles.map(({ path }) => path))
  const noteOutcomes = await mapWithConcurrency({
    items: moveResult.updated_notes.filter((path) => !operationPaths.has(path)),
    concurrency: FILE_CONCURRENCY,
    mapper: async (path): Promise<FileOutcome[]> => {
      // A note the undone operation left as it was, and nobody has written since, was
      // right as it stood, so what the move back did to it is taken back. An example is
      // a link `[[Plan]]` from when no note had that name: after the undone move of
      // `Draft.md` to `Plan.md`, the move back turns it into `[[Draft]]`.
      const moveBackChange = moveBackChanges.get(path)

      // No text is kept of a Canvas over 5 MiB, so its links stay updated
      if (!untouchedPaths.has(path) || !moveBackChange?.earlierText) {
        return [describeUpdatedLinks(path)]
      }
      const { isBack } = await tryToPutExactTextBack({ path, file: moveBackChange })
      return isBack ? [] : [describeUpdatedLinks(path)]
    },
  })

  const movedOutcome = {
    ...describeMovedBack(movedFile, movedText.isBack),
    prunedFolderCount: moveResult.pruned_empty_folders,
    advisories: moveResult.advisories ?? [],
  }
  return [movedOutcome, ...linkingOutcomes, ...noteOutcomes.flat()]
}

export const moveUndoer = { locateMovedFile, previewMoveUndo, undoMove }
