/** What other folders read of version history: the operations it lists, who makes
 *  the changes it records, and the size limit of a file that has versions. */

import { MAX_CLIENT_TEXT_BYTES } from "../../client-text-limit.js"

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

/** The largest file, other than a note, that has versions. */
export const MAX_VERSIONED_FILE_BYTES = MAX_CLIENT_TEXT_BYTES

/** MAX_VERSIONED_FILE_BYTES as the messages and tool texts give it. */
export const MAX_VERSIONED_FILE_MIB = MAX_VERSIONED_FILE_BYTES / (1024 * 1024)
