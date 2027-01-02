import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import {
  existsSync,
  mkdirSync,
  readFileSync,
  rmdirSync,
  statSync,
  utimesSync,
  writeFileSync,
} from "node:fs"
import { writeFile } from "node:fs/promises"
import { join } from "node:path"
import Database from "better-sqlite3"
import { DateTime } from "luxon"
import { logger } from "../../../../../logger.js"
import { historyRetention } from "../history-retention.js"
import { createVersionHistory } from "../../factory/version-history-factory.js"
import type { VersionHistory } from "../../contract/version-history-contract.js"
import { createTestHistory } from "../../__tests__/helpers/create-test-history.js"
import { createPoorlyCompressibleText } from "../../__tests__/helpers/create-poorly-compressible-text.js"
import { corruptHistoryDatabase } from "../../__tests__/helpers/corrupt-history-database.js"

const setClock = (isoTime: string): void => {
  vi.setSystemTime(DateTime.fromISO(isoTime).toJSDate())
}

const listTools = (history: VersionHistory): string[] => {
  const { operations } = history.listRecentOperations({ limit: 100, notesOnly: false }, logger)
  return operations.map(({ tool }) => tool)
}

/** The texts in the file, those that no version leads to included. */
const countStoredTexts = (dbPath: string): unknown => {
  const db = new Database(dbPath, { readonly: true })
  try {
    return db.prepare("SELECT COUNT(*) FROM texts").pluck().get()
  } finally {
    db.close()
  }
}

const RETENTION_LOG_LINE = "version history retention complete"

/** Runs one retention pass and waits for the line it ends with. */
const runRetentionPass = async (history: VersionHistory): Promise<void> => {
  const info = vi.fn()
  history.startRetentionSchedule({ ...logger, info })
  await vi.waitFor(() => {
    expect(info).toHaveBeenCalledWith(RETENTION_LOG_LINE, expect.anything())
  })
}

describe("history retention", () => {
  beforeEach(() => {
    vi.useFakeTimers({ toFake: ["Date"] })
    setClock("2026-01-01T12:00:00Z")
  })
  afterEach(() => {
    vi.useRealTimers()
  })

  it("removes operations older than the retention time with all their changes", async () => {
    const { history, readEarlierTexts, saveFile, startCall, writeOutsideServer } =
      await createTestHistory({
        retentionDays: 7,
      })
    await writeOutsideServer("A.md", "a")
    await writeOutsideServer("B.md", "b")
    const oldCall = startCall("old rename")
    await saveFile("A.md", "a2", oldCall)
    await saveFile("B.md", "b2", oldCall)
    setClock("2026-01-01T12:00:01Z")
    await saveFile("A.md", "a3", startCall("kept edit"))

    setClock("2026-01-08T12:00:01Z")
    await runRetentionPass(history)

    expect(listTools(history)).toEqual(["kept edit"])
    expect(readEarlierTexts("A.md")).toEqual(["a2"])
    expect(readEarlierTexts("B.md")).toEqual([])
  })

  it("keeps a whole text while a kept difference needs it, and removes it with the last one", async () => {
    const { dbPath, history, readEarlierTexts, saveFile, writeOutsideServer } =
      await createTestHistory()
    const text = createPoorlyCompressibleText(500)
    await writeOutsideServer("Plan.md", text)
    await saveFile("Plan.md", `${text}\n1`)
    setClock("2026-01-02T11:00:00Z")
    await saveFile("Plan.md", `${text}\n2`)

    setClock("2026-02-01T00:00:00Z")
    await runRetentionPass(history)
    expect(readEarlierTexts("Plan.md")).toEqual([`${text}\n1`])

    setClock("2026-02-02T00:00:00Z")
    await runRetentionPass(history)
    expect(readEarlierTexts("Plan.md")).toEqual([])
    expect(countStoredTexts(dbPath)).toBe(0)
  })

  it("leaves a removed text in none of the files", async () => {
    const { dbPath, history, saveFile, writeOutsideServer } = await createTestHistory()
    // Too short to compress, so it stands in the file as it is
    const secret = "k9-plover-52"
    await writeOutsideServer("Plan.md", secret)
    await saveFile("Plan.md", "removed")
    const filesHoldSecret = (): boolean => {
      return [dbPath, `${dbPath}-wal`].some((path) => readFileSync(path).includes(secret))
    }
    expect(filesHoldSecret()).toBe(true)

    setClock("2026-02-15T12:00:00Z")
    await runRetentionPass(history)

    expect(filesHoldSecret()).toBe(false)
  })

  it("removes the oldest operations once the file is over its limit, and returns the room", async () => {
    const maxBytes = 1_000_000
    const { dbPath, history, saveFile, startCall } = await createTestHistory({ maxBytes })
    // Every text differs from the one before, so each is stored whole
    for (const index of Array.from({ length: 40 }).keys()) {
      setClock(`2026-01-01T12:00:${String(index).padStart(2, "0")}Z`)
      await saveFile(
        "Plan.md",
        createPoorlyCompressibleText(8_000, index + 1),
        startCall(`edit ${index}`),
      )
    }

    const keptTools = listTools(history)
    expect(keptTools.at(0)).toBe("edit 39")
    expect(keptTools.length).toBeGreaterThan(3)
    expect(keptTools.length).toBeLessThan(20)
    await runRetentionPass(history)
    expect(statSync(dbPath).size).toBeLessThanOrEqual(maxBytes)
  })

  it("removes the oldest operations at the next retention pass after the limit was lowered", async () => {
    const { dbPath, saveFile, startCall, vaultPath } = await createTestHistory()
    for (const index of Array.from({ length: 6 }).keys()) {
      setClock(`2026-01-01T12:00:0${index}Z`)
      await saveFile(
        "Plan.md",
        createPoorlyCompressibleText(8_000, index + 1),
        startCall(`edit ${index}`),
      )
    }
    // Room for three of the five texts, which take about 110 KB each
    const maxBytes = 420_000
    const reopened = createVersionHistory(
      { vaultPath, dbPath, retentionDays: 30, maxBytes },
      logger,
    )

    await runRetentionPass(reopened)

    expect(listTools(reopened)).toEqual(["edit 5", "edit 4", "edit 3"])
    expect(statSync(dbPath).size).toBeLessThanOrEqual(maxBytes)
  })

  it("removes 100 operations at most with one change, and the rest in a retention pass of its own", async () => {
    const { dbPath, saveFile, startCall, vaultPath } = await createTestHistory()
    for (const index of Array.from({ length: 120 }).keys()) {
      await saveFile(`Note ${index}.md`, "text", startCall(`create ${index}`))
    }
    const reopened = createVersionHistory(
      { vaultPath, dbPath, retentionDays: 30, maxBytes: 1 },
      logger,
    )
    const fullPath = join(vaultPath, "New.md")
    const recorder = reopened.startRecorder({ tool: "next", member: undefined, app: undefined })
    const info = vi.fn()

    await recorder.recordChange(
      {
        change: { kind: "saved", fullPath, content: "text" },
        applyChange: () => writeFile(fullPath, "text"),
      },
      { ...logger, info },
    )

    await vi.waitFor(() => expect(listTools(reopened)).toEqual(["next"]))
    await vi.waitFor(() => {
      expect(info).toHaveBeenCalledWith(RETENTION_LOG_LINE, {
        retentionDays: 30,
        removedOperations: 20,
      })
    })
  })

  it("keeps the newest operation until it expires, however large its texts are", async () => {
    const { history, readEarlierTexts, saveFile, startCall, writeOutsideServer } =
      await createTestHistory({
        maxBytes: 1,
      })
    await writeOutsideServer("Plan.md", "first")
    await saveFile("Plan.md", "second", startCall("newest edit"))

    await runRetentionPass(history)
    expect(readEarlierTexts("Plan.md")).toEqual(["first"])

    setClock("2026-02-15T12:00:00Z")
    await runRetentionPass(history)
    expect(listTools(history)).toEqual([])
  })

  it("keeps the last change when the call that made it started before another one", async () => {
    const { history, readEarlierTexts, saveFile, startCall, writeOutsideServer } =
      await createTestHistory({
        maxBytes: 1,
      })
    await writeOutsideServer("Plan.md", "first")
    const longCall = startCall("long call")
    setClock("2026-01-01T12:00:01Z")
    await saveFile("Other.md", "text", startCall("short call"))
    await saveFile("Plan.md", "second", longCall)

    await runRetentionPass(history)

    expect(readEarlierTexts("Plan.md")).toEqual(["first"])
  })

  it("counts an operation on a file that is no note as the newest too", async () => {
    const { history, saveFile, startCall } = await createTestHistory({ maxBytes: 1 })
    await saveFile("board.canvas", "{}", startCall("canvas edit"))

    await runRetentionPass(history)

    expect(listTools(history)).toEqual(["canvas edit"])
  })

  it("removes one operation at a time, so that a request can run in between", async () => {
    const { history, saveFile, startCall } = await createTestHistory()
    for (const tool of ["first", "second", "third"]) {
      await saveFile(`${tool}.md`, "text", startCall(tool))
    }
    setClock("2026-02-15T12:00:00Z")

    history.startRetentionSchedule(logger)

    // Nothing was awaited yet, so this is what the first turn removed
    expect(listTools(history)).toEqual(["third", "second"])
    await vi.waitFor(() => expect(listTools(history)).toEqual([]))
  })

  it("never removes the operation it is recording, whatever the limit", async () => {
    const { history, readEarlierTexts, saveFile, startCall, writeOutsideServer } =
      await createTestHistory({
        maxBytes: 1,
      })
    await writeOutsideServer("A.md", "a")
    await writeOutsideServer("B.md", "b")
    await saveFile("A.md", "a2", startCall("earlier edit"))
    const recorder = startCall("tag rename")
    await saveFile("A.md", "a3", recorder)
    await saveFile("B.md", "b2", recorder)

    expect(listTools(history)).toEqual(["tag rename"])
    expect(readEarlierTexts("A.md")).toEqual(["a2"])
    expect(readEarlierTexts("B.md")).toEqual(["b"])
  })

  it("runs again a day later", async () => {
    vi.useFakeTimers({ toFake: ["Date", "setTimeout"] })
    setClock("2026-01-01T12:00:00Z")
    const { history, saveFile, startCall } = await createTestHistory()
    await saveFile("Plan.md", "text", startCall("old edit"))
    const info = vi.fn()
    history.startRetentionSchedule({ ...logger, info })
    await vi.waitFor(() => expect(vi.getTimerCount()).toBe(1))
    expect(listTools(history)).toEqual(["old edit"])

    setClock("2026-02-15T12:00:00Z")
    await vi.advanceTimersByTimeAsync(24 * 60 * 60 * 1000)
    await vi.waitFor(() => expect(info).toHaveBeenCalledTimes(2))

    expect(listTools(history)).toEqual([])
  })

  it("logs a pass that failed, and tries again a day later", async () => {
    vi.useFakeTimers({ toFake: ["Date", "setTimeout"] })
    setClock("2026-01-01T12:00:00Z")
    const { dbPath, history } = await createTestHistory()
    const copyPath = dbPath.replace(".db", ".damaged.db")
    const error = vi.fn()
    const info = vi.fn()
    // A damaged file cannot be set aside while a folder has the copy's name
    corruptHistoryDatabase(dbPath)
    mkdirSync(copyPath)

    history.startRetentionSchedule({ ...logger, error, info })
    await vi.waitFor(() => expect(vi.getTimerCount()).toBe(1))
    expect(error).toHaveBeenCalledTimes(1)
    expect(error).toHaveBeenCalledWith("version history retention failed", {
      error: `[SystemError]: Path is a directory: rm returned EISDIR (is a directory) ${copyPath}`,
    })
    expect(info).not.toHaveBeenCalled()

    rmdirSync(copyPath)
    await vi.advanceTimersByTimeAsync(24 * 60 * 60 * 1000)
    await vi.waitFor(() => expect(info).toHaveBeenCalledWith(RETENTION_LOG_LINE, expect.anything()))
  })

  it("removes a damaged copy once it is older than the retention time", async () => {
    const { dbPath, history } = await createTestHistory()
    const copyPath = dbPath.replace(".db", ".damaged.db")
    writeFileSync(copyPath, "damaged")
    writeFileSync(`${copyPath}-wal`, "damaged")
    const writtenAt = DateTime.fromISO("2026-01-01T12:00:00Z").toJSDate()
    utimesSync(copyPath, writtenAt, writtenAt)

    setClock("2026-01-31T11:59:59Z")
    await runRetentionPass(history)
    expect(existsSync(copyPath)).toBe(true)

    setClock("2026-01-31T12:00:01Z")
    await runRetentionPass(history)
    expect(existsSync(copyPath)).toBe(false)
    expect(existsSync(`${copyPath}-wal`)).toBe(false)
  })
})

describe("createRetentionRunner", () => {
  it("starts no second pass while one runs, and starts one again afterwards", async () => {
    const firstRun = Promise.withResolvers<{ needsNextRun: boolean }>()
    const runPass = vi.fn(() => firstRun.promise)
    const runRetention = historyRetention.createRetentionRunner(runPass)

    const firstStart = runRetention(logger)
    expect(await runRetention(logger)).toEqual({ needsNextRun: true })
    expect(runPass).toHaveBeenCalledTimes(1)

    firstRun.resolve({ needsNextRun: false })
    expect(await firstStart).toEqual({ needsNextRun: false })
    await runRetention(logger)
    expect(runPass).toHaveBeenCalledTimes(2)
  })

  it("logs a pass that failed, and starts one again afterwards", async () => {
    const error = vi.fn()
    const runPass = vi.fn(() => Promise.reject(new Error("database or disk is full")))
    const runRetention = historyRetention.createRetentionRunner(runPass)

    expect(await runRetention({ ...logger, error })).toEqual({ needsNextRun: true })
    expect(await runRetention({ ...logger, error })).toEqual({ needsNextRun: true })

    expect(runPass).toHaveBeenCalledTimes(2)
    expect(error).toHaveBeenCalledTimes(2)
    expect(error).toHaveBeenLastCalledWith("version history retention failed", {
      error: "[Error]: database or disk is full",
    })
  })
})
