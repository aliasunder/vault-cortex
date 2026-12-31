import { readFileSync, writeFileSync } from "node:fs"
import Database from "better-sqlite3"

const PAGE_BYTES = 4096

/** Overwrites an open database, from the first page on or from a later one. The
 *  second connection empties the write-ahead log first, so the next statement
 *  reads the damaged pages. */
export const damageFile = (dbPath: string, firstDamagedPage = 1): void => {
  const db = new Database(dbPath)
  db.pragma("wal_checkpoint(TRUNCATE)")
  db.close()
  const intactBytes = readFileSync(dbPath).subarray(0, (firstDamagedPage - 1) * PAGE_BYTES)
  writeFileSync(dbPath, Buffer.concat([intactBytes, Buffer.alloc(PAGE_BYTES * 16, 0x5a)]))
}
