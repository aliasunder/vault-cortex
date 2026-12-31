/** What the undo of each file came to, as an undo and its preview report it. */

import { describeStepNotAllowed } from "./undo-decisions.js"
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
      /** Set when the reason is that the file is not as the operation left it. */
      wasChangedSince?: true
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
      return {
        kind: "not undone",
        file: { path, reason: "it was changed since" },
        wasChangedSince: true,
      }
    case "step not allowed":
      return { kind: "not undone", file: { path, reason: describeStepNotAllowed(decision.step) } }
    case "no earlier version":
      return {
        kind: "not undone",
        file: { path, reason: "no earlier version of it is kept" },
      }
    case "left alone":
      return { kind: "not undone", file: { path, reason: decision.reason } }
  }
}
