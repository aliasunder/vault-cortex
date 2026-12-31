/** The tables of history.db and every statement that reads or writes them.
 *  - `operations` holds one row per tool call that changed the vault.
 *  - `changes` holds one row per file such a call changed, in the order the
 *    changes were made.
 *  - `texts` holds the earlier texts, each compressed whole or as its difference
 *    to a whole one. */

import Database from "better-sqlite3"

/** Counts the layouts of history.db. A change to a table or a stored form raises
 *  it, and a file with another number is then set aside (history-file.ts). */
const LAYOUT_VERSION = 1

/** Thrown for a file that is a database with a layout this version cannot
 *  read. */
export class UnknownHistoryLayoutError extends Error {}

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

/** One file that an operation changed. */
type Change = Readonly<{
  operationId: string
  /** Null when the operation created the file. */
  pathBefore: string | null
  /** Null when the operation deleted the file. */
  pathAfter: string | null
  /** The text the file had before; null when none is kept. */
  textId: number | null
  /** The file's permission bits before the change; null when it did not exist. */
  modeBefore: number | null
  /** What the change left, in fingerprint form (file-state.ts); null when the
   *  file was deleted. */
  resultFingerprint: string | null
}>

/** A change with its operation, and the size of its earlier text. */
export type RecordedChange = Change &
  Operation &
  Readonly<{ changeId: number; earlierBytes: number | null }>

/** A kept text as it is stored: whole, or with the whole text it differs
 *  from. */
type StoredText = Readonly<{ data: Buffer; baseId: number | null; baseData: Buffer | null }>

export type VersionsStore = {
  /** Runs `work` in one transaction, so that all its writes are kept or none. */
  inTransaction: <T>(work: () => T) => T
  /** Does nothing when the operation has a row. */
  addOperation: (operation: Operation) => void
  /** Returns the change's ID, which rises with each change. */
  addChange: (change: Change) => number
  /** Removes a change of an operation, with its text and the operation when
   *  nothing else needs them. Both IDs have to match, because change IDs start
   *  again when a damaged file is replaced. */
  removeChange: (params: { changeId: number; operationId: string }) => void
  addText: (text: {
    baseId: number | null
    keptAt: number
    byteLength: number
    data: Uint8Array
  }) => number
  readText: (textId: number) => StoredText | undefined
  /** Whether an operation's change holds the text. Text IDs start again when a
   *  damaged file is replaced, so an ID read before can name another text now. */
  isTextOfOperation: (params: { textId: number; operationId: string }) => boolean
  /** The newest whole text kept for a path, unless it is older than `keptSince`. */
  findNewestWholeText: (params: {
    path: string
    keptSince: number
  }) => Readonly<{ textId: number; data: Buffer }> | undefined
  /** The newest change recorded at the path itself. */
  findNewestChangeAt: (path: string) => RecordedChange | undefined
  /** Every change at a path, newest first, and for each file that was moved
   *  there, its changes from before the move. */
  listChangesOfPath: (path: string) => RecordedChange[]
  /** The first change of each file an operation changed, in the order they were
   *  made. Two calls change a file twice: a letter-case rename renames the note, then
   *  edits its links at the new name, and the undo of a move updates a file's links,
   *  then puts its exact text back. */
  listFirstChangePerFile: (params: { operationId: string; notesOnly: boolean }) => RecordedChange[]
  /** Every change of an operation, in the order they were made. */
  listChangesOfOperation: (operationId: string) => RecordedChange[]
  /** Whether a change left its file at a path. The path is compared because change IDs
   *  start again when a damaged history.db is replaced, so an ID read before can be
   *  another change's now. */
  hasChangeThatLeftFileAt: (params: { changeId: number; path: string }) => boolean
  /** The next change after a given one that takes the file away from a path: a move
   *  or a delete. */
  findNextDeparture: (params: {
    path: string
    afterChangeId: number
  }) => Readonly<{ changeId: number; pathAfter: string | null }> | undefined
  /** The newest operations first. With `notesOnly`, only those that changed a
   *  note. */
  listOperations: (params: { limit: number; notesOnly: boolean }) => Operation[]
  countOperations: (params: { notesOnly: boolean }) => number
  findOldestOperation: (params: { exceptIds: readonly string[] }) => Operation | undefined
  /** The operation that made the newest change. */
  findNewestChangeOperationId: () => string | undefined
  /** Removes an operation with its changes, and each text that no other text
   *  or change needs any more. */
  removeOperation: (operationId: string) => void
  /** The bytes the database uses, without the pages it has freed. */
  getUsedBytes: () => number
  /** Gives freed pages back to the disk, and empties the write-ahead log, where
   *  a removed text would otherwise stay readable. */
  releaseFreedSpace: () => void
  close: () => void
}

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
const openDatabase = (dbPath: string): Database.Database => {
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

const RECORDED_CHANGE_COLUMNS_SQL = `
  changes.change_id AS changeId,
  changes.path_before AS pathBefore,
  changes.path_after AS pathAfter,
  changes.text_id AS textId,
  changes.mode_before AS modeBefore,
  changes.result_fingerprint AS resultFingerprint,
  texts.byte_length AS earlierBytes,
  operations.operation_id AS operationId,
  operations.started_at AS startedAt,
  operations.tool AS tool,
  operations.member AS member,
  operations.app AS app`

const RECORDED_CHANGE_JOINS_SQL = `
  JOIN operations ON operations.operation_id = changes.operation_id
  LEFT JOIN texts ON texts.text_id = changes.text_id`

/** True for a change to a note, by the path the change starts from. A move never
 *  turns a note into another kind of file. */
const IS_NOTE_CHANGE_SQL = `substr(COALESCE(changes.path_before, changes.path_after), -3) = '.md'`

export const createVersionsStore = (dbPath: string): VersionsStore => {
  const db = openDatabase(dbPath)

  const insertOperationStmt = db.prepare<[Operation]>(`
    INSERT OR IGNORE INTO operations (operation_id, started_at, tool, member, app)
    VALUES (@operationId, @startedAt, @tool, @member, @app)
  `)
  const insertChangeStmt = db.prepare<[Change]>(`
    INSERT INTO changes
      (operation_id, path_before, path_after, text_id, mode_before, result_fingerprint)
    VALUES
      (@operationId, @pathBefore, @pathAfter, @textId, @modeBefore, @resultFingerprint)
  `)
  const insertTextStmt = db.prepare<
    [{ baseId: number | null; keptAt: number; byteLength: number; data: Uint8Array }]
  >(`
    INSERT INTO texts (base_id, kept_at, byte_length, data)
    VALUES (@baseId, @keptAt, @byteLength, @data)
  `)
  const selectTextStmt = db.prepare<[number], StoredText>(`
    SELECT texts.data AS data, texts.base_id AS baseId, base_texts.data AS baseData
    FROM texts
    LEFT JOIN texts AS base_texts ON base_texts.text_id = texts.base_id
    WHERE texts.text_id = ?
  `)
  const selectChangeWithTextStmt = db
    .prepare<[{ textId: number; operationId: string }], number>(
      "SELECT 1 FROM changes WHERE text_id = @textId AND operation_id = @operationId",
    )
    .pluck()
  const selectNewestWholeTextStmt = db.prepare<
    [{ path: string; keptSince: number }],
    { textId: number; data: Buffer }
  >(`
    SELECT texts.text_id AS textId, texts.data AS data
    FROM changes
    JOIN texts ON texts.text_id = changes.text_id
    WHERE changes.path_before = @path AND texts.base_id IS NULL AND texts.kept_at > @keptSince
    ORDER BY changes.change_id DESC
    LIMIT 1
  `)

  const selectChangesAtStmt = db.prepare<
    [{ path: string; fromChangeId: number; beforeChangeId: number }],
    RecordedChange
  >(`
    SELECT ${RECORDED_CHANGE_COLUMNS_SQL}
    FROM changes ${RECORDED_CHANGE_JOINS_SQL}
    WHERE (changes.path_before = @path OR changes.path_after = @path)
      AND changes.change_id >= @fromChangeId AND changes.change_id < @beforeChangeId
    ORDER BY changes.change_id DESC
  `)

  // Changes that left a file at the same path are changes to one file. A deleted
  // file has no such path, so its old one stands for it.
  const selectFirstChangePerFileStmt = db.prepare<
    [{ operationId: string; notesOnly: number }],
    RecordedChange
  >(`
    SELECT ${RECORDED_CHANGE_COLUMNS_SQL}
    FROM changes ${RECORDED_CHANGE_JOINS_SQL}
    WHERE changes.change_id IN (
        SELECT MIN(change_id)
        FROM changes
        WHERE operation_id = @operationId
        GROUP BY COALESCE(path_after, path_before)
      )
      AND (@notesOnly = 0 OR ${IS_NOTE_CHANGE_SQL})
    ORDER BY changes.change_id
  `)
  const selectChangesOfOperationStmt = db.prepare<[string], RecordedChange>(`
    SELECT ${RECORDED_CHANGE_COLUMNS_SQL}
    FROM changes ${RECORDED_CHANGE_JOINS_SQL}
    WHERE changes.operation_id = ?
    ORDER BY changes.change_id
  `)
  const selectChangeThatLeftFileAtStmt = db
    .prepare<[{ changeId: number; path: string }], number>(
      "SELECT 1 FROM changes WHERE change_id = @changeId AND path_after = @path",
    )
    .pluck()
  const selectNextDepartureStmt = db.prepare<
    [{ path: string; afterChangeId: number }],
    { changeId: number; pathAfter: string | null }
  >(`
    SELECT change_id AS changeId, path_after AS pathAfter
    FROM changes
    WHERE path_before = @path AND path_after IS NOT @path AND change_id > @afterChangeId
    ORDER BY change_id
    LIMIT 1
  `)
  const selectOperationsStmt = db.prepare<[{ limit: number; notesOnly: number }], Operation>(`
    SELECT operation_id AS operationId, started_at AS startedAt, tool, member, app
    FROM operations
    WHERE EXISTS (
      SELECT 1
      FROM changes
      WHERE changes.operation_id = operations.operation_id
        AND (@notesOnly = 0 OR ${IS_NOTE_CHANGE_SQL})
    )
    ORDER BY started_at DESC, rowid DESC
    LIMIT @limit
  `)
  const countOperationsStmt = db
    .prepare<[{ notesOnly: number }], number>(
      `
    SELECT COUNT(DISTINCT changes.operation_id)
    FROM changes
    WHERE @notesOnly = 0 OR ${IS_NOTE_CHANGE_SQL}
  `,
    )
    .pluck()
  const selectOldestOperationStmt = db.prepare<[{ exceptIdsJson: string }], Operation>(`
    SELECT operation_id AS operationId, started_at AS startedAt, tool, member, app
    FROM operations
    WHERE operation_id NOT IN (SELECT value FROM json_each(@exceptIdsJson))
    ORDER BY started_at, rowid
    LIMIT 1
  `)
  const selectNewestChangeOperationIdStmt = db
    .prepare<[], string>("SELECT operation_id FROM changes ORDER BY change_id DESC LIMIT 1")
    .pluck()
  const selectChangeTextIdStmt = db.prepare<
    [{ changeId: number; operationId: string }],
    { textId: number | null }
  >(`
    SELECT text_id AS textId FROM changes
    WHERE change_id = @changeId AND operation_id = @operationId
  `)
  const selectTextIdsOfOperationStmt = db
    .prepare<[string], number>(
      "SELECT text_id FROM changes WHERE operation_id = ? AND text_id IS NOT NULL",
    )
    .pluck()
  const selectBaseIdStmt = db
    .prepare<[number], number | null>("SELECT base_id FROM texts WHERE text_id = ?")
    .pluck()
  const deleteChangeStmt = db.prepare<[number]>("DELETE FROM changes WHERE change_id = ?")
  const deleteChangesOfOperationStmt = db.prepare<[string]>(
    "DELETE FROM changes WHERE operation_id = ?",
  )
  const deleteOperationStmt = db.prepare<[string]>("DELETE FROM operations WHERE operation_id = ?")
  const deleteOperationWithoutChangesStmt = db.prepare<[{ operationId: string }]>(`
    DELETE FROM operations
    WHERE operation_id = @operationId
      AND NOT EXISTS (SELECT 1 FROM changes WHERE changes.operation_id = @operationId)
  `)
  const deleteTextIfUnusedStmt = db.prepare<[{ textId: number }]>(`
    DELETE FROM texts
    WHERE text_id = @textId
      AND NOT EXISTS (SELECT 1 FROM changes WHERE changes.text_id = @textId)
      AND NOT EXISTS (SELECT 1 FROM texts AS differences WHERE differences.base_id = @textId)
  `)

  /** Follows a file back through its moves. Each move into a path adds a span: the
   *  path the file came from, up to that move. Each change of a path is read once,
   *  however many moves lead there. Otherwise a note that was moved back and forth
   *  a few thousand times would hold up every request for seconds. */
  const listChangesOfPath = (path: string): RecordedChange[] => {
    const changesById = new Map<number, RecordedChange>()
    // For each path, the change ID up to which its changes have been read
    const readUpTo = new Map<string, number>()
    const spans = [{ path, beforeChangeId: Number.MAX_SAFE_INTEGER }]

    // Also reaches the spans that are added on the way
    for (const span of spans) {
      const fromChangeId = readUpTo.get(span.path) ?? 0

      if (span.beforeChangeId <= fromChangeId) continue
      readUpTo.set(span.path, span.beforeChangeId)

      for (const change of selectChangesAtStmt.all({ ...span, fromChangeId })) {
        const { changeId, pathBefore, pathAfter } = change
        changesById.set(changeId, change)

        const isMoveIntoPath = pathAfter === span.path && pathBefore && pathBefore !== pathAfter

        if (isMoveIntoPath) spans.push({ path: pathBefore, beforeChangeId: changeId })
      }
    }
    return [...changesById.values()].toSorted((a, b) => b.changeId - a.changeId)
  }

  const readSizePragma = (pragma: "page_count" | "freelist_count" | "page_size"): number => {
    return Number(db.pragma(pragma, { simple: true }))
  }

  /** Deletes a text whose change is gone. Its whole text goes with it when this
   *  was the last difference that needed it, because that text's own change can
   *  have left earlier. */
  const deleteTextIfUnused = (textId: number): void => {
    const baseId = selectBaseIdStmt.get(textId)
    deleteTextIfUnusedStmt.run({ textId })

    if (baseId) deleteTextIfUnusedStmt.run({ textId: baseId })
  }

  const inTransaction: VersionsStore["inTransaction"] = (work) => db.transaction(work)()

  return {
    inTransaction,
    addOperation: (operation) => {
      insertOperationStmt.run(operation)
    },
    addChange: (change) => Number(insertChangeStmt.run(change).lastInsertRowid),
    removeChange: ({ changeId, operationId }) => {
      inTransaction(() => {
        const change = selectChangeTextIdStmt.get({ changeId, operationId })

        if (!change) return
        deleteChangeStmt.run(changeId)
        deleteOperationWithoutChangesStmt.run({ operationId })

        if (change.textId !== null) deleteTextIfUnused(change.textId)
      })
    },
    addText: (text) => Number(insertTextStmt.run(text).lastInsertRowid),
    readText: (textId) => selectTextStmt.get(textId),
    isTextOfOperation: (params) => selectChangeWithTextStmt.get(params) !== undefined,
    findNewestWholeText: (params) => selectNewestWholeTextStmt.get(params),
    findNewestChangeAt: (path) => {
      return selectChangesAtStmt.get({
        path,
        fromChangeId: 0,
        beforeChangeId: Number.MAX_SAFE_INTEGER,
      })
    },
    listChangesOfPath,
    listFirstChangePerFile: ({ operationId, notesOnly }) => {
      return selectFirstChangePerFileStmt.all({ operationId, notesOnly: Number(notesOnly) })
    },
    listChangesOfOperation: (operationId) => selectChangesOfOperationStmt.all(operationId),
    hasChangeThatLeftFileAt: (params) => selectChangeThatLeftFileAtStmt.get(params) !== undefined,
    findNextDeparture: (params) => selectNextDepartureStmt.get(params),
    listOperations: ({ limit, notesOnly }) => {
      return selectOperationsStmt.all({ limit, notesOnly: Number(notesOnly) })
    },
    countOperations: ({ notesOnly }) => {
      return countOperationsStmt.get({ notesOnly: Number(notesOnly) }) ?? 0
    },
    findOldestOperation: ({ exceptIds }) => {
      return selectOldestOperationStmt.get({ exceptIdsJson: JSON.stringify(exceptIds) })
    },
    findNewestChangeOperationId: () => selectNewestChangeOperationIdStmt.get(),
    removeOperation: (operationId) => {
      inTransaction(() => {
        const textIds = selectTextIdsOfOperationStmt.all(operationId)
        deleteChangesOfOperationStmt.run(operationId)
        deleteOperationStmt.run(operationId)

        for (const textId of textIds) deleteTextIfUnused(textId)
      })
    },
    getUsedBytes: () => {
      const usedPages = readSizePragma("page_count") - readSizePragma("freelist_count")
      return usedPages * readSizePragma("page_size")
    },
    releaseFreedSpace: () => {
      db.pragma("incremental_vacuum")
      db.pragma("wal_checkpoint(TRUNCATE)")
    },
    close: () => {
      db.close()
    },
  }
}
