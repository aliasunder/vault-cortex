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
import { logger } from "../../../../logger.js"
import { createVersionHistory } from "../version-history.js"
import type { VersionHistory } from "../version-history.js"
import { createTestHistory } from "./helpers/create-test-history.js"
import { createVariedText } from "./helpers/create-varied-text.js"
import { damageFile } from "./helpers/damage-file.js"

const setClock = (isoTime: string): void => {
  vi.setSystemTime(DateTime.fromISO(isoTime).toJSDate())
}

const listTools = (history: VersionHistory): string[] => {
  const { operations } = history.listOperations({ limit: 100, notesOnly: false }, logger)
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

const EXPIRY_LOG_LINE = "version history expiry complete"

/** Runs one expiry and waits for the line it ends with. */
const runExpiry = async (history: VersionHistory): Promise<void> => {
  const info = vi.fn()
  history.startExpirySchedule({ ...logger, info })
  await vi.waitFor(() => {
    expect(info).toHaveBeenCalledWith(EXPIRY_LOG_LINE, expect.anything())
  })
}

describe("version history expiry", () => {
  beforeEach(() => {
    vi.useFakeTimers({ toFake: ["Date"] })
    setClock("2026-01-01T12:00:00Z")
  })
  afterEach(() => {
    vi.useRealTimers()
  })

  it("removes operations older than the retention time with all their changes", async () => {
    const { history, readEarlierTexts, save, startCall, writeOutside } = await createTestHistory({
      retentionDays: 7,
    })
    await writeOutside("A.md", "a")
    await writeOutside("B.md", "b")
    const oldCall = startCall("old rename")
    await save("A.md", "a2", oldCall)
    await save("B.md", "b2", oldCall)
    setClock("2026-01-01T12:00:01Z")
    await save("A.md", "a3", startCall("kept edit"))

    setClock("2026-01-08T12:00:01Z")
    await runExpiry(history)

    expect(listTools(history)).toEqual(["kept edit"])
    expect(readEarlierTexts("A.md")).toEqual(["a2"])
    expect(readEarlierTexts("B.md")).toEqual([])
  })

  it("keeps a whole text while a kept difference needs it, and removes it with the last one", async () => {
    const { dbPath, history, readEarlierTexts, save, writeOutside } = await createTestHistory()
    const text = createVariedText(500)
    await writeOutside("Plan.md", text)
    await save("Plan.md", `${text}\n1`)
    setClock("2026-01-02T11:00:00Z")
    await save("Plan.md", `${text}\n2`)

    setClock("2026-02-01T00:00:00Z")
    await runExpiry(history)
    expect(readEarlierTexts("Plan.md")).toEqual([`${text}\n1`])

    setClock("2026-02-02T00:00:00Z")
    await runExpiry(history)
    expect(readEarlierTexts("Plan.md")).toEqual([])
    expect(countStoredTexts(dbPath)).toBe(0)
  })

  it("leaves a removed text in none of the files", async () => {
    const { dbPath, history, save, writeOutside } = await createTestHistory()
    // Too short to compress, so it stands in the file as it is
    const secret = "k9-plover-52"
    await writeOutside("Plan.md", secret)
    await save("Plan.md", "removed")
    const filesHoldSecret = (): boolean => {
      return [dbPath, `${dbPath}-wal`].some((path) => readFileSync(path).includes(secret))
    }
    expect(filesHoldSecret()).toBe(true)

    setClock("2026-02-15T12:00:00Z")
    await runExpiry(history)

    expect(filesHoldSecret()).toBe(false)
  })

  it("removes the oldest operations once the file is over its limit, and returns the room", async () => {
    const maxBytes = 1_000_000
    const { dbPath, history, save, startCall } = await createTestHistory({ maxBytes })
    // Every text differs from the one before, so each is stored whole
    for (const index of Array.from({ length: 40 }).keys()) {
      setClock(`2026-01-01T12:00:${String(index).padStart(2, "0")}Z`)
      await save("Plan.md", createVariedText(8_000, index + 1), startCall(`edit ${index}`))
    }

    const keptTools = listTools(history)
    expect(keptTools.at(0)).toBe("edit 39")
    expect(keptTools.length).toBeGreaterThan(3)
    expect(keptTools.length).toBeLessThan(20)
    await runExpiry(history)
    expect(statSync(dbPath).size).toBeLessThanOrEqual(maxBytes)
  })

  it("removes the oldest operations at the next expiry after the limit was lowered", async () => {
    const { dbPath, save, startCall, vaultPath } = await createTestHistory()
    for (const index of Array.from({ length: 6 }).keys()) {
      setClock(`2026-01-01T12:00:0${index}Z`)
      await save("Plan.md", createVariedText(8_000, index + 1), startCall(`edit ${index}`))
    }
    // Room for three of the five texts, which take about 110 KB each
    const maxBytes = 420_000
    const reopened = createVersionHistory(
      { vaultPath, dbPath, enabled: true, retentionDays: 30, maxBytes },
      logger,
    )

    await runExpiry(reopened)

    expect(listTools(reopened)).toEqual(["edit 5", "edit 4", "edit 3"])
    expect(statSync(dbPath).size).toBeLessThanOrEqual(maxBytes)
  })

  it("leaves most of a backlog to the expiry when the limit was lowered a lot", async () => {
    const { dbPath, save, startCall, vaultPath } = await createTestHistory()
    for (const index of Array.from({ length: 120 }).keys()) {
      await save(`Note ${index}.md`, "text", startCall(`create ${index}`))
    }
    const reopened = createVersionHistory(
      { vaultPath, dbPath, enabled: true, retentionDays: 30, maxBytes: 1 },
      logger,
    )
    const fullPath = join(vaultPath, "New.md")
    const recorder = reopened.startRecorder({ tool: "next", member: undefined, app: undefined })

    await recorder.recordChange(
      {
        change: { kind: "saved", fullPath, content: "text" },
        applyChange: () => writeFile(fullPath, "text"),
      },
      logger,
    )

    // One change removes 100 operations at most
    expect(listTools(reopened)).toHaveLength(21)
    expect(listTools(reopened).slice(0, 2)).toEqual(["next", "create 119"])
    await runExpiry(reopened)
    expect(listTools(reopened)).toEqual([])
  })

  it("never removes the operation it is recording, whatever the limit", async () => {
    const { history, readEarlierTexts, save, startCall, writeOutside } = await createTestHistory({
      maxBytes: 1,
    })
    await writeOutside("A.md", "a")
    await writeOutside("B.md", "b")
    await save("A.md", "a2", startCall("earlier edit"))
    const recorder = startCall("tag rename")
    await save("A.md", "a3", recorder)
    await save("B.md", "b2", recorder)

    expect(listTools(history)).toEqual(["tag rename"])
    expect(readEarlierTexts("A.md")).toEqual(["a2"])
    expect(readEarlierTexts("B.md")).toEqual(["b"])
  })

  it("runs again a day later", async () => {
    vi.useFakeTimers({ toFake: ["Date", "setTimeout"] })
    setClock("2026-01-01T12:00:00Z")
    const { history, save, startCall } = await createTestHistory()
    await save("Plan.md", "text", startCall("old edit"))
    const info = vi.fn()
    history.startExpirySchedule({ ...logger, info })
    await vi.waitFor(() => expect(vi.getTimerCount()).toBe(1))
    expect(listTools(history)).toEqual(["old edit"])

    setClock("2026-02-15T12:00:00Z")
    await vi.advanceTimersByTimeAsync(24 * 60 * 60 * 1000)
    await vi.waitFor(() => expect(info).toHaveBeenCalledTimes(2))

    expect(listTools(history)).toEqual([])
  })

  it("logs an expiry that failed, and tries again a day later", async () => {
    vi.useFakeTimers({ toFake: ["Date", "setTimeout"] })
    setClock("2026-01-01T12:00:00Z")
    const { dbPath, history } = await createTestHistory()
    const copyPath = dbPath.replace(".db", ".damaged.db")
    const error = vi.fn()
    const info = vi.fn()
    // A damaged file cannot be set aside while a folder has the copy's name
    damageFile(dbPath)
    mkdirSync(copyPath)

    history.startExpirySchedule({ ...logger, error, info })
    await vi.waitFor(() => expect(vi.getTimerCount()).toBe(1))
    expect(error).toHaveBeenCalledTimes(1)
    expect(error).toHaveBeenCalledWith("version history expiry failed", {
      error: expect.stringContaining("Path is a directory"),
    })
    expect(info).not.toHaveBeenCalled()

    rmdirSync(copyPath)
    await vi.advanceTimersByTimeAsync(24 * 60 * 60 * 1000)
    await vi.waitFor(() => expect(info).toHaveBeenCalledWith(EXPIRY_LOG_LINE, expect.anything()))
  })

  it("removes a damaged copy once it is older than the retention time", async () => {
    const { dbPath, history } = await createTestHistory()
    const copyPath = dbPath.replace(".db", ".damaged.db")
    writeFileSync(copyPath, "damaged")
    writeFileSync(`${copyPath}-wal`, "damaged")
    const writtenAt = DateTime.fromISO("2026-01-01T12:00:00Z").toJSDate()
    utimesSync(copyPath, writtenAt, writtenAt)

    setClock("2026-01-31T11:59:59Z")
    await runExpiry(history)
    expect(existsSync(copyPath)).toBe(true)

    setClock("2026-01-31T12:00:01Z")
    await runExpiry(history)
    expect(existsSync(copyPath)).toBe(false)
    expect(existsSync(`${copyPath}-wal`)).toBe(false)
  })

  it("expires a history that was switched off, and removes the file when it is empty", async () => {
    const { dbPath, save, vaultPath } = await createTestHistory()
    await save("Plan.md", "text")
    const switchOff = (): VersionHistory => {
      return createVersionHistory(
        { vaultPath, dbPath, enabled: false, retentionDays: 30, maxBytes: 500_000_000 },
        logger,
      )
    }

    setClock("2026-01-30T12:00:00Z")
    await runExpiry(switchOff())
    expect(existsSync(dbPath)).toBe(true)

    setClock("2026-01-31T12:00:01Z")
    switchOff().startExpirySchedule(logger)
    await vi.waitFor(() => expect(existsSync(dbPath)).toBe(false))
    expect(existsSync(`${dbPath}-wal`)).toBe(false)
  })

  it("removes a damaged copy that is left alone when the history is switched off", async () => {
    const { dbPath, vaultPath } = await createTestHistory({ enabled: false })
    const copyPath = dbPath.replace(".db", ".damaged.db")
    writeFileSync(copyPath, "a text somebody removed on purpose")

    const history = createVersionHistory(
      { vaultPath, dbPath, enabled: false, retentionDays: 30, maxBytes: 500_000_000 },
      logger,
    )
    history.startExpirySchedule(logger)

    await vi.waitFor(() => expect(existsSync(copyPath)).toBe(false))
    expect(existsSync(dbPath)).toBe(false)
  })
})
