import { describe, expect, it } from "vitest"
import { chmod, mkdir, unlink, writeFile } from "node:fs/promises"
import { join } from "node:path"
import Database from "better-sqlite3"
import { logger } from "../../../../logger.js"
import { createVersionsStore } from "../db/versions-store.js"
import { contentFingerprint } from "../file-state.js"
import { createVersionHistory } from "../version-history.js"
import { createDataFolders } from "./helpers/create-data-folders.js"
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

  it("follows every move that leads to a path, also when two of them start at the same old path", async () => {
    const { deleteFile, describeHistory, moveFile, save, writeOutside } = await createTestHistory()
    await writeOutside("Draft.md", "one")
    await moveFile({ oldPath: "Draft.md", newPath: "Plan.md" })
    await deleteFile("Plan.md")
    // A second note takes the name Draft.md, and reaches Plan.md in two moves
    await writeOutside("Draft.md", "two")
    await save("Draft.md", "three")
    await moveFile({ oldPath: "Draft.md", newPath: "Review.md" })
    await moveFile({ oldPath: "Review.md", newPath: "Plan.md" })

    expect(describeHistory("Plan.md")).toEqual([
      {
        change: "moved",
        path: "Review.md",
        newPath: "Plan.md",
        tool: "vault_move_note",
        earlierText: "three",
      },
      {
        change: "moved",
        path: "Draft.md",
        newPath: "Review.md",
        tool: "vault_move_note",
        earlierText: "three",
      },
      { change: "edited", path: "Draft.md", tool: "vault_write_note", earlierText: "two" },
      { change: "deleted", path: "Plan.md", tool: "vault_delete_note", earlierText: "one" },
      {
        change: "moved",
        path: "Draft.md",
        newPath: "Plan.md",
        tool: "vault_move_note",
        earlierText: "one",
      },
    ])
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
    const files = history.listOperationFiles(
      { operationId: operations[0]?.operationId ?? "", notesOnly: false },
      logger,
    )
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
    const files = history.listOperationFiles(
      { operationId: operations[0]?.operationId ?? "", notesOnly: false },
      logger,
    )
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

  describe("readOperation", () => {
    it("returns the operation with what it did to each file", async () => {
      const { history, save, startCall, vaultPath, writeOutside } = await createTestHistory()
      await writeOutside("A.md", "a")
      await chmod(join(vaultPath, "A.md"), 0o640)
      const recorder = startCall("rename")
      await save("A.md", "a2", recorder)
      await save("B.md", "b", recorder)
      await save("C.md", "another call")

      const operationId = recorder.getOperationId() ?? "none"

      expect(history.readOperation(operationId, logger)).toEqual({
        operation: {
          operationId,
          startedAt: expect.any(Number),
          tool: "rename",
          member: null,
          app: null,
        },
        files: [
          {
            change: "edited",
            path: "A.md",
            earlierText: { operationId, textId: 1 },
            modeBefore: 0o640,
            resultFingerprint: contentFingerprint("a2"),
            lastChangeId: 1,
          },
          {
            change: "created",
            path: "B.md",
            earlierText: null,
            modeBefore: null,
            resultFingerprint: contentFingerprint("b"),
            lastChangeId: 2,
          },
        ],
      })
    })

    it("returns null for an operation it does not hold", async () => {
      const { history } = await createTestHistory()

      expect(history.readOperation("unknown", logger)).toBeNull()
    })
  })

  describe("findPlaceNow", () => {
    it("follows a file through its later moves", async () => {
      const { history, moveFile, save } = await createTestHistory()
      await save("A.md", "text")
      await moveFile({ oldPath: "A.md", newPath: "B.md" })
      await moveFile({ oldPath: "B.md", newPath: "C.md" })

      expect(history.findPlaceNow({ path: "A.md", afterChangeId: 1 }, logger)).toEqual({
        kind: "at a path",
        path: "C.md",
      })
      expect(history.findPlaceNow({ path: "B.md", afterChangeId: 2 }, logger)).toEqual({
        kind: "at a path",
        path: "C.md",
      })
    })

    it("follows the file itself, not another one that left its old path later", async () => {
      const { history, moveFile, save } = await createTestHistory()
      await save("A.md", "text")
      await moveFile({ oldPath: "A.md", newPath: "B.md" })
      await save("A.md", "another note")
      await moveFile({ oldPath: "A.md", newPath: "C.md" })

      expect(history.findPlaceNow({ path: "A.md", afterChangeId: 1 }, logger)).toEqual({
        kind: "at a path",
        path: "B.md",
      })
    })

    it("loses a file that left outside the server when another one comes to its path", async () => {
      const { history, moveFile, save, vaultPath } = await createTestHistory()
      await save("A.md", "text")
      await unlink(join(vaultPath, "A.md"))
      await save("B.md", "another note")
      await moveFile({ oldPath: "B.md", newPath: "A.md" })
      await moveFile({ oldPath: "A.md", newPath: "C.md" })

      expect(history.findPlaceNow({ path: "A.md", afterChangeId: 1 }, logger)).toEqual({
        kind: "unknown",
      })
    })

    it("ends where a file came back to", async () => {
      const { history, moveFile, save } = await createTestHistory()
      await save("A.md", "text")
      await moveFile({ oldPath: "A.md", newPath: "B.md" })
      await moveFile({ oldPath: "B.md", newPath: "A.md" })

      expect(history.findPlaceNow({ path: "A.md", afterChangeId: 1 }, logger)).toEqual({
        kind: "at a path",
        path: "A.md",
      })
      expect(history.findPlaceNow({ path: "A.md", afterChangeId: 3 }, logger)).toEqual({
        kind: "at a path",
        path: "A.md",
      })
    })

    it("refuses when the change it starts from is not on record, as in a new history", async () => {
      const { history, moveFile, save } = await createTestHistory()
      await save("A.md", "text")
      await moveFile({ oldPath: "A.md", newPath: "B.md" })
      const refusal = new Error("the operation is no longer on record")

      expect(() => history.findPlaceNow({ path: "B.md", afterChangeId: 9 }, logger)).toThrow(
        refusal,
      )
      // In a new history, the ID can be another change's
      expect(() => history.findPlaceNow({ path: "C.md", afterChangeId: 2 }, logger)).toThrow(
        refusal,
      )
    })

    it("follows a file through 20,000 moves", async () => {
      const { vaultPath, dbPath } = await createDataFolders()
      const store = createVersionsStore(dbPath)
      const operation = { operationId: "moves", startedAt: 0, tool: "t", member: null, app: null }
      store.inTransaction(() => {
        store.addOperation(operation)

        for (const index of Array.from({ length: 20_000 }).keys()) {
          store.addChange({
            operationId: "moves",
            pathBefore: `Note ${index}.md`,
            pathAfter: `Note ${index + 1}.md`,
            textId: null,
            modeBefore: 0o644,
            resultFingerprint: "sha256:00",
          })
        }
      })
      store.close()
      const history = createVersionHistory(
        { vaultPath, dbPath, retentionDays: 30, maxBytes: 500_000_000 },
        logger,
      )

      const placeNow = history.findPlaceNow({ path: "Note 1.md", afterChangeId: 1 }, logger)

      expect(placeNow).toEqual({ kind: "at a path", path: "Note 20000.md" })
    })

    it("says that a file was deleted after a move", async () => {
      const { deleteFile, history, moveFile, save } = await createTestHistory()
      await save("A.md", "text")
      await moveFile({ oldPath: "A.md", newPath: "B.md" })
      await deleteFile("B.md")

      expect(history.findPlaceNow({ path: "A.md", afterChangeId: 1 }, logger)).toEqual({
        kind: "deleted",
      })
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

    it("is false for a deleted note that somebody wrote again with another text", async () => {
      const { deleteFile, isAsLastRecorded, writeOutside } = await createTestHistory()
      await writeOutside("Plan.md", "one")
      await deleteFile("Plan.md")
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

  it("keeps the versions over a restart", async () => {
    const { dbPath, save, vaultPath, writeOutside } = await createTestHistory()
    await writeOutside("Plan.md", "one")
    await save("Plan.md", "two")

    const reopened = createVersionHistory(
      { vaultPath, dbPath, retentionDays: 30, maxBytes: 500_000_000 },
      logger,
    )

    const [version] = reopened.listVersions("Plan.md", logger)
    const operationId = version?.operation.operationId ?? "none"
    expect(version?.earlierText).toEqual({ textId: 1, bytes: 3 })
    expect(reopened.readText({ operationId, textId: 1 }, logger).toString()).toBe("one")
  })

  // The IDs of texts start again when a damaged file is replaced, so a caller can
  // hold an ID that names the text of another note by now
  it("does not read a text under the ID of an operation that does not hold it", async () => {
    const { history, save, writeOutside } = await createTestHistory()
    await writeOutside("Plan.md", "one")
    await save("Plan.md", "two")

    expect(() => history.readText({ operationId: "replaced", textId: 1 }, logger)).toThrow(
      new Error("the operation is no longer on record"),
    )
  })

  it("stops the start when the file cannot be opened", async () => {
    const { dbPath, vaultPath } = await createDataFolders()
    await mkdir(dbPath)

    expect(() => {
      return createVersionHistory(
        { vaultPath, dbPath, retentionDays: 30, maxBytes: 500_000_000 },
        logger,
      )
    }).toThrow(new Database.SqliteError("unable to open database file", "SQLITE_CANTOPEN"))
  })
})
