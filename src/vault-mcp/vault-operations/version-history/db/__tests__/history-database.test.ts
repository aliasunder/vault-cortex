import { describe, expect, it, onTestFinished, vi } from "vitest"
import { chmodSync, existsSync, readFileSync, renameSync, writeFileSync } from "node:fs"
import { mkdir, mkdtemp, readdir, rm } from "node:fs/promises"
import { tmpdir } from "node:os"
import { dirname, join } from "node:path"
import Database from "better-sqlite3"
import { logger } from "../../../../../logger.js"
import { runsAsRoot } from "../../../../../__tests__/runs-as-root.js"
import { openHistoryFile } from "../history-database.js"
import type { HistoryFile } from "../history-database.js"
import { createTestHistory } from "../../__tests__/helpers/create-test-history.js"
import { createVariedText } from "../../__tests__/helpers/create-varied-text.js"
import { cutFileShort, damageFile } from "../../__tests__/helpers/damage-file.js"

// Pass-through spies, so a test can make one rename fail as a disk would
vi.mock("node:fs", { spy: true })

const actualFs = await vi.importActual<typeof import("node:fs")>("node:fs")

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
    const damagedText = "not a database, and long enough to be read as one".repeat(100)
    writeFileSync(dbPath, damagedText)

    const historyFile = openHistoryFile(dbPath, logger)

    expect(countOperations(historyFile)).toBe(0)
    expect(readFileSync(copyPath, "utf8")).toBe(damagedText)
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

  it.each([
    { label: "is no database any more", firstDamagedPage: 1 },
    { label: "has damaged tables", firstDamagedPage: 2 },
  ])("repeats the work on a new file when the open one $label", async ({ firstDamagedPage }) => {
    const dbPath = await createDbPath()
    const historyFile = openHistoryFile(dbPath, logger)
    addOperation(historyFile, "before the damage")
    damageFile(dbPath, firstDamagedPage)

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
    expect(existsSync(`${copyPath}-shm`)).toBe(true)
    expect(countOperations(historyFile)).toBe(1)
  })

  it("moves no side file out of the way when the damaged database cannot be moved", async () => {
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
    const renameFailure = new Error("EIO: i/o error, rename")
    vi.mocked(renameSync).mockImplementation((oldPath, newPath) => {
      if (String(oldPath) === dbPath) throw renameFailure
      actualFs.renameSync(oldPath, newPath)
    })
    onTestFinished(() => vi.mocked(renameSync).mockRestore())

    expect(() => countOperations(historyFile)).toThrow(renameFailure)
    expect((await readdir(dirname(dbPath))).toSorted()).toEqual([
      "history.db",
      "history.db-shm",
      "history.db-wal",
    ])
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

  it.each([{ keptShare: 0.3 }, { keptShare: 0.6 }, { keptShare: 0.9 }])(
    "sets a file aside that was cut to $keptShare of its size",
    async ({ keptShare }) => {
      const { dbPath, readEarlierTexts, save, writeOutside } = await createTestHistory()
      // Versions of one long note, so that the next change of the note reads the
      // part that is cut off
      await writeOutside("Plan.md", createVariedText(3000, 1))
      await save("Plan.md", createVariedText(3000, 2))
      await save("Plan.md", createVariedText(3000, 3))
      await save("Plan.md", "newest")
      cutFileShort(dbPath, keptShare)

      await save("Plan.md", "newer still")

      expect(readEarlierTexts("Plan.md")).toEqual(["newest"])
      expect(existsSync(dbPath.replace(".db", ".damaged.db"))).toBe(true)
    },
  )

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

  it("removes the file, its two companions and a damaged copy", async () => {
    const dbPath = await createDbPath()
    writeFileSync(dbPath, "damaged")
    const historyFile = openHistoryFile(dbPath, logger)
    addOperation(historyFile, "last one")
    expect((await readdir(dirname(dbPath))).toSorted()).toEqual([
      "history.damaged.db",
      "history.db",
      "history.db-shm",
      "history.db-wal",
    ])

    historyFile.remove()

    expect(await readdir(dirname(dbPath))).toEqual([])
  })

  it.each(["-wal", "-shm"])(
    "finds a damaged copy again when its %s file could not be removed",
    async (suffix) => {
      const dbPath = await createDbPath()
      const copyPath = dbPath.replace(".db", ".damaged.db")
      const historyFile = openHistoryFile(dbPath, logger)
      writeFileSync(copyPath, "damaged")
      // A folder cannot be removed as a file is
      await mkdir(`${copyPath}${suffix}`)
      expect(() => historyFile.removeDamagedCopyBefore(Number.MAX_SAFE_INTEGER)).toThrow(
        /^Path is a directory/,
      )
      await rm(`${copyPath}${suffix}`, { recursive: true })
      writeFileSync(`${copyPath}${suffix}`, "damaged")

      historyFile.removeDamagedCopyBefore(Number.MAX_SAFE_INTEGER)

      const remainingNames = await readdir(dirname(dbPath))
      expect(remainingNames.filter((name) => name.includes("damaged"))).toEqual([])
    },
  )

  it.skipIf(runsAsRoot)("can remove the files later when a first try failed", async () => {
    const dbPath = await createDbPath()
    const historyFile = openHistoryFile(dbPath, logger)
    addOperation(historyFile, "last one")
    // A folder without write permission keeps its files from being deleted
    chmodSync(dirname(dbPath), 0o555)

    expect(() => historyFile.remove()).toThrow("EACCES")
    chmodSync(dirname(dbPath), 0o755)

    expect(countOperations(historyFile)).toBe(1)
    historyFile.remove()
    expect(await readdir(dirname(dbPath))).toEqual([])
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
