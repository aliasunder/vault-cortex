/** Reads the list of vault files that the `:remote` image's Sync client
 *  (obsidian-headless) keeps in its own SQLite file, so a letter-case rename can
 *  tell when the client has noticed a name leave.
 *  - The client removes a file's row in the same step as its own in-memory entry
 *    for the file, and it syncs from those entries. Each sync pass uploads
 *    deletions before new files, so a name created after that row is gone always
 *    follows the deletion.
 *  - CONTRIBUTING.md, "Upgrading obsidian-headless", lists what this module
 *    relies on. */
import Database from "better-sqlite3"
import { toPlainSpaces } from "../obsidian-markdown/vault-paths.js"
import { isErrnoException } from "../../utils/is-errno-exception.js"

/** How long a read waits for the client's write to finish. The caller reads
 *  again every few dozen milliseconds, so a long wait would only block the
 *  server. */
const BUSY_TIMEOUT_MS = 100

export type SyncClientRecord = {
  /** True while the client lists the vault-relative path as a file it holds, or
   *  is too busy writing its list to say. */
  listsPath: (path: string) => boolean
  close: () => void
}

/** The form the client stores a path in: plain spaces, composed accents. */
const toRecordKey = (path: string): string => toPlainSpaces(path).normalize("NFC")

/** Opens the record read-only. Throws when the file is missing or holds no list
 *  in the layout this module knows, so a caller can refuse before it changes
 *  anything. */
export const openSyncClientRecord = (stateDbPath: string): SyncClientRecord => {
  const db = new Database(stateDbPath, {
    readonly: true,
    fileMustExist: true,
    timeout: BUSY_TIMEOUT_MS,
  })
  const prepareListedFileQuery = (): Database.Statement => {
    try {
      return db.prepare("SELECT 1 FROM local_files WHERE path = ?")
    } catch (error) {
      db.close()
      throw error
    }
  }
  const selectListedFile = prepareListedFileQuery()

  const listsPath = (path: string): boolean => {
    try {
      return Boolean(selectListedFile.get(toRecordKey(path)))
    } catch (error) {
      // The client is mid-write, so nothing shows yet that the file has left
      if (isErrnoException(error, "SQLITE_BUSY")) return true
      throw error
    }
  }

  const close = (): void => {
    db.close()
  }

  return { listsPath, close }
}
