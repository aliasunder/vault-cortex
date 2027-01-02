/** Sets up history.db: its settings, its tables and its layout version.
 *  versions-store.ts reads and writes the tables, and history-database.ts holds the
 *  file open and sets a damaged one aside. */

import Database from "better-sqlite3"

/** Counts the layouts of history.db. A change to a table or a stored form raises
 *  it, and a file with another number is then set aside (history-database.ts). */
const LAYOUT_VERSION = 1

/** Thrown for a file that is a database with a layout this version cannot
 *  read. */
export class UnknownHistoryLayoutError extends Error {}

/** Creates the tables in an empty file. Throws for a file with another layout. */
const prepareTables = (db: Database.Database): void => {
  const layoutVersion = db.pragma("user_version", { simple: true })

  if (layoutVersion === LAYOUT_VERSION) return

  const tableCount = db.prepare("SELECT COUNT(*) FROM sqlite_schema").pluck().get()
  const isEmptyFile = layoutVersion === 0 && tableCount === 0

  if (!isEmptyFile) {
    throw new UnknownHistoryLayoutError(
      `the version history has layout ${String(layoutVersion)}, and this version reads layout ${LAYOUT_VERSION}`,
    )
  }

  // One transaction, so a stop halfway leaves an empty file and not a part of
  // the tables. The blob is the last column of `texts`, so a query that needs
  // only the other columns does not read through it.
  const createTables = db.transaction((): void => {
    db.exec(`
      CREATE TABLE operations (
        operation_id TEXT PRIMARY KEY,
        started_at INTEGER NOT NULL,
        tool TEXT NOT NULL,
        member TEXT,
        app TEXT
      );
      CREATE INDEX operations_by_start ON operations (started_at);

      CREATE TABLE texts (
        text_id INTEGER PRIMARY KEY,
        base_id INTEGER,
        kept_at INTEGER NOT NULL,
        byte_length INTEGER NOT NULL,
        data BLOB NOT NULL
      );
      CREATE INDEX texts_by_base ON texts (base_id) WHERE base_id IS NOT NULL;

      CREATE TABLE changes (
        change_id INTEGER PRIMARY KEY,
        operation_id TEXT NOT NULL,
        path_before TEXT,
        path_after TEXT,
        text_id INTEGER,
        mode_before INTEGER,
        result_fingerprint TEXT
      );
      CREATE INDEX changes_by_operation ON changes (operation_id);
      CREATE INDEX changes_by_path_before ON changes (path_before) WHERE path_before IS NOT NULL;
      CREATE INDEX changes_by_path_after ON changes (path_after) WHERE path_after IS NOT NULL;
      CREATE INDEX changes_by_text ON changes (text_id) WHERE text_id IS NOT NULL;
    `)
    db.pragma(`user_version = ${LAYOUT_VERSION}`)
  })
  createTables()
}

/** Opens the file with its settings and tables. A file that cannot be used is
 *  closed again before the error leaves. */
export const createHistoryDatabaseConnection = (dbPath: string): Database.Database => {
  const db = new Database(dbPath)
  try {
    // auto_vacuum has to come first: SQLite ignores it once the file has a page,
    // and switching to write-ahead logging writes one.
    db.pragma("auto_vacuum = INCREMENTAL")
    db.pragma("journal_mode = WAL")

    // Overwrites removed rows with zeros, because they can hold text that
    // somebody removed from a note on purpose.
    db.pragma("secure_delete = ON")
    prepareTables(db)
    return db
  } catch (error) {
    db.close()
    throw error
  }
}
