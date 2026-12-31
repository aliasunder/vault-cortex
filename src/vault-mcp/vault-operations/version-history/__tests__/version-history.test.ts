import { describe, expect, it, onTestFinished, vi } from "vitest"
import { existsSync } from "node:fs"
import { mkdir, readFile, writeFile } from "node:fs/promises"
import { join } from "node:path"
import Database from "better-sqlite3"
import { logger } from "../../../../logger.js"
import { unrecordedChanges } from "../change-recorder.js"
import { createVersionHistory } from "../version-history.js"
import { createTestHistory } from "./helpers/create-test-history.js"

describe("version history", () => {
  it("lists a note's versions newest first, each with the text from before it", async () => {
    const { readEarlierTexts, save, writeOutside } = await createTestHistory()
    await writeOutside("Plan.md", "one")

    await save("Plan.md", "two")
    await save("Plan.md", "three")
    await save("Other.md", "not this note")

    expect(readEarlierTexts("Plan.md")).toEqual(["two", "one"])
  })

  it("keeps a moved note's history, and shows the move at the old path", async () => {
    const { history, moveFile, readEarlierTexts, save, writeOutside } = await createTestHistory()
    await writeOutside("Draft.md", "one")
    await save("Draft.md", "two")
    await moveFile({ oldPath: "Draft.md", newPath: "Final.md" })
    await save("Final.md", "three")
    // Another note takes the old path, and is no part of the moved note's history
    await save("Draft.md", "unrelated")

    expect(readEarlierTexts("Final.md")).toEqual(["two", "two", "one"])
    expect(history.listVersions("Draft.md", logger).map(({ change }) => change)).toEqual([
      "created",
      "moved",
      "edited",
    ])
  })

  it("ends for a note that was moved in a circle", async () => {
    const { history, moveFile, writeOutside } = await createTestHistory()
    await writeOutside("A.md", "text")
    await moveFile({ oldPath: "A.md", newPath: "B.md" })
    await moveFile({ oldPath: "B.md", newPath: "A.md" })
    await moveFile({ oldPath: "A.md", newPath: "B.md" })

    const paths = history.listVersions("B.md", logger).map(({ path }) => path)

    expect(paths).toEqual(["A.md", "B.md", "A.md"])
  })

  it("shows an operation that changed a note twice as one change, with the first text", async () => {
    const { history, moveFile, readEarlierTexts, save, startCall, writeOutside } =
      await createTestHistory()
    await writeOutside("plan.md", "[[plan]]")
    const recorder = startCall("vault_move_note")

    // A letter-case rename: the note's name changes, then its link to itself
    await moveFile({ oldPath: "plan.md", newPath: "Plan.md" }, recorder)
    await save("Plan.md", "[[Plan]]", recorder)

    expect(readEarlierTexts("Plan.md")).toEqual(["[[plan]]"])
    const { operations } = history.listOperations({ limit: 20, notesOnly: false }, logger)
    expect(operations.map(({ fileCount, firstPaths }) => ({ fileCount, firstPaths }))).toEqual([
      { fileCount: 1, firstPaths: ["Plan.md"] },
    ])
    const files = history.listOperationFiles(operations[0]?.operationId ?? "", logger)
    expect(files.map(({ change, path }) => ({ change, path }))).toEqual([
      { change: "moved", path: "plan.md" },
    ])
  })

  it("prefers the path's own change when one operation changed two notes that shared it later", async () => {
    const { deleteFile, moveFile, readEarlierTexts, save, startCall, writeOutside } =
      await createTestHistory()
    await writeOutside("P.md", "P before")
    await writeOutside("Q.md", "Q before")
    const tagRename = startCall("vault_rename_tag")
    await save("P.md", "P after", tagRename)
    await save("Q.md", "Q after", tagRename)
    await deleteFile("Q.md")
    await moveFile({ oldPath: "P.md", newPath: "Q.md" })

    expect(readEarlierTexts("Q.md")).toEqual(["P after", "Q after", "Q before"])
  })

  it("lists every file of an operation in the order it was changed", async () => {
    const { history, save, startCall, writeOutside } = await createTestHistory()
    const paths = Array.from({ length: 120 }, (_, index) => `Note ${index}.md`)
    const recorder = startCall("vault_rename_tag")
    for (const path of paths) {
      await writeOutside(path, "#old")
      await save(path, "#new", recorder)
    }

    const { operations, total } = history.listOperations({ limit: 20, notesOnly: false }, logger)

    expect(total).toBe(1)
    expect(operations.map(({ tool, fileCount }) => ({ tool, fileCount }))).toEqual([
      { tool: "vault_rename_tag", fileCount: 120 },
    ])
    const files = history.listOperationFiles(operations[0]?.operationId ?? "", logger)
    expect(files.map(({ path }) => path)).toEqual(paths)
  })

  it("lists the newest operations up to the limit, and leaves files out on request", async () => {
    const { history, save, startCall } = await createTestHistory()
    await save("First.md", "text", startCall("first"))
    await save("board.canvas", "{}", startCall("second"))
    await save("Third.md", "text", startCall("third"))

    const listTools = (params: { limit: number; notesOnly: boolean }) => {
      const { operations, total } = history.listOperations(params, logger)
      return { tools: operations.map(({ tool }) => tool), total }
    }

    expect(listTools({ limit: 2, notesOnly: false })).toEqual({
      tools: ["third", "second"],
      total: 3,
    })
    expect(listTools({ limit: 20, notesOnly: true })).toEqual({
      tools: ["third", "first"],
      total: 2,
    })
  })

  describe("isAsLastRecorded", () => {
    it("is true after a save, and false once another program has changed the file", async () => {
      const { isAsLastRecorded, save, writeOutside } = await createTestHistory()
      await writeOutside("Plan.md", "one")
      await save("Plan.md", "two")

      expect(await isAsLastRecorded("Plan.md")).toBe(true)
      await writeOutside("Plan.md", "typed in Obsidian")
      expect(await isAsLastRecorded("Plan.md")).toBe(false)
    })

    it("is true for a deleted note that is still gone, and false once it is back", async () => {
      const { deleteFile, isAsLastRecorded, writeOutside } = await createTestHistory()
      await writeOutside("Plan.md", "one")
      await deleteFile("Plan.md")

      expect(await isAsLastRecorded("Plan.md")).toBe(true)
      await writeOutside("Plan.md", "a new note")
      expect(await isAsLastRecorded("Plan.md")).toBe(false)
    })

    it("is true for a note the server created again after a delete", async () => {
      const { deleteFile, isAsLastRecorded, save, writeOutside } = await createTestHistory()
      await writeOutside("Plan.md", "one")
      await deleteFile("Plan.md")
      await save("Plan.md", "again")

      expect(await isAsLastRecorded("Plan.md")).toBe(true)
    })

    it("is true when the server stopped between the record and the change", async () => {
      const { isAsLastRecorded, startCall, vaultPath, writeOutside } = await createTestHistory()
      await writeOutside("Plan.md", "one")
      // The change is reported as made, and the file stays as it was
      await startCall().recordChange(
        {
          change: { kind: "saved", fullPath: join(vaultPath, "Plan.md"), content: "two" },
          applyChange: () => Promise.resolve(),
        },
        logger,
      )

      expect(await isAsLastRecorded("Plan.md")).toBe(true)
    })

    it("is true at the old path of a move that stopped before it removed the old file", async () => {
      const { isAsLastRecorded, startCall, vaultPath, writeOutside } = await createTestHistory()
      await writeOutside("Old.md", "text")
      const newFullPath = join(vaultPath, "New.md")
      await startCall("vault_move_note").recordChange(
        {
          change: { kind: "moved", fullPath: join(vaultPath, "Old.md"), newFullPath },
          applyChange: () => writeFile(newFullPath, "text"),
        },
        logger,
      )

      expect(await isAsLastRecorded("Old.md")).toBe(true)
      expect(await isAsLastRecorded("New.md")).toBe(true)
    })

    it("is false for a path without a record", async () => {
      const { isAsLastRecorded, writeOutside } = await createTestHistory()
      await writeOutside("Plan.md", "one")

      expect(await isAsLastRecorded("Plan.md")).toBe(false)
    })
  })

  describe("switched off", () => {
    it("makes changes without a record and creates no file", async () => {
      const { dbPath, deleteFile, history, save, vaultPath, writeOutside } =
        await createTestHistory({ enabled: false })
      await writeOutside("Plan.md", "one")

      await save("Plan.md", "two")

      expect(await readFile(join(vaultPath, "Plan.md"), "utf8")).toBe("two")
      await deleteFile("Plan.md")
      expect(existsSync(join(vaultPath, "Plan.md"))).toBe(false)
      expect(existsSync(dbPath)).toBe(false)
      expect(() => history.listVersions("Plan.md", logger)).toThrow(
        new Error("version history is off"),
      )
    })
  })

  it("keeps the versions over a restart", async () => {
    const { dbPath, save, vaultPath, writeOutside } = await createTestHistory()
    await writeOutside("Plan.md", "one")
    await save("Plan.md", "two")

    const reopened = createVersionHistory(
      { vaultPath, dbPath, enabled: true, retentionDays: 30, maxBytes: 500_000_000 },
      logger,
    )

    const [version] = reopened.listVersions("Plan.md", logger)
    expect(version?.earlierText).toEqual({ textId: 1, bytes: 3 })
    expect(reopened.readText(1, logger).toString()).toBe("one")
  })

  it("stops the start when the file cannot be opened", async () => {
    const { dbPath, vaultPath } = await createTestHistory({ enabled: false })
    await mkdir(dbPath)

    expect(() => {
      return createVersionHistory(
        { vaultPath, dbPath, enabled: true, retentionDays: 30, maxBytes: 500_000_000 },
        logger,
      )
    }).toThrow(new Database.SqliteError("unable to open database file", "SQLITE_CANTOPEN"))
  })

  it("starts with the history off when the file cannot be opened", async () => {
    const { dbPath, vaultPath } = await createTestHistory({ enabled: false })
    await mkdir(dbPath)
    const logError = vi.spyOn(logger, "error")
    onTestFinished(() => logError.mockRestore())

    const history = createVersionHistory(
      { vaultPath, dbPath, enabled: false, retentionDays: 30, maxBytes: 500_000_000 },
      logger,
    )

    const recorder = history.startRecorder({
      tool: "vault_write_note",
      member: undefined,
      app: undefined,
    })
    expect(recorder).toBe(unrecordedChanges)
    expect(logError).toHaveBeenCalledTimes(1)
    expect(logError).toHaveBeenCalledWith(
      "version history is off, and its old versions cannot be removed",
      { error: "[SqliteError]: unable to open database file" },
    )
  })
})
