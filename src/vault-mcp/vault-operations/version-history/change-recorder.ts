/** What a function that changes the vault needs to know about version history:
 *  the recorder it is handed, and the error a refused change throws. The recorder
 *  that keeps versions is built in version-history.ts. */

import type { Logger } from "../../../logger.js"

/** One change to one file, described before it is made. Paths are absolute. */
export type VaultChange =
  /** The file is created, or its content replaced. */
  | Readonly<{ kind: "saved"; fullPath: string; content: string | Uint8Array }>
  /** The file gets another path. `newContent` is left out when its bytes stay as
   *  they are. */
  | Readonly<{ kind: "moved"; fullPath: string; newFullPath: string; newContent?: string }>
  | Readonly<{ kind: "deleted"; fullPath: string }>

export type ChangeRecorder = Readonly<{
  /** Keeps the file's current text, then runs `applyChange`, which makes the
   *  described change. When the text cannot be kept, it throws with nothing changed:
   *  - the read's own error, when the server has no permission to read a file whose
   *    text may be kept, for a move or a delete too;
   *  - EarlierTextNotKeptError, when the text cannot be stored.
   *
   *  A change that loses no text, such as a new file, is made even when its record
   *  cannot be written. */
  recordChange: <T>(
    params: { change: VaultChange; applyChange: () => Promise<T> },
    logger: Logger,
  ) => Promise<T>
}>

/** The recorder a function that changes the vault takes as a required parameter,
 *  so a caller that leaves it out does not compile. */
export type ChangeRecording = Readonly<{ changeRecorder: ChangeRecorder }>

/** Makes each change and records nothing: for VERSION_HISTORY_ENABLED=false, and
 *  for the memory folder's starter files, which no tool call creates. */
export const unrecordedChanges: ChangeRecorder = {
  recordChange: ({ applyChange }) => applyChange(),
}

/** A change was refused because the file's earlier text could not be kept.
 *  - The message starts with an error code, as a Node filesystem error's does, so
 *    the tools' FILESYSTEM_ERROR_ENTRY covers it.
 *  - `code` marks it as the server's failure for PUT /upload (isServerFailure in
 *    upload-routes.ts). It has no `syscall`, so remedyForCodedError adds no
 *    remedy to the one in the message. */
export class EarlierTextNotKeptError extends Error {
  readonly code: "ENOSPC" | "EIO"

  constructor(params: { path: string; isDiskFull: boolean; cause: unknown }) {
    const code = params.isDiskFull ? "ENOSPC" : "EIO"
    const reason = params.isDiskFull
      ? "the server's data disk is full; ask the server's operator to free space"
      : "the server could not write its version history; ask the server's operator to read the server log"
    super(
      `${code}: "${params.path}" was not changed, because its earlier text could not be kept: ${reason}`,
      { cause: params.cause },
    )
    this.code = code
  }
}
