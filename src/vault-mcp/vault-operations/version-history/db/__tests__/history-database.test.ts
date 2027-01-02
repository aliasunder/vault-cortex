import { describe, expect, it, onTestFinished, vi } from "vitest"
import { chmodSync, existsSync, readFileSync, renameSync, writeFileSync } from "node:fs"
import { mkdir, mkdtemp, readdir, rm } from "node:fs/promises"
import { tmpdir } from "node:os"
import { dirname, join } from "node:path"
import Database from "better-sqlite3"
import { logger } from "../../../../../logger.js"
import { runsAsRoot } from "../../../../../__tests__/runs-as-root.js"
import { createHistoryDatabase } from "../history-database.js"
import type { HistoryDatabase } from "../history-database.js"
import { createTestHistory } from "../../__tests__/helpers/create-test-history.js"
import { createPoorlyCompressibleText } from "../../__tests__/helpers/create-poorly-compressible-text.js"
import {
  truncateHistoryDatabase,
  corruptHistoryDatabase,
} from "../../__tests__/helpers/corrupt-history-database.js"

// Pass-through spies, so a test can make one rename fail as a disk would
vi.mock("node:fs", { spy: true })

const actualFs = await vi.importActual<typeof import("node:fs")>("node:fs")

const createDbPath = async (): Promise<string> => {
  const folderPath = await mkdtemp(join(tmpdir(), "history-database-"))
  onTestFinished(() => rm(folderPath, { recursive: true, force: true }))
  return join(folderPath, "history.db")
}

const countOperations = (historyDatabase: HistoryDatabase): number => {
  return historyDatabase.runOnStore((store) => store.countOperations({ notesOnly: false }), logger)
}

const addOperation = (historyDatabase: HistoryDatabase, operationId: string): void => {
  historyDatabase.runOnStore((store) => {
    store.addOperationIfMissing({
      operationId,
      startedAt: 1,
      tool: "test",
      member: null,
      app: null,
    })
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

/** Matches the error `rmSync` throws when a path it should remove as a file is a
 *  folder. Node does not export that error's class, so a test cannot build an
 *  equal error, and its fields are compared one by one instead. */
const matchFolderRemovalError = (folderPath: string): unknown => {
  return expect.objectContaining({
    name: "SystemError",
    message: `Path is a directory: rm returned EISDIR (is a directory) ${folderPath}`,
    errno: 21,
    code: "ERR_FS_EISDIR",
    syscall: "rm",
    path: folderPath,
  })
}

describe("history database", () => {
  it("creates the file so that removed rows give their room back", async () => {
    const dbPath = await createDbPath()
    createHistoryDatabase(dbPath, logger)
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

    const historyDatabase = createHistoryDatabase(dbPath, logger)

    expect(countOperations(historyDatabase)).toBe(0)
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
    createHistoryDatabase(dbPath, logger)
    expect(readLayoutOfCopy()).toBe(7)

    writeOtherLayout(8)
    createHistoryDatabase(dbPath, logger)
    expect(readLayoutOfCopy()).toBe(8)
  })

  it("logs which layout a file it sets aside has", async () => {
    const dbPath = await createDbPath()
    const copyPath = dbPath.replace(".db", ".damaged.db")
    const otherLayout = new Database(dbPath)
    otherLayout.pragma("user_version = 7")
    otherLayout.close()
    const error = vi.fn()

    createHistoryDatabase(dbPath, { ...logger, error })

    expect(error).toHaveBeenCalledTimes(1)
    expect(error).toHaveBeenCalledWith(
      "version history could not be read, so it was set aside and a new one started",
      {
        copyPath,
        error: "[Error]: the version history has layout 7, and this version reads layout 1",
      },
    )
  })

  it("closes a file with another layout before it sets the file aside", async () => {
    const dbPath = await createDbPath()
    const otherLayout = new Database(dbPath)
    otherLayout.pragma("user_version = 7")
    otherLayout.close()

    const historyDatabase = createHistoryDatabase(dbPath, logger)
    historyDatabase.runOnStore((store) => store.close(), logger)

    // SQLite removes a database's two side files when its last connection closes
    expect((await readdir(dirname(dbPath))).toSorted()).toEqual([
      "history.damaged.db",
      "history.db",
    ])
  })

  it("sets a database aside that has tables and no layout number, and adds nothing to it", async () => {
    const dbPath = await createDbPath()
    const otherProgram = new Database(dbPath)
    otherProgram.exec("CREATE TABLE bookmarks (url TEXT)")
    otherProgram.close()

    const historyDatabase = createHistoryDatabase(dbPath, logger)

    expect(countOperations(historyDatabase)).toBe(0)
    const copy = new Database(dbPath.replace(".db", ".damaged.db"), { readonly: true })
    onTestFinished(() => {
      copy.close()
    })
    expect(copy.prepare("SELECT name FROM sqlite_schema").pluck().all()).toEqual(["bookmarks"])
  })

  it.each([
    { label: "is no database any more", firstDamagedPage: 1 },
    { label: "has damaged tables", firstDamagedPage: 2 },
  ])("repeats the work on a new file when the open one $label", async ({ firstDamagedPage }) => {
    const dbPath = await createDbPath()
    const historyDatabase = createHistoryDatabase(dbPath, logger)
    addOperation(historyDatabase, "before the damage")
    corruptHistoryDatabase(dbPath, firstDamagedPage)

    addOperation(historyDatabase, "after the damage")

    const operations = historyDatabase.runOnStore(
      (store) => store.listOperations({ limit: 10, notesOnly: false }),
      logger,
    )
    expect(operations.map(({ operationId }) => operationId)).toEqual(["after the damage"])
    expect(existsSync(dbPath.replace(".db", ".damaged.db"))).toBe(true)
  })

  it("moves the files SQLite keeps beside a database out of the way too", async () => {
    const dbPath = await createDbPath()
    const historyDatabase = createHistoryDatabase(dbPath, logger)
    addOperation(historyDatabase, "before the damage")
    // While another program has the database open, closing it here leaves both files
    const otherProgram = new Database(dbPath)
    onTestFinished(() => {
      otherProgram.close()
    })
    otherProgram.prepare("SELECT * FROM operations").all()
    corruptHistoryDatabase(dbPath)

    addOperation(historyDatabase, "after the damage")

    const copyPath = dbPath.replace(".db", ".damaged.db")
    expect(existsSync(`${copyPath}-wal`)).toBe(true)
    expect(existsSync(`${copyPath}-shm`)).toBe(true)
    expect(countOperations(historyDatabase)).toBe(1)
  })

  it("moves no side file out of the way when the damaged database cannot be moved", async () => {
    const dbPath = await createDbPath()
    const historyDatabase = createHistoryDatabase(dbPath, logger)
    addOperation(historyDatabase, "before the damage")
    // While another program has the database open, closing it here leaves both files
    const otherProgram = new Database(dbPath)
    onTestFinished(() => {
      otherProgram.close()
    })
    otherProgram.prepare("SELECT * FROM operations").all()
    corruptHistoryDatabase(dbPath)
    const renameFailure = new Error("EIO: i/o error, rename")
    vi.mocked(renameSync).mockImplementation((oldPath, newPath) => {
      if (String(oldPath) === dbPath) throw renameFailure
      actualFs.renameSync(oldPath, newPath)
    })
    onTestFinished(() => vi.mocked(renameSync).mockRestore())

    expect(() => countOperations(historyDatabase)).toThrow(renameFailure)
    expect((await readdir(dirname(dbPath))).toSorted()).toEqual([
      "history.db",
      "history.db-shm",
      "history.db-wal",
    ])
  })

  it("keeps the text of the change that found the damage", async () => {
    const { dbPath, readEarlierTexts, saveFile, vaultPath, writeOutsideServer } =
      await createTestHistory()
    await writeOutsideServer("Plan.md", "one")
    await saveFile("Plan.md", "two")
    corruptHistoryDatabase(dbPath)

    await saveFile("Plan.md", "three")

    expect(readFileSync(join(vaultPath, "Plan.md"), "utf8")).toBe("three")
    expect(readEarlierTexts("Plan.md")).toEqual(["two"])
  })

  it.each([{ keptShare: 0.3 }, { keptShare: 0.6 }, { keptShare: 0.9 }])(
    "sets a file aside that was cut to $keptShare of its size",
    async ({ keptShare }) => {
      const { dbPath, readEarlierTexts, saveFile, writeOutsideServer } = await createTestHistory()
      // Versions of one long note, so that the next change of the note reads the
      // part that is cut off
      await writeOutsideServer("Plan.md", createPoorlyCompressibleText(3000, 1))
      await saveFile("Plan.md", createPoorlyCompressibleText(3000, 2))
      await saveFile("Plan.md", createPoorlyCompressibleText(3000, 3))
      await saveFile("Plan.md", "newest")
      truncateHistoryDatabase(dbPath, keptShare)

      await saveFile("Plan.md", "newer still")

      expect(readEarlierTexts("Plan.md")).toEqual(["newest"])
      expect(existsSync(dbPath.replace(".db", ".damaged.db"))).toBe(true)
    },
  )

  it("opens the file again after a damaged one could not be set aside", async () => {
    const dbPath = await createDbPath()
    const copyPath = dbPath.replace(".db", ".damaged.db")
    const historyDatabase = createHistoryDatabase(dbPath, logger)
    corruptHistoryDatabase(dbPath)
    // The copy cannot be made while a folder has its name
    await mkdir(copyPath)
    expect(() => countOperations(historyDatabase)).toThrow(matchFolderRemovalError(copyPath))
    await rm(copyPath, { recursive: true })

    addOperation(historyDatabase, "after the obstacle")

    expect(countOperations(historyDatabase)).toBe(1)
    expect(existsSync(copyPath)).toBe(true)
  })

  it("removes the file, its two companions and a damaged copy", async () => {
    const dbPath = await createDbPath()
    writeFileSync(dbPath, "damaged")
    const historyDatabase = createHistoryDatabase(dbPath, logger)
    addOperation(historyDatabase, "last one")
    expect((await readdir(dirname(dbPath))).toSorted()).toEqual([
      "history.damaged.db",
      "history.db",
      "history.db-shm",
      "history.db-wal",
    ])

    historyDatabase.closeAndDeleteFiles()

    expect(await readdir(dirname(dbPath))).toEqual([])
  })

  it.each(["-wal", "-shm"])(
    "finds a damaged copy again when its %s file could not be removed",
    async (suffix) => {
      const dbPath = await createDbPath()
      const copyPath = dbPath.replace(".db", ".damaged.db")
      const historyDatabase = createHistoryDatabase(dbPath, logger)
      writeFileSync(copyPath, "damaged")
      // A folder cannot be removed as a file is
      await mkdir(`${copyPath}${suffix}`)
      expect(() => historyDatabase.removeDamagedCopyWrittenBefore(Number.MAX_SAFE_INTEGER)).toThrow(
        matchFolderRemovalError(`${copyPath}${suffix}`),
      )
      await rm(`${copyPath}${suffix}`, { recursive: true })
      writeFileSync(`${copyPath}${suffix}`, "damaged")

      historyDatabase.removeDamagedCopyWrittenBefore(Number.MAX_SAFE_INTEGER)

      const remainingNames = await readdir(dirname(dbPath))
      expect(remainingNames.filter((name) => name.includes("damaged"))).toEqual([])
    },
  )

  it.skipIf(runsAsRoot)("can remove the files later when a first try failed", async () => {
    const dbPath = await createDbPath()
    const historyDatabase = createHistoryDatabase(dbPath, logger)
    addOperation(historyDatabase, "last one")
    // A folder without write permission keeps its files from being deleted
    chmodSync(dirname(dbPath), 0o555)

    const walPath = `${dbPath}-wal`
    expect(() => historyDatabase.closeAndDeleteFiles()).toThrow(
      Object.assign(new Error(`EACCES, Permission denied: '${walPath}'`), {
        errno: 13,
        code: "EACCES",
        syscall: "rm",
        path: walPath,
      }),
    )
    chmodSync(dirname(dbPath), 0o755)

    expect(countOperations(historyDatabase)).toBe(1)
    historyDatabase.closeAndDeleteFiles()
    expect(await readdir(dirname(dbPath))).toEqual([])
  })

  it("throws an error that is no damage, and keeps the file", async () => {
    const dbPath = await createDbPath()
    const historyDatabase = createHistoryDatabase(dbPath, logger)
    addOperation(historyDatabase, "kept")
    const fullDisk = new Database.SqliteError("database or disk is full", "SQLITE_FULL")

    expect(() => {
      historyDatabase.runOnStore(() => {
        throw fullDisk
      }, logger)
    }).toThrow(fullDisk)
    expect(countOperations(historyDatabase)).toBe(1)
  })
})
