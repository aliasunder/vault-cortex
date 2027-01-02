/** What other folders need of version history: the VersionHistory they are handed,
 *  the operations and file versions it lists, and the size limit of a file that has
 *  versions. */

import type { Logger } from "../../../../logger.js"
import { MAX_CLIENT_TEXT_BYTES } from "../../client-text-limit.js"
import type { ChangeRecorder } from "./change-recorder-contract.js"

/** Who and what changed the vault. */
export type Operation = Readonly<{
  operationId: string
  /** Epoch milliseconds. */
  startedAt: number
  tool: string
  /** The member who approved the app's sign-in; null for MCP_AUTH_TOKEN. */
  member: string | null
  /** What the app calls itself. Nothing checks it. */
  app: string | null
}>

/** An operation in the list of the vault's newest ones. */
export type OperationSummary = Operation &
  Readonly<{
    /** The path the operation left each file at, or a deleted file's old path, in
     *  the order it changed them. With `notesOnly`, only notes are named. */
    changedPaths: readonly string[]
  }>

/** Who makes the changes a recorder records. */
export type OperationSource = Readonly<{
  tool: string
  /** The member who approved the app's sign-in; undefined for MCP_AUTH_TOKEN. */
  member: string | undefined
  /** What the app calls itself. */
  app: string | undefined
}>

/** What an operation did to one file. */
export type FileChange =
  | Readonly<{ changeKind: "created" | "edited" | "deleted"; path: string }>
  | Readonly<{ changeKind: "moved"; path: string; newPath: string }>

/** One entry of a file's history, which the tools call a version: the operation,
 *  what it did to the file, and the text the file had before.
 *  - A path and an operation ID name one.
 *  - `path` is the one from before the operation, or a created file's own path. */
export type FileVersion = FileChange &
  Readonly<{
    operation: Operation
    /** Null when no earlier text is stored: the operation created the file, or the
     *  file is an image, a PDF, another file that is no text, or too large. */
    earlierText: Readonly<{ textId: number; byteLength: number }> | null
    /** The file's permission bits before the operation. */
    modeBefore: number | null
  }>

export type VersionHistory = {
  /** A recorder for one tool call.
   *  - The changes it records form one operation, with one exception. When
   *    somebody saves another text at a file's old path while a move runs, the
   *    move's last step deletes that text, and the delete gets an operation of
   *    its own.
   *  - The operation is stored with its first change, so a call that changes
   *    nothing leaves none. */
  startRecorder: (source: OperationSource) => ChangeRecorder
  /** The history of a vault-relative path, newest first: the changes made at the
   *  path, and for a file that was moved there, its changes from before. An
   *  operation has one entry at most. */
  listFileVersions: (path: string, logger: Logger) => FileVersion[]
  /** What one operation did to each file, in the order it was done. */
  listOperationFiles: (
    params: { operationId: string; notesOnly: boolean },
    logger: Logger,
  ) => FileVersion[]
  /** The newest operations in the vault, and how many there are in all. */
  listRecentOperations: (
    params: { limit: number; notesOnly: boolean },
    logger: Logger,
  ) => Readonly<{ operations: OperationSummary[]; total: number }>
  readEarlierText: (textId: number, logger: Logger) => Buffer
  /** True when nobody has changed the file at a path in Obsidian or elsewhere
   *  since the server's newest recorded change. Its fingerprint is then one of:
   *  - the one that change left;
   *  - the one from before a change that was recorded and never applied. */
  isUnchangedSinceLastRecord: (
    params: { path: string; fingerprint: string },
    logger: Logger,
  ) => boolean
  /** Removes expired operations now and once a day. */
  startRetentionSchedule: (logger: Logger) => void
}

/** The largest file, other than a note, that has versions. */
export const MAX_VERSIONED_FILE_BYTES = MAX_CLIENT_TEXT_BYTES

/** MAX_VERSIONED_FILE_BYTES as the messages and tool texts give it. */
export const MAX_VERSIONED_FILE_MIB = MAX_VERSIONED_FILE_BYTES / (1024 * 1024)
