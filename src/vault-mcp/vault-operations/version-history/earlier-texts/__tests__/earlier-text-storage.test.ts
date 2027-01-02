import { afterEach, beforeEach, describe, expect, it, onTestFinished, vi } from "vitest"
import { mkdtemp, rm } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import Database from "better-sqlite3"
import { DateTime } from "luxon"
import { logger } from "../../../../../logger.js"
import { createTestHistory } from "../../__tests__/helpers/create-test-history.js"
import { createPoorlyCompressibleText } from "../../__tests__/helpers/create-poorly-compressible-text.js"
import { createVersionsStore } from "../../db/versions-store.js"
import { earlierTextStorage } from "../earlier-text-storage.js"

type StoredTextRow = { base_id: number | null; stored_bytes: number }

/** How each text is stored, oldest first. */
const readTextRows = (dbPath: string): StoredTextRow[] => {
  const db = new Database(dbPath, { readonly: true })
  try {
    return db
      .prepare<[], StoredTextRow>(
        "SELECT base_id, length(data) AS stored_bytes FROM texts ORDER BY text_id",
      )
      .all()
  } finally {
    db.close()
  }
}

const listBaseIds = (dbPath: string): (number | null)[] => {
  return readTextRows(dbPath).map((row) => row.base_id)
}

describe("earlier text storage", () => {
  beforeEach(() => {
    vi.useFakeTimers({ toFake: ["Date"], now: DateTime.fromISO("2026-01-10T12:00:00Z").toJSDate() })
  })
  afterEach(() => {
    vi.useRealTimers()
  })

  it("stores later texts of a note as differences to the first", async () => {
    const { dbPath, readEarlierTexts, saveFile, writeOutsideServer } = await createTestHistory()
    const text = createPoorlyCompressibleText(500)
    const versions = Array.from({ length: 6 }, (_, index) => `${text}\nline ${index}`)
    await writeOutsideServer("Plan.md", versions[0] ?? "")
    for (const version of versions.slice(1)) await saveFile("Plan.md", version)

    const rows = readTextRows(dbPath)
    expect(rows.map((row) => row.base_id)).toEqual([null, 1, 1, 1, 1])
    expect(Math.max(...rows.slice(1).map((row) => row.stored_bytes))).toBeLessThan(200)
    expect(readEarlierTexts("Plan.md")).toEqual(versions.slice(0, 5).toReversed())
  })

  it("starts with a new whole text 24 hours after the last one", async () => {
    const { dbPath, saveFile, writeOutsideServer } = await createTestHistory()
    const text = createPoorlyCompressibleText(500)
    await writeOutsideServer("Plan.md", text)
    await saveFile("Plan.md", `${text}\n1`)
    vi.setSystemTime(DateTime.fromISO("2026-01-11T11:59:59Z").toJSDate())
    await saveFile("Plan.md", `${text}\n2`)
    vi.setSystemTime(DateTime.fromISO("2026-01-11T12:00:00Z").toJSDate())
    await saveFile("Plan.md", `${text}\n3`)
    await saveFile("Plan.md", `${text}\n4`)

    expect(listBaseIds(dbPath)).toEqual([null, 1, null, 3])
  })

  it("takes the text from after a rewrite as the new base", async () => {
    const { dbPath, readEarlierTexts, saveFile, writeOutsideServer } = await createTestHistory()
    const oldText = createPoorlyCompressibleText(500, 1)
    const newText = createPoorlyCompressibleText(500, 99)
    await writeOutsideServer("Plan.md", oldText)
    await saveFile("Plan.md", newText)
    await saveFile("Plan.md", `${newText}\n1`)
    await saveFile("Plan.md", `${newText}\n2`)

    const rows = readTextRows(dbPath)
    expect(rows.map((row) => row.base_id)).toEqual([null, null, 2])
    expect(rows[2]?.stored_bytes).toBeLessThan(200)
    expect(readEarlierTexts("Plan.md")).toEqual([`${newText}\n1`, newText, oldText])
  })

  it("stores a small difference when a large text gets one new line at its start", async () => {
    const { dbPath, readEarlierTexts, saveFile, writeOutsideServer } = await createTestHistory()
    const baseText = createPoorlyCompressibleText(160_000)
    const editedText = `one new line\n${baseText}`
    await writeOutsideServer("Large.md", baseText)
    await saveFile("Large.md", editedText)
    await saveFile("Large.md", "short")

    const [, difference] = readTextRows(dbPath)
    // The base text is longer than zstd's default window and its default tables
    // reach. With either default, the difference is too large to be stored as one.
    expect(baseText.length).toBeGreaterThan(3_000_000)
    expect(difference?.base_id).toBe(1)
    expect(difference?.stored_bytes).toBeLessThan(2_000)
    expect(readEarlierTexts("Large.md")).toEqual([editedText, baseText])
  })

  it("keeps 25 small edits of a 1.5 MB note in under 100 KB beside the whole text", async () => {
    const { dbPath, saveFile, writeOutsideServer } = await createTestHistory()
    const lines = createPoorlyCompressibleText(80_000).split("\n")
    await writeOutsideServer("Large.md", lines.join("\n"))
    for (const index of Array.from({ length: 25 }).keys()) {
      lines.splice((index * 2_971) % lines.length, 0, `a new line ${index}`)
      await saveFile("Large.md", lines.join("\n"))
    }

    const [wholeText, ...differences] = readTextRows(dbPath)
    const differenceBytes = differences.reduce((sum, row) => sum + row.stored_bytes, 0)
    expect(wholeText?.stored_bytes).toBeGreaterThan(500_000)
    expect(differences).toHaveLength(24)
    expect(differenceBytes).toBeLessThan(100_000)
    // 25 saves of a 1.5 MB text take several seconds on a busy machine
  }, 30_000)

  it("reads back an empty text, and a text stored as its difference to the empty one", async () => {
    const { dbPath, readEarlierTexts, saveFile, writeOutsideServer } = await createTestHistory()
    // It repeats, so that its difference is small even to a base it shares nothing with
    const taskList = "- [ ] task\n".repeat(100)
    await writeOutsideServer("TASKS.md", "")
    await saveFile("TASKS.md", taskList)
    await saveFile("TASKS.md", "short")

    expect(listBaseIds(dbPath)).toEqual([null, 1])
    expect(readEarlierTexts("TASKS.md")).toEqual([taskList, ""])
  })

  it("stores a text whole when the base cannot be read", async () => {
    const { dbPath, readEarlierTexts, saveFile, writeOutsideServer } = await createTestHistory()
    const text = createPoorlyCompressibleText(500)
    await writeOutsideServer("Plan.md", text)
    await saveFile("Plan.md", `${text}\n1`)
    const db = new Database(dbPath)
    db.prepare("UPDATE texts SET data = ?").run(Buffer.from("no zstd data"))
    db.close()
    const warn = vi.spyOn(logger, "warn")
    onTestFinished(() => warn.mockRestore())

    await saveFile("Plan.md", `${text}\n2`)

    expect(listBaseIds(dbPath)).toEqual([null, null])
    expect(warn).toHaveBeenCalledTimes(1)
    expect(warn).toHaveBeenCalledWith(
      "a kept text could not serve as a base, so the next one is stored whole",
      { path: "Plan.md", error: "[Error]: Unknown frame descriptor" },
    )
    // The damaged text itself is lost
    expect(() => readEarlierTexts("Plan.md")).toThrow(
      new Error(
        "EIO: the server could not read its version history; ask the server's operator to read the server log",
      ),
    )
  })

  it("stores a text whole when zstd refuses the base as a dictionary", async () => {
    const { dbPath, history, saveFile, writeOutsideServer } = await createTestHistory()
    // A dictionary in zstd's own format starts with these four bytes, so zstd
    // reads this note as a damaged one
    // (https://github.com/facebook/zstd/blob/dev/doc/zstd_compression_format.md#dictionary-format)
    const baseBytes = Buffer.concat([
      Buffer.from([0x37, 0xa4, 0x30, 0xec]),
      Buffer.from(createPoorlyCompressibleText(500)),
    ])
    const editedBytes = Buffer.concat([baseBytes, Buffer.from("\n1")])
    await writeOutsideServer("Plan.md", baseBytes)
    await saveFile("Plan.md", editedBytes)
    const warn = vi.spyOn(logger, "warn")
    onTestFinished(() => warn.mockRestore())

    await saveFile("Plan.md", "short")

    expect(listBaseIds(dbPath)).toEqual([null, null])
    expect(warn).toHaveBeenCalledTimes(1)
    expect(warn).toHaveBeenCalledWith(
      "a kept text could not serve as a base, so the next one is stored whole",
      { path: "Plan.md", error: "[Error]: Dictionary is corrupted" },
    )
    const storedBytes = history.listFileVersions("Plan.md", logger).map(({ earlierText }) => {
      return earlierText ? history.readEarlierText(earlierText.textId, logger) : null
    })
    expect(storedBytes).toEqual([editedBytes, baseBytes])
  })

  it("says why a text cannot be read when it, or the text it differs from, is gone", async () => {
    const folderPath = await mkdtemp(join(tmpdir(), "earlier-text-storage-"))
    onTestFinished(() => rm(folderPath, { recursive: true, force: true }))
    const store = createVersionsStore(join(folderPath, "history.db"))
    onTestFinished(() => store.close())

    const { textId } = earlierTextStorage.storeEarlierText(
      { store, path: "Plan.md", bytes: Buffer.from("text"), now: 0 },
      logger,
    )

    expect(earlierTextStorage.readEarlierText(store, textId).toString()).toBe("text")
    expect(() => earlierTextStorage.readEarlierText(store, textId + 1)).toThrow(
      new Error("the earlier text is no longer kept"),
    )
    const { textId: orphanedTextId } = store.addText({
      baseId: textId + 100,
      storedAt: 0,
      byteLength: 4,
      data: Buffer.from("text"),
    })
    expect(() => earlierTextStorage.readEarlierText(store, orphanedTextId)).toThrow(
      new Error("the earlier text cannot be read, because the text it differs from is missing"),
    )
  })
})
