/** The sentence a client gets after a raw filesystem or index error, so the
 *  message carries its own remedy and no tool description has to explain
 *  the code. Tool handlers and prompt fallbacks both call this, so it sits at
 *  `mcp-core/` root like tool-availability.ts. */

import { isErrnoException } from "../../utils/is-errno-exception.js"
import { PathTooLongError } from "../../utils/assert-path-within-max-length.js"
import { IndexIntegrityError } from "../search/search-helpers.js"

const INDEX_REMEDY =
  "The server's search index could not be read; the call was not at fault. Retry once; if it fails again, tell the server's owner."

const CHANGED_DURING_CALL_REMEDY = "The file or folder changed while the call ran; retry."

const PATH_TOO_LONG_REMEDY =
  "The path is too long for the filesystem, so nothing can exist at it; check the path, or shorten it for a new file."

// A Node system error names its syscall and the path it failed on. A coded
// error without a syscall (an ERR_* TypeError on the arguments) gets no remedy
type SystemError = NodeJS.ErrnoException & { syscall: string }

const isSystemError = (error: NodeJS.ErrnoException): error is SystemError => {
  return typeof error.syscall === "string"
}

const describeSystemErrorRemedy = (error: SystemError): string => {
  switch (error.code) {
    case "ENAMETOOLONG":
      return PATH_TOO_LONG_REMEDY
    case "ENOTDIR":
    case "EEXIST": {
      if (error.syscall === "mkdir") {
        return "A folder in the path is an existing file; choose a path whose folders are folders."
      }
      // Listings absorb a folder that is gone or is now a file (utils/fs.ts). A
      // raw scandir failure comes from stored-path.ts reading one folder's
      // names, and means that folder changed during the call.
      if (error.syscall === "scandir") {
        return "The folder changed while it was being listed; retry."
      }
      // Any other ENOTDIR or EEXIST means a folder in the path changed between
      // two steps of the call:
      // - reads treat ENOTDIR as no file (utils/fs.ts);
      // - the operation that runs an exclusive create catches its EEXIST: a
      //   move's or a new file's save of its destination, and the trash move
      //   in renameToFreeTrashName.
      return CHANGED_DURING_CALL_REMEDY
    }
    case "EACCES":
    case "EPERM":
      return "Ask the vault's owner to fix the file's or folder's permissions."
    case "EROFS":
      return "The disk is read-only; ask the vault's owner."
    case "ENOSPC":
    case "EDQUOT":
      return "The disk is full; ask the vault's owner to free space."
    case "ELOOP":
      return "The path goes through a symbolic-link loop; ask the vault's owner to fix the link."
    case "EIO":
      return "The disk failed to read or write; ask the vault's owner."
    case "EMFILE":
    case "ENFILE":
    case "EAGAIN":
    case "EBUSY":
      return "The server is busy; retry."
    // Reads absorb the ordinary cases of these (utils/fs.ts), and each write
    // creates its folder and checks or reads its target first, so a raw one
    // means the file changed between two steps of the call
    case "ENOENT":
    case "EISDIR":
      return CHANGED_DURING_CALL_REMEDY
    // A code no case above names (EXDEV, ESTALE) comes from the host's disks
    // or mounts, which only the owner can change
    default:
      return "Report the error to the vault's owner."
  }
}

/** The remedy sentence for a raw filesystem error (a Node error with a
 *  syscall), the server's own refusal of a path no filesystem accepts, or a
 *  search-index failure (a SqliteError or an IndexIntegrityError); undefined
 *  for any other error, whose own text stands. */
export const remedyForCodedError = (error: unknown): string | undefined => {
  if (error instanceof IndexIntegrityError) return INDEX_REMEDY
  // The server's own length refusal carries no `code`, so it would fail the
  // coded-error gate below; Node's ENAMETOOLONG gets the same remedy there.
  if (error instanceof PathTooLongError) return PATH_TOO_LONG_REMEDY
  if (!isErrnoException(error)) return undefined
  // isErrnoException admits any Error with a string code, so better-sqlite3's
  // SqliteError (a SQLITE_* code and no syscall) passes it
  if (error.code.startsWith("SQLITE_")) return INDEX_REMEDY
  if (!isSystemError(error)) return undefined
  return describeSystemErrorRemedy(error)
}

/** A message followed by its remedy, or the message alone when there is none.
 *  A message that already ends with a period gets the remedy after a space (a
 *  move abort's properties-block message ends with "Nothing was written.");
 *  Node's messages end with a quoted path, so they get ". ". Tool errors and
 *  prompt fallbacks both join their remedy here, so the two cannot disagree. */
export const appendRemedy = (params: { message: string; remedy: string | undefined }): string => {
  if (!params.remedy) return params.message

  const separator = params.message.endsWith(".") ? " " : ". "
  return `${params.message}${separator}${params.remedy}`
}
