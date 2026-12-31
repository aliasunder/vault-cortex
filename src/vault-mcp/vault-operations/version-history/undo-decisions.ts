/** Decides what an undo does to one file, from the file as it is now. Nothing here
 *  changes the vault, so a preview and the undo itself share every decision. */

import type { Logger } from "../../../logger.js"
import { listNewNames, readVisibleStoredPath } from "../stored-path.js"
import { resolveStoredPath } from "../vault-filesystem.js"
import type { FileState } from "./file-state.js"
import { contentFingerprint, readFileState } from "./file-state.js"
import type { NetChange, UnmovedFile } from "./net-changes.js"
import type { VersionHistory } from "./version-history.js"

/** What an undo can do to a file. The server's owner can switch each one off, as
 *  they can the tool that does the same. */
export type UndoStep = "write" | "delete" | "move"

export type DecisionContext = Readonly<{
  versionHistory: VersionHistory
  vaultPath: string
  isStepAllowed: (params: { step: UndoStep; path: string }) => boolean
}>

export type UndoDecision =
  /** The file is as it was before the operation. */
  | Readonly<{ kind: "unchanged" }>
  | Readonly<{ kind: "write text"; text: Buffer }>
  | Readonly<{ kind: "create again"; text: Buffer }>
  | Readonly<{ kind: "delete" }>
  /** Somebody gave the file another text since the operation. */
  | Readonly<{ kind: "changed since" }>
  | Readonly<{ kind: "step not allowed"; step: UndoStep }>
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
 *  path. A link that leads nowhere is a file of another kind. */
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
  const state = await readFileState(fullPath)

  // No recorded change has this fingerprint, so such a link never counts as what the
  // operation left
  if (state.kind === "absent") return { kind: "other", mode: 0, fingerprint: "broken link" }
  return state
}

export const isAsOperationLeftIt = (
  state: FileState,
  { resultFingerprint }: NetChange,
): boolean => {
  return state.kind !== "absent" && state.fingerprint === resultFingerprint
}

/** Says where a file is that is no longer at `path`, from the path at which the
 *  recorded changes leave it (findPathNow). */
export const describeWhereItWent = (params: { path: string; pathNow: string | null }): string => {
  const { path, pathNow } = params

  if (pathNow === null) return "it was deleted since"
  if (pathNow === path) return "it is no longer at this path"
  return `it is at "${pathNow}" now`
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

type FileToDecide = Readonly<{ file: UnmovedFile; state: FileState; context: DecisionContext }>

const NO_EARLIER_VERSION: UndoDecision = {
  kind: "left alone",
  reason: "no earlier version of it is kept",
}

const decideCreatedFile = (
  { file, state, context }: FileToDecide,
  logger: Logger,
): UndoDecision => {
  const { versionHistory, isStepAllowed } = context
  const { path, lastChangeId } = file

  if (state.kind === "absent") {
    const pathNow = versionHistory.findPathNow({ path, afterChangeId: lastChangeId }, logger)
    const isAtAnotherPath = pathNow !== null && pathNow !== path

    if (!isAtAnotherPath) return { kind: "unchanged" }
    return { kind: "left alone", reason: describeWhereItWent({ path, pathNow }) }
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

  if (!text) return NO_EARLIER_VERSION
  if (state.kind === "absent") {
    const pathNow = versionHistory.findPathNow({ path, afterChangeId: lastChangeId }, logger)
    return { kind: "left alone", reason: describeWhereItWent({ path, pathNow }) }
  }
  if (hasText(state, text)) return { kind: "unchanged" }

  // Every undo can be undone, so content that no version would hold stays. The
  // operation can have left it, such as an upload of other bytes over a text file.
  if (state.kind === "other") {
    return {
      kind: "left alone",
      reason: "no version of what is there now would be kept, so it is not replaced",
    }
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

  if (!text) return NO_EARLIER_VERSION
  if (hasText(state, text)) return { kind: "unchanged" }
  if (state.kind !== "absent") {
    return { kind: "left alone", reason: "another file is at this path now" }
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
