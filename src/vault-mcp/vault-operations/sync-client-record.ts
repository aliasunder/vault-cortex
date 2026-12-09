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

/** How long a read waits while the database is locked, before it throws. The
 *  client keeps it readable during a write (WAL mode), so only the client's start
 *  or stop locks it, for a moment. The wait blocks the whole server, so it is far
 *  below better-sqlite3's default of 5 seconds. */
const BUSY_TIMEOUT_MS = 100

export type SyncClientRecord = {
  /** True while the client lists the vault-relative path as a file it holds. */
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
  /** Prepares the one query this module runs. Preparing fails when the file
   *  has no `local_files` table, and the file is then closed, so a refused
   *  open leaves no handle behind. */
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
    return Boolean(selectListedFile.get(toRecordKey(path)))
  }

  const close = (): void => {
    db.close()
  }

  return { listsPath, close }
}
