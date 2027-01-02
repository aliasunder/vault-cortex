/** Holds a usable history.db open.
 *  - A file that can no longer be read is set aside, and a new one started.
 *  - Otherwise one damaged file would refuse every write to the vault until
 *    somebody with access to the disk removed it. */

import { existsSync, renameSync, rmSync, statSync } from "node:fs"
import { join, parse } from "node:path"
import { describeError } from "../../../../utils/describe-error.js"
import { isErrnoException } from "../../../../utils/is-errno-exception.js"
import type { Logger } from "../../../../logger.js"
import { UnknownHistoryLayoutError } from "./history-schema.js"
import { createVersionsStore } from "./versions-store.js"
import type { VersionsStore } from "./versions-store.js"

/** The database and the two files beside it where SQLite keeps recent writes.
 *  - The database itself comes last, because a later run looks only for it.
 *  - A deletion that fails on a side file is then tried again. */
const DATABASE_FILE_SUFFIXES = ["-wal", "-shm", ""] as const

export type HistoryDatabase = {
  /** Runs `work` on the open database. When the file turns out to be damaged,
   *  `work` runs a second time, on a new one, so it must be safe to repeat. */
  runOnStore: <T>(work: (store: VersionsStore) => T, logger: Logger) => T
  /** Removes the copy of a damaged file that was last written before a time in
   *  epoch milliseconds, because every text in it is then older than that. */
  removeDamagedCopyWrittenBefore: (writtenBefore: number) => void
  /** Also deletes a damaged copy, if there is one. */
  closeAndDeleteFiles: () => void
}

const listDatabaseFilePaths = (dbPath: string): string[] => {
  return DATABASE_FILE_SUFFIXES.map((suffix) => `${dbPath}${suffix}`)
}

/** `/data/history.db` → `/data/history.damaged.db` */
const getDamagedCopyPath = (dbPath: string): string => {
  const { dir, name, ext } = parse(dbPath)
  return join(dir, `${name}.damaged${ext}`)
}

/** True while the data folder holds a history or a damaged copy of one. */
export const hasHistoryDatabaseFiles = (dbPath: string): boolean => {
  return existsSync(dbPath) || existsSync(getDamagedCopyPath(dbPath))
}

const deleteFiles = (paths: readonly string[]): void => {
  for (const path of paths) rmSync(path, { force: true })
}

/** True for the errors after which a new file has to be started:
 *  - SQLite cannot read the file as a database;
 *  - the file ends too early;
 *  - another version of the server wrote it with a layout of its own.
 *
 *  A full disk or a missing permission is none of these. */
export const isUnusableHistoryDatabaseError = (error: unknown): boolean => {
  if (error instanceof UnknownHistoryLayoutError) return true
  if (!isErrnoException(error)) return false
  if (error.code === "SQLITE_NOTADB" || error.code === "SQLITE_IOERR_SHORT_READ") return true
  return error.code.startsWith("SQLITE_CORRUPT")
}

/** Moves a file the server cannot use, damaged or of another layout, and its two
 *  companions out of the way, in place of an earlier such copy, so at most one is
 *  ever kept. */
const setAsideUnusableDatabase = (
  params: { dbPath: string; error: unknown },
  logger: Logger,
): void => {
  const { dbPath, error } = params
  const copyPath = getDamagedCopyPath(dbPath)
  deleteFiles(listDatabaseFilePaths(copyPath))

  // The database first, because a later run finds the copy only by it. A stop in
  // between then never leaves a side file of the copy alone. A side file left at
  // the old name does no harm, because SQLite does not apply a write-ahead log it
  // finds beside a new database.
  for (const suffix of DATABASE_FILE_SUFFIXES.toReversed()) {
    const filePath = `${dbPath}${suffix}`

    if (existsSync(filePath)) renameSync(filePath, `${copyPath}${suffix}`)
  }
  logger.error("version history could not be read, so it was set aside and a new one started", {
    copyPath,
    error: describeError(error),
  })
}

/** Opens history.db, creating it when it is missing. An error that leaves the file
 *  usable, such as a missing permission, is thrown. */
export const createHistoryDatabase = (dbPath: string, logger: Logger): HistoryDatabase => {
  const openStore = (): VersionsStore => {
    try {
      return createVersionsStore(dbPath)
    } catch (error) {
      if (!isUnusableHistoryDatabaseError(error)) throw error
      setAsideUnusableDatabase({ dbPath, error }, logger)
      return createVersionsStore(dbPath)
    }
  }

  // Replaced when the file is set aside while the server runs. Null when that
  // failed, such as on a full disk, so the next call opens the file again.
  let store: VersionsStore | null = openStore()

  return {
    runOnStore: (work, workLogger) => {
      store ??= openStore()
      try {
        return work(store)
      } catch (error) {
        if (!isUnusableHistoryDatabaseError(error)) throw error
        store.close()
        store = null
        setAsideUnusableDatabase({ dbPath, error }, workLogger)
        store = openStore()
        return work(store)
      }
    },
    removeDamagedCopyWrittenBefore: (writtenBefore) => {
      const copyPath = getDamagedCopyPath(dbPath)
      const copyStats = statSync(copyPath, { throwIfNoEntry: false })

      if (copyStats && copyStats.mtimeMs < writtenBefore) {
        deleteFiles(listDatabaseFilePaths(copyPath))
      }
    },
    closeAndDeleteFiles: () => {
      store?.close()
      store = null
      deleteFiles([
        ...listDatabaseFilePaths(dbPath),
        ...listDatabaseFilePaths(getDamagedCopyPath(dbPath)),
      ])
    },
  }
}
