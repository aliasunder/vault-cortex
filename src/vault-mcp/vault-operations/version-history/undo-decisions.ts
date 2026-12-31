/** Decides what an undo does to one file, from the file as it is now. Nothing here
 *  changes the vault, so a preview and the undo itself share every decision. */

import type { Logger } from "../../../logger.js"
import { listNewNames, readVisibleStoredPath } from "../stored-path.js"
import { resolveStoredPath } from "../vault-filesystem.js"
import type { FileState } from "./file-state.js"
import { contentFingerprint, readFileState } from "./file-state.js"
import type { NetChange, UnmovedFile } from "./net-changes.js"
import type { PlaceNow, VersionHistory } from "./version-history.js"

/** What an undo can do to a file. The server's owner can switch each one off, as
 *  they can the tool that does the same. */
export type UndoStep = "write" | "delete" | "move"

export type DecisionContext = Readonly<{
  versionHistory: VersionHistory
  vaultPath: string
  isStepAllowed: (params: { step: UndoStep; path: string }) => boolean
}>

export type UndoDecision =
  /** The file is as it was before the operation, or the operation left it as it was. */
  | Readonly<{ kind: "unchanged" }>
  | Readonly<{ kind: "write text"; text: Buffer }>
  | Readonly<{ kind: "create again"; text: Buffer }>
  | Readonly<{ kind: "delete" }>
  /** The file is not as the operation left it. */
  | Readonly<{ kind: "changed since" }>
  | Readonly<{ kind: "step not allowed"; step: UndoStep }>
  | Readonly<{ kind: "no earlier version" }>
  /** The file is no longer at its path. */
  | Readonly<{ kind: "gone"; reason: string }>
  /** Any other reason to leave the file alone. */
  | Readonly<{ kind: "left alone"; reason: string }>

const NOT_ALLOWED_REASONS: Readonly<Record<UndoStep, string>> = {
  write: "this server does not let a client write it",
  delete: "this server does not let a client delete it",
  move: "this server does not let a client move it",
}

export const describeStepNotAllowed = (step: UndoStep): string => NOT_ALLOWED_REASONS[step]

/** Reads the file the vault stores under exactly this name. On a disk that ignores
 *  letter case, a second spelling opens a file too, and that one is not at this
 *  path. */
export const readFileAt = async (params: {
  vaultPath: string
  path: string
}): Promise<FileState> => {
  const { vaultPath, path } = params
  const fullPath = resolveStoredPath(vaultPath, path)
  const storedPath = await readVisibleStoredPath({ vaultPath, fullPath })
  const existsOnDisk = listNewNames(storedPath).length === 0
  const hasThisName = storedPath.names.join("/") === path

  if (!existsOnDisk || !hasThisName) return { kind: "absent" }
  return readFileState(fullPath)
}

export const isAsOperationLeftIt = (
  state: FileState,
  { resultFingerprint }: NetChange,
): boolean => {
  return state.kind !== "absent" && state.fingerprint === resultFingerprint
}

/** Says where a file is that is no longer at `path`. */
export const describeWhereItWent = ({
  path,
  placeNow,
}: {
  path: string
  placeNow: PlaceNow
}): string => {
  if (placeNow.kind === "deleted") return "it was deleted since"
  if (placeNow.kind === "unknown" || placeNow.path === path) return "it is no longer at this path"
  return `it is at "${placeNow.path}" now`
}

/** Reads the text a file had before the operation; null when none is kept. */
export const readEarlierTextOrNull = (
  { versionHistory, file }: { versionHistory: VersionHistory; file: NetChange },
  logger: Logger,
): Buffer | null => {
  return file.earlierText && versionHistory.readText(file.earlierText, logger)
}

export const hasText = (state: FileState, text: Buffer): boolean => {
  return state.kind !== "absent" && state.fingerprint === contentFingerprint(text)
}

export const ANOTHER_FILE_IS_THERE = "another file is at this path now"

type FileToDecide = Readonly<{ file: UnmovedFile; state: FileState; context: DecisionContext }>

const decideCreatedFile = (
  { file, state, context }: FileToDecide,
  logger: Logger,
): UndoDecision => {
  const { versionHistory, isStepAllowed } = context
  const { path, lastChangeId } = file

  if (state.kind === "absent") {
    const placeNow = versionHistory.findPlaceNow({ path, afterChangeId: lastChangeId }, logger)
    const isAtAnotherPath = placeNow.kind === "at a path" && placeNow.path !== path

    if (!isAtAnotherPath) return { kind: "unchanged" }
    return { kind: "gone", reason: describeWhereItWent({ path, placeNow }) }
  }

  // Every undo can be undone, so a file whose content no version holds stays
  if (state.kind === "other") {
    return { kind: "left alone", reason: "no version of it would be kept, so it is not deleted" }
  }
  if (!isAsOperationLeftIt(state, file)) return { kind: "changed since" }
  if (!isStepAllowed({ step: "delete", path })) return { kind: "step not allowed", step: "delete" }
  return { kind: "delete" }
}

const decideEditedFile = ({ file, state, context }: FileToDecide, logger: Logger): UndoDecision => {
  const { versionHistory, isStepAllowed } = context
  const { path, lastChangeId } = file
  const text = readEarlierTextOrNull({ versionHistory, file }, logger)

  // The undo of a move can update a link and then put the exact text back. Such a
  // file has nothing to undo, whatever somebody did to it since.
  const isLeftAsItWas = text && contentFingerprint(text) === file.resultFingerprint

  if (isLeftAsItWas) return { kind: "unchanged" }

  if (state.kind === "absent") {
    const placeNow = versionHistory.findPlaceNow({ path, afterChangeId: lastChangeId }, logger)
    const whereItWent = describeWhereItWent({ path, placeNow })
    const reason = text ? whereItWent : `${whereItWent}, and no earlier version of it is kept`
    return { kind: "gone", reason }
  }
  if (!text) return { kind: "no earlier version" }
  if (hasText(state, text)) return { kind: "unchanged" }

  // Every undo can be undone here too. A move's longer link can have made the file
  // too large, or a folder has its name now.
  if (state.kind === "other") {
    const reason = "no version of what is there now would be kept, so it is not changed"
    return { kind: "left alone", reason }
  }

  if (!isAsOperationLeftIt(state, file)) return { kind: "changed since" }
  if (!isStepAllowed({ step: "write", path })) return { kind: "step not allowed", step: "write" }
  return { kind: "write text", text }
}

const decideDeletedFile = (
  { file, state, context }: FileToDecide,
  logger: Logger,
): UndoDecision => {
  const { versionHistory, isStepAllowed } = context
  const text = readEarlierTextOrNull({ versionHistory, file }, logger)

  if (!text) return { kind: "no earlier version" }
  if (hasText(state, text)) return { kind: "unchanged" }
  if (state.kind !== "absent") {
    return { kind: "left alone", reason: ANOTHER_FILE_IS_THERE }
  }
  if (!isStepAllowed({ step: "write", path: file.path })) {
    return { kind: "step not allowed", step: "write" }
  }
  return { kind: "create again", text }
}

/** Decides for one file. A moved file has two paths to look at, which
 *  move-undoer.ts does. */
export const decideFileUndo = async (
  { file, context }: { file: UnmovedFile; context: DecisionContext },
  logger: Logger,
): Promise<UndoDecision> => {
  const state = await readFileAt({ vaultPath: context.vaultPath, path: file.path })
  const fileToDecide = { file, state, context }

  switch (file.change) {
    case "created":
      return decideCreatedFile(fileToDecide, logger)
    case "edited":
      return decideEditedFile(fileToDecide, logger)
    case "deleted":
      return decideDeletedFile(fileToDecide, logger)
  }
}
