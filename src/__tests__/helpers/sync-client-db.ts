import Database from "better-sqlite3"
import { mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { onTestFinished } from "vitest"

export type SyncClientDb = {
  /** The temp folder that holds the database; removed when the test ends. */
  folder: string
  stateDbPath: string
  clientDb: Database.Database
  addPath: (path: string) => void
  dropPath: (path: string) => void
}

/** The Sync client's list of the files a device holds (`local_files` in
 *  `state.db`), laid out and journaled as obsidian-headless writes it, and
 *  holding the given paths. The client's connection stays open until the test
 *  ends, as the running client's does. */
export const createSyncClientDb = (listedPaths: readonly string[]): SyncClientDb => {
  const folder = mkdtempSync(join(tmpdir(), "sync-client-"))
  const stateDbPath = join(folder, "state.db")
  const clientDb = new Database(stateDbPath)
  clientDb.pragma("journal_mode = WAL")
  clientDb.exec("CREATE TABLE local_files (path TEXT PRIMARY KEY, data TEXT NOT NULL)")
  const insertListedFile = clientDb.prepare("INSERT INTO local_files (path, data) VALUES (?, '{}')")
  const deleteListedFile = clientDb.prepare("DELETE FROM local_files WHERE path = ?")

  for (const path of listedPaths) insertListedFile.run(path)
  onTestFinished(() => {
    clientDb.close()
    rmSync(folder, { recursive: true, force: true })
  })

  return {
    folder,
    stateDbPath,
    clientDb,
    addPath: (path) => {
      insertListedFile.run(path)
    },
    dropPath: (path) => {
      deleteListedFile.run(path)
    },
  }
}
