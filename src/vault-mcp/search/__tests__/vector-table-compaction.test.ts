import { mkdtemp, rm } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { setImmediate as setImmediateAsync } from "node:timers/promises"
import Database from "better-sqlite3"
import * as sqliteVec from "sqlite-vec"
import { describe, expect, it, onTestFinished, vi } from "vitest"
import { logger } from "../../../logger.js"
import { createVectorTableCompaction } from "../vector-table-compaction.js"
import type { VectorTableName } from "../vector-table-compaction.js"

/** sqlite-vec's default block size. */
const VECTORS_PER_BLOCK = 1024

/** A vector unique to each key, so a key that ends up with another key's vector fails. */
const vectorForKey = (key: number): Buffer => {
  return Buffer.from(new Float32Array([key, key * 2, key % 7]).buffer)
}

/** One vector table, in memory unless `dbPath` is given, with `blocks` full blocks keyed from 1, and
 *  what its tests read. `onStatement` gets each SQL statement as it starts. */
const createVectorTable = (params: {
  blocks: number
  dbPath?: string
  onStatement?: (sql: string) => void
  tableName?: VectorTableName
  keyColumn?: string
}): {
  db: Database.Database
  insert: (key: number) => void
  deleteKeys: (keys: readonly number[]) => void
  countBlocks: () => unknown
  storedVectors: () => unknown[]
  layout: () => unknown[]
  vectorsPerBlock: () => unknown[]
} => {
  const {
    blocks,
    dbPath = ":memory:",
    onStatement = () => {},
    tableName = "note_vectors",
    keyColumn = "chunk_id",
  } = params
  const db = new Database(dbPath, { verbose: (sql) => onStatement(String(sql)) })
  onTestFinished(() => {
    db.close()
  })
  sqliteVec.load(db)
  db.exec(
    `CREATE VIRTUAL TABLE ${tableName} USING vec0(${keyColumn} INTEGER PRIMARY KEY, embedding float[3])`,
  )
  const insertStmt = db.prepare(`INSERT INTO ${tableName} (${keyColumn}, embedding) VALUES (?, ?)`)
  const deleteStmt = db.prepare(`DELETE FROM ${tableName} WHERE ${keyColumn} = ?`)
  const insert = (key: number): void => {
    insertStmt.run(BigInt(key), vectorForKey(key))
  }
  db.transaction(() => {
    for (let key = 1; key <= blocks * VECTORS_PER_BLOCK; key++) insert(key)
  })()

  return {
    db,
    insert,
    deleteKeys: db.transaction((keys: readonly number[]) => {
      for (const key of keys) deleteStmt.run(BigInt(key))
    }),
    countBlocks: () => db.prepare(`SELECT COUNT(*) FROM ${tableName}_chunks`).pluck().get(),
    storedVectors: () => {
      return db
        .prepare(`SELECT ${keyColumn} AS key, embedding AS vector FROM ${tableName} ORDER BY key`)
        .all()
    },
    layout: () => db.prepare(`SELECT * FROM ${tableName}_rowids ORDER BY rowid`).all(),
    vectorsPerBlock: () => {
      return db
        .prepare(
          `SELECT chunk_id AS block, COUNT(*) AS vectors FROM ${tableName}_rowids
           GROUP BY chunk_id ORDER BY chunk_id`,
        )
        .all()
    },
  }
}

/** Every key of `blocks` full blocks, but for one in `keepEvery`. */
const keysToDelete = (params: { blocks: number; keepEvery: number }): number[] => {
  const { blocks, keepEvery } = params
  const allKeys = Array.from({ length: blocks * VECTORS_PER_BLOCK }, (_, index) => index + 1)
  return allKeys.filter((key) => key % keepEvery !== 0)
}

const keptVectors = (params: { blocks: number; keepEvery: number }) => {
  const { blocks, keepEvery } = params
  return Array.from({ length: (blocks * VECTORS_PER_BLOCK) / keepEvery }, (_, index) => {
    const key = (index + 1) * keepEvery
    return { key, vector: vectorForKey(key) }
  })
}

const createCompaction = (
  db: Database.Database,
  options: {
    tableNames?: readonly VectorTableName[]
    waitForForegroundWork?: () => Promise<void>
  } = {},
) => {
  const { tableNames = ["note_vectors"], waitForForegroundWork = async () => {} } = options
  return createVectorTableCompaction({ db, tableNames, waitForForegroundWork })
}

describe("compactVectorTables", () => {
  it.each([
    { label: "note vectors", tableName: "note_vectors", keyColumn: "chunk_id" },
    { label: "file vectors", tableName: "file_content_vectors", keyColumn: "chunk_id" },
    { label: "memory entry vectors", tableName: "memory_entry_vectors", keyColumn: "entry_id" },
  ] as const)(
    "$label: a table with mostly deleted vectors shrinks, and every key keeps its vector",
    async ({ tableName, keyColumn }) => {
      const table = createVectorTable({ blocks: 8, tableName, keyColumn })
      table.deleteKeys(keysToDelete({ blocks: 8, keepEvery: 16 }))
      expect(table.countBlocks()).toBe(8)
      const infoSpy = vi.spyOn(logger, "info")

      await createCompaction(table.db, { tableNames: [tableName] }).compactVectorTables(logger)

      // 512 vectors need one block, so at most two may stay (1 × 1.5 + 1, rounded down)
      expect(table.countBlocks()).toBe(2)
      expect(table.storedVectors()).toEqual(keptVectors({ blocks: 8, keepEvery: 16 }))
      expect(infoSpy).toHaveBeenCalledTimes(1)
      expect(infoSpy).toHaveBeenCalledWith("vector table compacted", {
        table: tableName,
        blocksBefore: 8,
        blocksAfter: 2,
        vectorsMoved: 6 * 64,
        durationMs: expect.any(Number),
      })
    },
  )

  it("a vector search finds the same rows at the same distances after a compaction", async () => {
    const table = createVectorTable({ blocks: 6 })
    table.deleteKeys(keysToDelete({ blocks: 6, keepEvery: 32 }))
    const findNearest = (): unknown[] => {
      return table.db
        .prepare(
          `SELECT chunk_id, distance FROM note_vectors
           WHERE embedding MATCH ? AND k = 20 ORDER BY distance`,
        )
        .all(vectorForKey(3_000))
    }
    const nearestBefore = findNearest()

    await createCompaction(table.db).compactVectorTables(logger)

    expect(table.countBlocks()).toBe(2)
    expect(findNearest()).toEqual(nearestBefore)
  })

  it("a table at its block limit is left as it is", async () => {
    const table = createVectorTable({ blocks: 4 })
    // 2,048 vectors need two blocks, and four is the most that may hold them (2 × 1.5 + 1)
    table.deleteKeys(keysToDelete({ blocks: 4, keepEvery: 2 }))
    const layoutBefore = table.layout()
    const infoSpy = vi.spyOn(logger, "info")

    await createCompaction(table.db).compactVectorTables(logger)

    expect(table.layout()).toEqual(layoutBefore)
    expect(infoSpy).not.toHaveBeenCalled()
  })

  it("a table one block over its limit is compacted down to it", async () => {
    const table = createVectorTable({ blocks: 4 })
    // 1,024 vectors need one block, and two is the most that may hold them (1 × 1.5 + 1)
    table.deleteKeys(keysToDelete({ blocks: 4, keepEvery: 4 }))

    await createCompaction(table.db).compactVectorTables(logger)

    expect(table.countBlocks()).toBe(2)
    expect(table.storedVectors()).toEqual(keptVectors({ blocks: 4, keepEvery: 4 }))
  })

  it("the blocks with the fewest vectors are emptied, and the newest block's own vectors are not moved", async () => {
    const table = createVectorTable({ blocks: 5 })
    const vectorsKeptPerBlock = [300, 100, 200, 50, 10]
    table.deleteKeys(
      vectorsKeptPerBlock.flatMap((keptCount, blockIndex) => {
        return Array.from({ length: VECTORS_PER_BLOCK - keptCount }, (_, index) => {
          return blockIndex * VECTORS_PER_BLOCK + keptCount + index + 1
        })
      }),
    )
    const infoSpy = vi.spyOn(logger, "info")

    await createCompaction(table.db).compactVectorTables(logger)

    expect(table.vectorsPerBlock()).toEqual([
      { block: 1, vectors: 300 },
      { block: 5, vectors: 10 + 50 + 100 + 200 },
    ])
    expect(infoSpy).toHaveBeenCalledTimes(1)
    expect(infoSpy).toHaveBeenCalledWith("vector table compacted", {
      table: "note_vectors",
      blocksBefore: 5,
      blocksAfter: 2,
      vectorsMoved: 50 + 100 + 200,
      durationMs: expect.any(Number),
    })
  })

  it("a full newest block makes the moved vectors open a new one", async () => {
    const table = createVectorTable({ blocks: 6 })
    table.deleteKeys(keysToDelete({ blocks: 5, keepEvery: 32 }))
    const vectorsBefore = table.storedVectors()

    await createCompaction(table.db).compactVectorTables(logger)

    // 1,184 vectors need two blocks, and four is the most that may hold them (2 × 1.5 + 1)
    expect(table.vectorsPerBlock()).toEqual([
      { block: 4, vectors: 32 },
      { block: 5, vectors: 32 },
      { block: 6, vectors: 1_024 },
      { block: 7, vectors: 3 * 32 },
    ])
    expect(table.storedVectors()).toEqual(vectorsBefore)
  })

  it("another connection cannot write between a block's read and its moves", async () => {
    const directory = await mkdtemp(join(tmpdir(), "vector-table-compaction-"))
    onTestFinished(() => rm(directory, { recursive: true, force: true }))
    const dbPath = join(directory, "index.db")
    const otherWriteOutcomes: unknown[] = []
    const table = createVectorTable({
      blocks: 6,
      dbPath,
      onStatement: (sql) => {
        // The first vector read follows the read of the block's keys and precedes the first write
        const isFirstVectorRead =
          sql.startsWith("SELECT embedding FROM note_vectors") && otherWriteOutcomes.length === 0

        if (!isFirstVectorRead) return
        try {
          otherConnection.exec("INSERT INTO other_writes DEFAULT VALUES")
          otherWriteOutcomes.push("written")
        } catch (error) {
          otherWriteOutcomes.push(error)
        }
      },
    })
    table.deleteKeys(keysToDelete({ blocks: 6, keepEvery: 32 }))
    // The index's own journal mode, in which a read does not keep another connection from writing
    table.db.pragma("journal_mode = WAL")
    table.db.exec("CREATE TABLE other_writes (id INTEGER PRIMARY KEY)")
    const otherConnection = new Database(dbPath, { timeout: 0 })
    onTestFinished(() => {
      otherConnection.close()
    })
    const warnSpy = vi.spyOn(logger, "warn")

    await createCompaction(table.db).compactVectorTables(logger)

    expect(otherWriteOutcomes).toEqual([
      expect.objectContaining({ code: "SQLITE_BUSY", message: "database is locked" }),
    ])
    expect(warnSpy).not.toHaveBeenCalled()
    expect(table.countBlocks()).toBe(2)
    expect(table.storedVectors()).toEqual(keptVectors({ blocks: 6, keepEvery: 32 }))
  })

  it("a full disk leaves every vector where it was and is logged", async () => {
    const table = createVectorTable({ blocks: 6 })
    // The newest block stays full, so the first moved vector needs a new block
    table.deleteKeys(keysToDelete({ blocks: 5, keepEvery: 32 }))
    // Drops the pages the deletions freed, which the new block could use
    table.db.exec("VACUUM")
    const layoutBefore = table.layout()
    const vectorsBefore = table.storedVectors()
    // SQLite reports a database that may not grow as a full disk
    table.db.pragma(`max_page_count = ${String(table.db.pragma("page_count", { simple: true }))}`)
    const warnSpy = vi.spyOn(logger, "warn")

    await createCompaction(table.db).compactVectorTables(logger)

    expect(warnSpy).toHaveBeenCalledTimes(1)
    expect(warnSpy).toHaveBeenCalledWith("failed to compact a vector table", {
      table: "note_vectors",
      error: "[SqliteError]: Internal sqlite-vec error: Could not insert a new vector chunk",
    })
    expect(table.layout()).toEqual(layoutBefore)
    expect(table.storedVectors()).toEqual(vectorsBefore)
  })

  it("a table that fails does not keep the next table from being compacted", async () => {
    const table = createVectorTable({ blocks: 6 })
    table.deleteKeys(keysToDelete({ blocks: 6, keepEvery: 32 }))
    table.db.exec(
      "CREATE VIRTUAL TABLE file_content_vectors USING vec0(chunk_id INTEGER PRIMARY KEY, embedding float[3])",
    )
    const insertFileVector = table.db.prepare(
      "INSERT INTO file_content_vectors (chunk_id, embedding) VALUES (?, ?)",
    )
    table.db.transaction(() => {
      for (let key = 1; key <= 6 * VECTORS_PER_BLOCK; key++) {
        insertFileVector.run(BigInt(key), vectorForKey(key))
      }
      table.db.exec("DELETE FROM file_content_vectors WHERE chunk_id % 32 <> 0")
    })()
    const warnSpy = vi.spyOn(logger, "warn")
    // The first wait is before the first move, which is in note_vectors
    const waitForForegroundWork = vi
      .fn(async () => {})
      .mockRejectedValueOnce(new Error("controlled failure"))

    await createCompaction(table.db, {
      tableNames: ["note_vectors", "file_content_vectors"],
      waitForForegroundWork,
    }).compactVectorTables(logger)

    expect(warnSpy).toHaveBeenCalledTimes(1)
    expect(warnSpy).toHaveBeenCalledWith("failed to compact a vector table", {
      table: "note_vectors",
      error: "[Error]: controlled failure",
    })
    expect(table.countBlocks()).toBe(6)
    expect(table.db.prepare("SELECT COUNT(*) FROM file_content_vectors_chunks").pluck().get()).toBe(
      2,
    )
  })

  it("a failure partway keeps the blocks already moved, and the next call moves the rest", async () => {
    const table = createVectorTable({ blocks: 6 })
    table.deleteKeys(keysToDelete({ blocks: 6, keepEvery: 32 }))
    const waitForForegroundWork = vi
      .fn(async () => {})
      .mockResolvedValueOnce(undefined)
      .mockResolvedValueOnce(undefined)
      .mockRejectedValueOnce(new Error("controlled failure"))
    const { compactVectorTables } = createCompaction(table.db, { waitForForegroundWork })

    await compactVectorTables(logger)

    expect(table.countBlocks()).toBe(4)
    expect(table.storedVectors()).toEqual(keptVectors({ blocks: 6, keepEvery: 32 }))
    await compactVectorTables(logger)
    expect(table.countBlocks()).toBe(2)
    expect(table.storedVectors()).toEqual(keptVectors({ blocks: 6, keepEvery: 32 }))
  })

  it("the next call goes on after a failure", async () => {
    const table = createVectorTable({ blocks: 6 })
    table.deleteKeys(keysToDelete({ blocks: 6, keepEvery: 32 }))
    const waitForForegroundWork = vi
      .fn<() => Promise<void>>()
      .mockRejectedValueOnce(new Error("controlled failure"))
      .mockResolvedValue()
    const { compactVectorTables } = createCompaction(table.db, { waitForForegroundWork })
    await compactVectorTables(logger)
    expect(table.countBlocks()).toBe(6)

    await compactVectorTables(logger)

    expect(table.countBlocks()).toBe(2)
  })

  it("lets the event loop turn and waits for tool calls before each block", async () => {
    const table = createVectorTable({ blocks: 6 })
    table.deleteKeys(keysToDelete({ blocks: 6, keepEvery: 32 }))
    const waits: { blocks: unknown; eventLoopTurns: number }[] = []
    // Both change while the event loop turns, so `let`
    let compactionRuns = true
    let eventLoopTurns = 0
    const countTurn = (): void => {
      if (!compactionRuns) return
      eventLoopTurns++
      setImmediate(countTurn)
    }
    setImmediate(countTurn)
    onTestFinished(() => {
      compactionRuns = false
    })

    await createCompaction(table.db, {
      waitForForegroundWork: async () => {
        waits.push({ blocks: table.countBlocks(), eventLoopTurns })
      },
    }).compactVectorTables(logger)

    expect(waits).toEqual([
      { blocks: 6, eventLoopTurns: 1 },
      { blocks: 5, eventLoopTurns: 2 },
      { blocks: 4, eventLoopTurns: 3 },
      { blocks: 3, eventLoopTurns: 4 },
    ])
  })

  it("a call while a compaction runs moves nothing itself", async () => {
    const table = createVectorTable({ blocks: 6 })
    table.deleteKeys(keysToDelete({ blocks: 6, keepEvery: 32 }))
    const foregroundWork = Promise.withResolvers<undefined>()
    const waitForForegroundWork = vi.fn(async () => {
      await foregroundWork.promise
    })
    const { compactVectorTables } = createCompaction(table.db, { waitForForegroundWork })
    const running = compactVectorTables(logger)

    await compactVectorTables(logger)
    await vi.waitFor(() => expect(waitForForegroundWork).toHaveBeenCalled())

    expect(waitForForegroundWork).toHaveBeenCalledTimes(1)
    expect(table.countBlocks()).toBe(6)
    foregroundWork.resolve(undefined)
    await running
    expect(table.countBlocks()).toBe(2)
  })

  it("vectors deleted and added while it runs are not brought back or lost", async () => {
    const table = createVectorTable({ blocks: 6 })
    table.deleteKeys(keysToDelete({ blocks: 6, keepEvery: 32 }))
    const lastBlockListed = Array.from({ length: 32 }, (_, index) => {
      return 4 * VECTORS_PER_BLOCK + (index + 1) * 32
    })
    const addedKey = 1_000_000
    // Empties the fifth block, the last one on the list, and adds a vector, before the first move
    const waitForForegroundWork = vi
      .fn(async () => {})
      .mockImplementationOnce(async () => {
        await setImmediateAsync()
        table.deleteKeys(lastBlockListed)
        table.insert(addedKey)
      })

    await createCompaction(table.db, { waitForForegroundWork }).compactVectorTables(logger)

    const deletedKeys = new Set(lastBlockListed)
    expect(table.countBlocks()).toBe(2)
    expect(table.storedVectors()).toEqual([
      ...keptVectors({ blocks: 6, keepEvery: 32 }).filter(({ key }) => !deletedKeys.has(key)),
      { key: addedKey, vector: vectorForKey(addedKey) },
    ])
  })

  it("goes on past a listed block that a deletion emptied while it ran", async () => {
    const table = createVectorTable({ blocks: 6 })
    table.deleteKeys(keysToDelete({ blocks: 6, keepEvery: 32 }))
    const secondBlockKeys = Array.from({ length: 32 }, (_, index) => {
      return VECTORS_PER_BLOCK + (index + 1) * 32
    })
    const waitForForegroundWork = vi
      .fn(async () => {})
      .mockImplementationOnce(async () => table.deleteKeys(secondBlockKeys))
    const infoSpy = vi.spyOn(logger, "info")

    await createCompaction(table.db, { waitForForegroundWork }).compactVectorTables(logger)

    const deletedKeys = new Set(secondBlockKeys)
    expect(table.storedVectors()).toEqual(
      keptVectors({ blocks: 6, keepEvery: 32 }).filter(({ key }) => !deletedKeys.has(key)),
    )
    expect(infoSpy).toHaveBeenCalledExactlyOnceWith("vector table compacted", {
      table: "note_vectors",
      blocksBefore: 6,
      blocksAfter: 2,
      // The first, third and fourth block
      vectorsMoved: 3 * 32,
      durationMs: expect.any(Number),
    })
  })

  it("a listed block that became the newest while it ran keeps its vectors", async () => {
    const table = createVectorTable({ blocks: 6 })
    const isInFifthBlock = (key: number): boolean => {
      return key > 4 * VECTORS_PER_BLOCK && key <= 5 * VECTORS_PER_BLOCK
    }
    // The fifth block keeps the fewest vectors, four, so it is the first one listed
    const isKept = (key: number): boolean => key % (isInFifthBlock(key) ? 256 : 32) === 0
    const allKeys = Array.from({ length: 6 * VECTORS_PER_BLOCK }, (_, index) => index + 1)
    table.deleteKeys(allKeys.filter((key) => !isKept(key)))
    const newestBlockKeys = allKeys.filter((key) => isKept(key) && key > 5 * VECTORS_PER_BLOCK)
    const waitForForegroundWork = vi
      .fn(async () => {})
      .mockImplementationOnce(async () => table.deleteKeys(newestBlockKeys))
    const infoSpy = vi.spyOn(logger, "info")

    await createCompaction(table.db, { waitForForegroundWork }).compactVectorTables(logger)

    expect(table.storedVectors()).toEqual(
      allKeys
        .filter((key) => isKept(key) && key <= 5 * VECTORS_PER_BLOCK)
        .map((key) => ({ key, vector: vectorForKey(key) })),
    )
    expect(infoSpy).toHaveBeenCalledExactlyOnceWith("vector table compacted", {
      table: "note_vectors",
      blocksBefore: 6,
      blocksAfter: 2,
      // The four of the fifth block, back into that block, and the first three blocks
      vectorsMoved: 4 + 3 * 32,
      durationMs: expect.any(Number),
    })
  })
})
