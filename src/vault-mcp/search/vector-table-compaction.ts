// Keeps the sqlite-vec tables from filling up with the slots of deleted vectors, which every vector
// scan reads as well. sqlite-vec stores vectors in blocks. It puts a new vector into the newest
// block only, and it frees a block only once the block's last vector is deleted, so a table whose
// rows come and go would otherwise grow without end.

import { setImmediate as setImmediateAsync } from "node:timers/promises"
import type Database from "better-sqlite3"
import type { Logger } from "../../logger.js"
import { describeError } from "../../utils/describe-error.js"

/** The sqlite-vec tables the index can hold, each with its key column. A database lacks the tables
 *  of a feature that was never on. */
const VECTOR_TABLES = [
  { tableName: "note_vectors", keyColumn: "chunk_id" },
  { tableName: "file_content_vectors", keyColumn: "chunk_id" },
  { tableName: "memory_entry_vectors", keyColumn: "entry_id" },
] as const

/** How many vectors sqlite-vec puts in a block unless the table sets chunk_size, which none does. */
const VECTORS_PER_BLOCK = 1024

/** How many blocks a table may hold for each block its vectors would fill. A lower number makes
 *  scans a little faster and moves vectors far more often, because the blocks left are fuller. */
const MAX_BLOCKS_PER_NEEDED_BLOCK = 1.5

/** Prepares the reads and the move of one table. It reads two of the tables in which sqlite-vec
 *  keeps a vector table's data: `<table>_chunks` has a row per block, and `<table>_rowids` a row per
 *  vector, with its block in `chunk_id`. */
const prepareVectorTable = (
  db: Database.Database,
  { tableName, keyColumn }: (typeof VECTOR_TABLES)[number],
) => {
  const countBlocksStmt = db.prepare<[], number>(`SELECT COUNT(*) FROM ${tableName}_chunks`).pluck()
  const countVectorsStmt = db
    .prepare<[], number>(`SELECT COUNT(*) FROM ${tableName}_rowids`)
    .pluck()
  // The newest block is left out, because the moved vectors go into it
  const selectOlderBlocksStmt = db
    .prepare<[], number>(
      `SELECT chunk_id FROM ${tableName}_rowids
       WHERE chunk_id < (SELECT MAX(chunk_id) FROM ${tableName}_chunks)
       GROUP BY chunk_id
       ORDER BY COUNT(*), chunk_id`,
    )
    .pluck()
  const selectBlockKeysStmt = db
    .prepare<[number], number>(`SELECT rowid FROM ${tableName}_rowids WHERE chunk_id = ?`)
    .pluck()
  const selectVectorStmt = db
    .prepare<[bigint], Buffer>(`SELECT embedding FROM ${tableName} WHERE ${keyColumn} = ?`)
    .pluck()
  const deleteVectorStmt = db.prepare<[bigint]>(`DELETE FROM ${tableName} WHERE ${keyColumn} = ?`)
  const insertVectorStmt = db.prepare<[bigint, Buffer]>(
    `INSERT INTO ${tableName} (${keyColumn}, embedding) VALUES (?, ?)`,
  )

  const countBlocks = (): number => countBlocksStmt.get() ?? 0

  const isOverBlockLimit = (): boolean => {
    const neededBlocks = Math.ceil((countVectorsStmt.get() ?? 0) / VECTORS_PER_BLOCK)
    // One more, because the newest block of a well-filled table can be almost empty
    return countBlocks() > neededBlocks * MAX_BLOCKS_PER_NEEDED_BLOCK + 1
  }

  /** Moves a block's vectors into the newest block, which makes sqlite-vec free the emptied one, and
   *  returns how many it moved. Each vector keeps its key, so the row it belongs to still finds it.
   *  Immediate because it reads before its first write; see the busy_timeout comment in
   *  search-index.ts. */
  const emptyBlock = db.transaction((block: number): number => {
    const vectorKeys = selectBlockKeysStmt.all(block)

    for (const vectorKey of vectorKeys) {
      // vec0 takes only INTEGER keys, and better-sqlite3 binds a number as REAL
      const key = BigInt(vectorKey)
      const vector = selectVectorStmt.get(key)

      if (!vector) throw new Error(`${tableName} has no vector for key ${String(vectorKey)}`)
      deleteVectorStmt.run(key)
      insertVectorStmt.run(key, vector)
    }
    return vectorKeys.length
  }).immediate

  return {
    tableName,
    countBlocks,
    isOverBlockLimit,
    selectOlderBlocks: (): number[] => selectOlderBlocksStmt.all(),
    emptyBlock,
  }
}

type VectorTable = ReturnType<typeof prepareVectorTable>

/** Returns the operation that keeps the vector tables small. Create it once the tables exist. */
export const createVectorTableCompaction = (params: {
  db: Database.Database
  /** Runs one job in its turn among the embedding jobs, which write the same tables. */
  runEmbeddingJob: (job: () => Promise<number>) => Promise<number>
  /** Resolves once no tool call or prompt runs, or after a time limit. */
  waitForForegroundWork: () => Promise<void>
}) => {
  const { db, runEmbeddingJob, waitForForegroundWork } = params

  const existingTableNames = new Set(
    db.prepare<[], string>("SELECT name FROM sqlite_master WHERE type = 'table'").pluck().all(),
  )
  const vectorTables = VECTOR_TABLES.filter(({ tableName }) =>
    existingTableNames.has(tableName),
  ).map((table) => prepareVectorTable(db, table))

  const compactTable = async (vectorTable: VectorTable, logger: Logger): Promise<void> => {
    if (!vectorTable.isOverBlockLimit()) return

    const compactionStart = performance.now()
    const blocksBefore = vectorTable.countBlocks()
    // Counted across the loop for the log line
    let vectorsMoved = 0

    // Emptiest first, so each freed block costs the fewest moves. Other writes can run between two
    // steps, and a listed block that a deletion emptied meanwhile has nothing left to move.
    for (const block of vectorTable.selectOlderBlocks()) {
      vectorsMoved += await runEmbeddingJob(async () => {
        await waitForForegroundWork()
        return vectorTable.emptyBlock(block)
      })

      if (!vectorTable.isOverBlockLimit()) break
      // Without this, steps with no tool call to wait for would never let one start
      await setImmediateAsync()
    }

    logger.info("vector table compacted", {
      table: vectorTable.tableName,
      blocksBefore,
      blocksAfter: vectorTable.countBlocks(),
      vectorsMoved,
      durationMs: Math.round(performance.now() - compactionStart),
    })
  }

  // True while the loop below runs; reassigned as it starts and ends, so `let`
  let isCompacting = false

  /** Brings each table back under its block limit, in the background. Safe to call after any write:
   *  - It counts two small tables per vector table and returns when none is over the limit.
   *  - A call while a compaction runs does nothing.
   *  - It moves one block at a time, so a tool call waits for one block at most, and a restart keeps
   *    what is done.
   *  - A failure is logged and ends the compaction until the next call. The vectors of the block it
   *    was moving stay where they were. */
  const compactVectorTables = async (logger: Logger): Promise<void> => {
    if (isCompacting) return

    isCompacting = true

    try {
      for (const vectorTable of vectorTables) await compactTable(vectorTable, logger)
    } catch (error) {
      logger.warn("failed to compact a vector table", { error: describeError(error) })
    } finally {
      isCompacting = false
    }
  }

  return { compactVectorTables }
}
