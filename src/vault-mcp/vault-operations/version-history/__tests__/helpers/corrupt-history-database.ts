import { readFileSync, statSync, truncateSync, writeFileSync } from "node:fs"
import Database from "better-sqlite3"

const PAGE_BYTES = 4096

/** Moves everything from the write-ahead log into the database file, so the next
 *  statement of an open connection reads the file. */
const emptyWriteAheadLog = (dbPath: string): void => {
  const db = new Database(dbPath)
  db.pragma("wal_checkpoint(TRUNCATE)")
  db.close()
}

/** Overwrites an open database, from the first page on or from a later one. */
export const corruptHistoryDatabase = (dbPath: string, firstDamagedPage = 1): void => {
  emptyWriteAheadLog(dbPath)
  const intactBytes = readFileSync(dbPath).subarray(0, (firstDamagedPage - 1) * PAGE_BYTES)
  writeFileSync(dbPath, Buffer.concat([intactBytes, Buffer.alloc(PAGE_BYTES * 16, 0x5a)]))
}

/** Cuts an open database to a share of its size, as a copy that stopped halfway
 *  does. */
export const truncateHistoryDatabase = (dbPath: string, keptShare: number): void => {
  emptyWriteAheadLog(dbPath)
  truncateSync(dbPath, Math.floor(statSync(dbPath).size * keptShare))
}
