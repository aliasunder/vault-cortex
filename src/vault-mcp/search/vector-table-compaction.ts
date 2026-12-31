// Keeps the sqlite-vec tables small, because every vector scan reads all of a table's slots, the
// empty ones too.
// - sqlite-vec stores vectors in blocks of slots. A new vector goes into the newest block only, so a
//   slot that a deletion empties in an older block is never filled again.
// - sqlite-vec frees a block only once the block's last vector is deleted, so a table whose rows come
//   and go would otherwise grow without end.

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
  const countBlocksAndVectorsStmt = db.prepare<[], { blocks: number; vectors: number }>(
    `SELECT (SELECT COUNT(*) FROM ${tableName}_chunks) AS blocks,
            (SELECT COUNT(*) FROM ${tableName}_rowids) AS vectors`,
  )
  // The newest block is left out, because the moved vectors go into it
  const selectOlderBlockIdsStmt = db
    .prepare<[], number>(
      `SELECT chunk_id AS block_id FROM ${tableName}_rowids
       WHERE chunk_id < (SELECT MAX(chunk_id) FROM ${tableName}_chunks)
       GROUP BY block_id
       ORDER BY COUNT(*), block_id`,
    )
    .pluck()
  const selectVectorKeysInBlockStmt = db
    .prepare<[number], number>(
      `SELECT rowid AS vector_key FROM ${tableName}_rowids WHERE chunk_id = ?`,
    )
    .pluck()
  const selectVectorStmt = db
    .prepare<[bigint], Buffer>(`SELECT embedding FROM ${tableName} WHERE ${keyColumn} = ?`)
    .pluck()
  const deleteVectorStmt = db.prepare<[bigint]>(`DELETE FROM ${tableName} WHERE ${keyColumn} = ?`)
  const insertIntoNewestBlockStmt = db.prepare<[bigint, Buffer]>(
    `INSERT INTO ${tableName} (${keyColumn}, embedding) VALUES (?, ?)`,
  )

  const countBlocksAndVectors = (): { blocks: number; vectors: number } => {
    const counts = countBlocksAndVectorsStmt.get()

    if (!counts) throw new Error(`${tableName} count query returned no row`)
    return counts
  }

  const isOverBlockLimit = (): boolean => {
    const { blocks, vectors } = countBlocksAndVectors()
    const neededBlocks = Math.ceil(vectors / VECTORS_PER_BLOCK)
    // One more, because the newest block of a well-filled table can be almost empty
    const maxBlocks = neededBlocks * MAX_BLOCKS_PER_NEEDED_BLOCK + 1

    return blocks > maxBlocks
  }

  /** Moves a block's vectors into the newest block, which makes sqlite-vec free the emptied one, and
   *  returns how many it moved.
   *  - Each vector keeps its key, so the row it belongs to still finds it.
   *  - The transaction is immediate, because it reads before its first write. A deferred transaction
   *    would fail at once if another connection wrote in between, and the busy timeout does not
   *    cover that. */
  const emptyBlock = db.transaction((blockId: number): number => {
    // vec0 takes only INTEGER keys, and better-sqlite3 binds a number as REAL
    const vectorKeys = selectVectorKeysInBlockStmt.all(blockId).map((key) => BigInt(key))

    for (const vectorKey of vectorKeys) {
      const vector = selectVectorStmt.get(vectorKey)

      if (!vector) throw new Error(`${tableName} has no vector for key ${String(vectorKey)}`)
      deleteVectorStmt.run(vectorKey)
      insertIntoNewestBlockStmt.run(vectorKey, vector)
    }
    return vectorKeys.length
  }).immediate

  return {
    tableName,
    countBlocks: (): number => countBlocksAndVectors().blocks,
    isOverBlockLimit,
    selectOlderBlockIds: (): number[] => selectOlderBlockIdsStmt.all(),
    emptyBlock,
  }
}

type VectorTable = ReturnType<typeof prepareVectorTable>

/** Returns the operation that keeps the vector tables small. Call this after the tables are created,
 *  because it looks for them once and a table created later would never be compacted. */
export const createVectorTableCompaction = (params: {
  db: Database.Database
  /** Runs one job in its turn among the embedding jobs, which write the same tables. */
  runEmbeddingJob: (job: () => Promise<number>) => Promise<number>
  /** Resolves once no tool call or prompt runs, or after a time limit. */
  waitForForegroundWork: () => Promise<void>
}): { compactVectorTables: (logger: Logger) => Promise<void> } => {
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
    // steps. A listed block that a deletion emptied meanwhile has nothing left to move, and a listed
    // block that became the newest gets its own vectors back.
    for (const blockId of vectorTable.selectOlderBlockIds()) {
      vectorsMoved += await runEmbeddingJob(async () => {
        await waitForForegroundWork()
        return vectorTable.emptyBlock(blockId)
      })

      if (!vectorTable.isOverBlockLimit()) break
      // While no other job is queued and no tool call runs, the awaits above never let the event
      // loop turn, so a request that arrives would wait until the whole table is compacted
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
   *  - It first counts each table's blocks and vectors, which reads no vector, and returns when no
   *    table is over the limit.
   *  - A call while a compaction runs does nothing.
   *  - It moves one block at a time, so a restart keeps what is done, and a tool call waits for one
   *    block at most, plus one each time it outlasts the time limit of waitForForegroundWork.
   *  - A failure is logged and ends that table's compaction until the next call. The vectors of the
   *    block it was moving stay where they were. */
  const compactVectorTables = async (logger: Logger): Promise<void> => {
    if (isCompacting) return

    isCompacting = true

    try {
      for (const vectorTable of vectorTables) {
        try {
          await compactTable(vectorTable, logger)
        } catch (error) {
          logger.warn("failed to compact a vector table", {
            table: vectorTable.tableName,
            error: describeError(error),
          })
        }
      }
    } finally {
      isCompacting = false
    }
  }

  return { compactVectorTables }
}
