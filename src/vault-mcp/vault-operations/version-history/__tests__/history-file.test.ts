import { describe, expect, it, onTestFinished } from "vitest"
import { existsSync, readFileSync, writeFileSync } from "node:fs"
import { mkdir, mkdtemp, rm } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import Database from "better-sqlite3"
import { logger } from "../../../../logger.js"
import { openHistoryFile } from "../history-file.js"
import type { HistoryFile } from "../history-file.js"
import { createTestHistory } from "./helpers/create-test-history.js"

const createDbPath = async (): Promise<string> => {
  const folderPath = await mkdtemp(join(tmpdir(), "history-file-"))
  onTestFinished(() => rm(folderPath, { recursive: true, force: true }))
  return join(folderPath, "history.db")
}

const countOperations = (historyFile: HistoryFile): number => {
  return historyFile.run((store) => store.countOperations({ notesOnly: false }), logger)
}

const addOperation = (historyFile: HistoryFile, operationId: string): void => {
  historyFile.run((store) => {
    store.addOperation({ operationId, startedAt: 1, tool: "test", member: null, app: null })
    store.addChange({
      operationId,
      pathBefore: null,
      pathAfter: "Plan.md",
      textId: null,
      modeBefore: null,
      resultFingerprint: null,
    })
  }, logger)
}

/** Overwrites an open database. The second connection empties the write-ahead log
 *  first, so the next statement reads the damaged pages. */
const damageFile = (dbPath: string): void => {
  const db = new Database(dbPath)
  db.pragma("wal_checkpoint(TRUNCATE)")
  db.close()
  writeFileSync(dbPath, Buffer.alloc(4096 * 8, 0x5a))
}

describe("history file", () => {
  it("creates the file so that removed rows give their room back", async () => {
    const dbPath = await createDbPath()
    openHistoryFile(dbPath, logger)
    const db = new Database(dbPath, { readonly: true })
    onTestFinished(() => {
      db.close()
    })

    // 2 is INCREMENTAL (https://www.sqlite.org/pragma.html#pragma_auto_vacuum)
    expect(db.pragma("auto_vacuum", { simple: true })).toBe(2)
    expect(db.pragma("journal_mode", { simple: true })).toBe("wal")
    expect(db.pragma("user_version", { simple: true })).toBe(1)
  })

  it("sets a file aside that is no database, and starts a new one", async () => {
    const dbPath = await createDbPath()
    const copyPath = dbPath.replace(".db", ".damaged.db")
    writeFileSync(dbPath, "not a database, and long enough to be read as one".repeat(100))

    const historyFile = openHistoryFile(dbPath, logger)

    expect(countOperations(historyFile)).toBe(0)
    expect(readFileSync(copyPath, "utf8")).toContain("not a database")
  })

  it("sets a file aside that another version laid out, and keeps only the newest copy", async () => {
    const dbPath = await createDbPath()
    const copyPath = dbPath.replace(".db", ".damaged.db")
    const writeOtherLayout = (layoutVersion: number): void => {
      const db = new Database(dbPath)
      db.pragma(`user_version = ${layoutVersion}`)
      db.close()
    }
    const readLayoutOfCopy = (): unknown => {
      const db = new Database(copyPath, { readonly: true })
      try {
        return db.pragma("user_version", { simple: true })
      } finally {
        db.close()
      }
    }

    writeOtherLayout(7)
    openHistoryFile(dbPath, logger)
    expect(readLayoutOfCopy()).toBe(7)

    writeOtherLayout(8)
    openHistoryFile(dbPath, logger)
    expect(readLayoutOfCopy()).toBe(8)
  })

  it("repeats the work on a new file when the open one turns out to be damaged", async () => {
    const dbPath = await createDbPath()
    const historyFile = openHistoryFile(dbPath, logger)
    addOperation(historyFile, "before the damage")
    damageFile(dbPath)

    addOperation(historyFile, "after the damage")

    const operations = historyFile.run(
      (store) => store.listOperations({ limit: 10, notesOnly: false }),
      logger,
    )
    expect(operations.map(({ operationId }) => operationId)).toEqual(["after the damage"])
    expect(existsSync(dbPath.replace(".db", ".damaged.db"))).toBe(true)
  })

  it("moves the files SQLite keeps beside a database out of the way too", async () => {
    const dbPath = await createDbPath()
    const historyFile = openHistoryFile(dbPath, logger)
    addOperation(historyFile, "before the damage")
    // While another program has the database open, closing it here leaves both files
    const otherProgram = new Database(dbPath)
    onTestFinished(() => {
      otherProgram.close()
    })
    otherProgram.prepare("SELECT * FROM operations").all()
    damageFile(dbPath)

    addOperation(historyFile, "after the damage")

    const copyPath = dbPath.replace(".db", ".damaged.db")
    expect(existsSync(`${copyPath}-wal`)).toBe(true)
    expect(countOperations(historyFile)).toBe(1)
  })

  it("keeps the text of the change that found the damage", async () => {
    const { dbPath, readEarlierTexts, save, vaultPath, writeOutside } = await createTestHistory()
    await writeOutside("Plan.md", "one")
    await save("Plan.md", "two")
    damageFile(dbPath)

    await save("Plan.md", "three")

    expect(readFileSync(join(vaultPath, "Plan.md"), "utf8")).toBe("three")
    expect(readEarlierTexts("Plan.md")).toEqual(["two"])
  })

  it("opens the file again after a damaged one could not be set aside", async () => {
    const dbPath = await createDbPath()
    const copyPath = dbPath.replace(".db", ".damaged.db")
    const historyFile = openHistoryFile(dbPath, logger)
    damageFile(dbPath)
    // The copy cannot be made while a folder has its name
    await mkdir(copyPath)
    expect(() => countOperations(historyFile)).toThrow(/^Path is a directory/)
    await rm(copyPath, { recursive: true })

    addOperation(historyFile, "after the obstacle")

    expect(countOperations(historyFile)).toBe(1)
    expect(existsSync(copyPath)).toBe(true)
  })

  it("throws an error that is no damage, and keeps the file", async () => {
    const dbPath = await createDbPath()
    const historyFile = openHistoryFile(dbPath, logger)
    addOperation(historyFile, "kept")
    const fullDisk = new Database.SqliteError("database or disk is full", "SQLITE_FULL")

    expect(() => {
      historyFile.run(() => {
        throw fullDisk
      }, logger)
    }).toThrow(fullDisk)
    expect(countOperations(historyFile)).toBe(1)
  })
})
