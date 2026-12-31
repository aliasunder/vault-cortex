/** What the undo of each file came to, as an undo and its preview report it. */

import { isErrnoException } from "../../../utils/is-errno-exception.js"
import { EarlierTextNotKeptError } from "./change-recorder.js"
import { ANOTHER_FILE_IS_THERE, describeStepNotAllowed } from "./undo-decisions.js"
import type { UndoDecision } from "./undo-decisions.js"

export type UndoneFile = Readonly<{
  path: string
  /** `links_updated` is for a file that did not get an earlier text back, but whose
   *  links to a moved file were updated. */
  action: "text_restored" | "created_again" | "deleted" | "moved_back" | "links_updated"
  /** Where a moved file is now. */
  pathNow?: string
  /** Set for a moved file whose content is not known to be the earlier one: somebody
   *  changed it since, or its links are spelled differently now. */
  isAsBefore?: false
}>

export type NotUndoneFile = Readonly<{ path: string; reason: string }>

export type FileOutcome =
  | Readonly<{
      kind: "undone"
      file: UndoneFile
      prunedFolderCount?: number
      advisories?: string[]
    }>
  | Readonly<{
      kind: "not undone"
      file: NotUndoneFile
      /** Set when the file is no longer at its path. */
      isGone?: true
    }>
  /** The file was already as it was before the operation. */
  | Readonly<{ kind: "unchanged" }>

export const describeDecision = (decision: UndoDecision, path: string): FileOutcome => {
  switch (decision.kind) {
    case "unchanged":
      return { kind: "unchanged" }
    case "write text":
      return { kind: "undone", file: { path, action: "text_restored" } }
    case "create again":
      return { kind: "undone", file: { path, action: "created_again" } }
    case "delete":
      return { kind: "undone", file: { path, action: "deleted" } }
    case "changed since":
      return { kind: "not undone", file: { path, reason: "it was changed since" } }
    case "step not allowed":
      return { kind: "not undone", file: { path, reason: describeStepNotAllowed(decision.step) } }
    case "no earlier version":
      return {
        kind: "not undone",
        file: { path, reason: "no earlier version of it is kept" },
      }
    case "gone":
      return { kind: "not undone", file: { path, reason: decision.reason }, isGone: true }
    case "left alone":
      return { kind: "not undone", file: { path, reason: decision.reason } }
  }
}

/** Why a file could not be put back. The server's own errors say what is wrong. A
 *  Node error's text can hold the server's paths, so only its code is given. */
export const describeFailure = (error: unknown): string => {
  // Checked first, because this error carries an error code too
  if (error instanceof EarlierTextNotKeptError) return error.message
  // Another program has made the file since the undo looked at its path
  if (isErrnoException(error, "EEXIST")) return ANOTHER_FILE_IS_THERE
  if (isErrnoException(error)) return `it could not be changed (${error.code})`
  return error instanceof Error ? error.message : "it could not be changed"
}
