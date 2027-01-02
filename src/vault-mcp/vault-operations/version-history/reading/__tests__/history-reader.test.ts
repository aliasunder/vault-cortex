import { describe, expect, it, vi } from "vitest"
import { writeFile } from "node:fs/promises"
import { join } from "node:path"
import Database from "better-sqlite3"
import { logger } from "../../../../../logger.js"
import { createTestHistory } from "../../__tests__/helpers/create-test-history.js"
import { createHistoryReader } from "../history-reader.js"

describe("history reader", () => {
  it("lists a note's versions newest first, each with the text from before it", async () => {
    const { readEarlierTexts, saveFile, writeOutsideServer } = await createTestHistory()
    await writeOutsideServer("Plan.md", "one")

    await saveFile("Plan.md", "two")
    await saveFile("Plan.md", "three")
    await saveFile("Other.md", "not this note")

    expect(readEarlierTexts("Plan.md")).toEqual(["two", "one"])
  })

  it("keeps a moved note's history, and shows the move at the old path", async () => {
    const { history, moveFile, readEarlierTexts, saveFile, writeOutsideServer } =
      await createTestHistory()
    await writeOutsideServer("Draft.md", "one")
    await saveFile("Draft.md", "two")
    await moveFile({ oldPath: "Draft.md", newPath: "Final.md" })
    await saveFile("Final.md", "three")
    // Another note takes the old path, and is no part of the moved note's history
    await saveFile("Draft.md", "unrelated")

    expect(readEarlierTexts("Final.md")).toEqual(["two", "two", "one"])
    expect(
      history.listFileVersions("Draft.md", logger).map(({ changeKind }) => changeKind),
    ).toEqual(["created", "moved", "edited"])
  })

  it("ends for a note that was moved in a circle", async () => {
    const { history, moveFile, writeOutsideServer } = await createTestHistory()
    await writeOutsideServer("A.md", "text")
    await moveFile({ oldPath: "A.md", newPath: "B.md" })
    await moveFile({ oldPath: "B.md", newPath: "A.md" })
    await moveFile({ oldPath: "A.md", newPath: "B.md" })

    const paths = history.listFileVersions("B.md", logger).map(({ path }) => path)

    expect(paths).toEqual(["A.md", "B.md", "A.md"])
  })

  it("follows every move that leads to a path, also when two of them start at the same old path", async () => {
    const { deleteFile, describeHistory, moveFile, saveFile, writeOutsideServer } =
      await createTestHistory()
    await writeOutsideServer("Draft.md", "one")
    await moveFile({ oldPath: "Draft.md", newPath: "Plan.md" })
    await deleteFile("Plan.md")
    // A second note takes the name Draft.md, and reaches Plan.md in two moves
    await writeOutsideServer("Draft.md", "two")
    await saveFile("Draft.md", "three")
    await moveFile({ oldPath: "Draft.md", newPath: "Review.md" })
    await moveFile({ oldPath: "Review.md", newPath: "Plan.md" })

    expect(describeHistory("Plan.md")).toEqual([
      {
        changeKind: "moved",
        path: "Review.md",
        newPath: "Plan.md",
        tool: "vault_move_note",
        earlierText: "three",
      },
      {
        changeKind: "moved",
        path: "Draft.md",
        newPath: "Review.md",
        tool: "vault_move_note",
        earlierText: "three",
      },
      { changeKind: "edited", path: "Draft.md", tool: "vault_write_note", earlierText: "two" },
      { changeKind: "deleted", path: "Plan.md", tool: "vault_delete_note", earlierText: "one" },
      {
        changeKind: "moved",
        path: "Draft.md",
        newPath: "Plan.md",
        tool: "vault_move_note",
        earlierText: "one",
      },
    ])
  })

  it("shows an operation that changed a note twice as its first change", async () => {
    const { describeHistory, history, moveFile, saveFile, startCall, writeOutsideServer } =
      await createTestHistory()
    await writeOutsideServer("plan.md", "[[plan]]")
    const recorder = startCall("vault_move_note")

    // A letter-case rename: the note's name changes, then its link to itself
    await moveFile({ oldPath: "plan.md", newPath: "Plan.md" }, recorder)
    await saveFile("Plan.md", "[[Plan]]", recorder)

    expect(describeHistory("Plan.md")).toEqual([
      {
        changeKind: "moved",
        path: "plan.md",
        newPath: "Plan.md",
        tool: "vault_move_note",
        earlierText: "[[plan]]",
      },
    ])
    const { operations } = history.listRecentOperations({ limit: 20, notesOnly: false }, logger)
    expect(operations.map(({ changedPaths }) => changedPaths)).toEqual([["Plan.md"]])
    const files = history.listOperationFiles(
      { operationId: operations[0]?.operationId ?? "", notesOnly: false },
      logger,
    )
    expect(files.map(({ changeKind, path }) => ({ changeKind, path }))).toEqual([
      { changeKind: "moved", path: "plan.md" },
    ])
  })

  it("shows an operation that changed a note twice as its first change after a later move too", async () => {
    const { describeHistory, moveFile, saveFile, startCall, writeOutsideServer } =
      await createTestHistory()
    await writeOutsideServer("plan.md", "[[plan]]")
    const recorder = startCall("letter-case rename")
    await moveFile({ oldPath: "plan.md", newPath: "Plan.md" }, recorder)
    await saveFile("Plan.md", "[[Plan]]", recorder)
    await moveFile({ oldPath: "Plan.md", newPath: "Roadmap.md" })

    expect(describeHistory("Roadmap.md")).toEqual([
      {
        changeKind: "moved",
        path: "Plan.md",
        newPath: "Roadmap.md",
        tool: "vault_move_note",
        earlierText: "[[Plan]]",
      },
      {
        changeKind: "moved",
        path: "plan.md",
        newPath: "Plan.md",
        tool: "letter-case rename",
        earlierText: "[[plan]]",
      },
    ])
  })

  it("names each file of an operation once, a moved one by its new path and a deleted one by its old path", async () => {
    const { deleteFile, history, moveFile, saveFile, startCall, writeOutsideServer } =
      await createTestHistory()
    for (const path of ["Edited.md", "Old.md", "Deleted.md"]) await writeOutsideServer(path, "text")
    const recorder = startCall("vault_move_note")
    await saveFile("Created.md", "text", recorder)
    await moveFile({ oldPath: "Old.md", newPath: "New.md" }, recorder)
    await deleteFile("Deleted.md", recorder)
    await saveFile("Edited.md", "text 2", recorder)
    await saveFile("New.md", "text 2", recorder)

    const { operations } = history.listRecentOperations({ limit: 20, notesOnly: false }, logger)

    expect(operations.map(({ changedPaths }) => changedPaths)).toEqual([
      ["Created.md", "New.md", "Deleted.md", "Edited.md"],
    ])
  })

  it("prefers the path's own change when one operation changed two notes that shared it later", async () => {
    const { deleteFile, moveFile, readEarlierTexts, saveFile, startCall, writeOutsideServer } =
      await createTestHistory()
    await writeOutsideServer("P.md", "P before")
    await writeOutsideServer("Q.md", "Q before")
    const tagRename = startCall("vault_rename_tag")
    await saveFile("P.md", "P after", tagRename)
    await saveFile("Q.md", "Q after", tagRename)
    await deleteFile("Q.md")
    await moveFile({ oldPath: "P.md", newPath: "Q.md" })

    expect(readEarlierTexts("Q.md")).toEqual(["P after", "Q after", "Q before"])
  })

  it("lists every file of an operation in the order it was changed", async () => {
    const { history, saveFile, startCall, writeOutsideServer } = await createTestHistory()
    const paths = Array.from({ length: 120 }, (_, index) => `Note ${index}.md`)
    const recorder = startCall("vault_rename_tag")
    for (const path of paths) {
      await writeOutsideServer(path, "#old")
      await saveFile(path, "#new", recorder)
    }

    const { operations, total } = history.listRecentOperations(
      { limit: 20, notesOnly: false },
      logger,
    )

    expect(total).toBe(1)
    expect(operations.map(({ tool, changedPaths }) => ({ tool, changedPaths }))).toEqual([
      { tool: "vault_rename_tag", changedPaths: paths },
    ])
    const files = history.listOperationFiles(
      { operationId: operations[0]?.operationId ?? "", notesOnly: false },
      logger,
    )
    expect(files.map(({ path }) => path)).toEqual(paths)
  })

  it("lists the newest operations up to the limit, and leaves files out on request", async () => {
    const { history, saveFile, startCall } = await createTestHistory()
    await saveFile("First.md", "text", startCall("first"))
    await saveFile("board.canvas", "{}", startCall("second"))
    await saveFile("Third.md", "text", startCall("third"))

    const listTools = (params: { limit: number; notesOnly: boolean }) => {
      const { operations, total } = history.listRecentOperations(params, logger)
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

  it("logs why a read failed, and throws an error without SQLite's code", () => {
    const readFailure = new Database.SqliteError("disk I/O error", "SQLITE_IOERR_READ")
    const reader = createHistoryReader({
      runOnStore: () => {
        throw readFailure
      },
      removeDamagedCopyWrittenBefore: () => {},
      closeAndDeleteFiles: () => {},
    })
    const error = vi.fn()

    expect(() => reader.listFileVersions("Plan.md", { ...logger, error })).toThrow(
      new Error(
        "EIO: the server could not read its version history; ask the server's operator to read the server log",
        { cause: readFailure },
      ),
    )
    expect(error).toHaveBeenCalledTimes(1)
    expect(error).toHaveBeenCalledWith("version history could not be read", {
      error: "[SqliteError]: disk I/O error",
    })
  })

  describe("isUnchangedSinceLastRecord", () => {
    it("is true after a save, and false once another program has changed the file", async () => {
      const { isUnchangedSinceLastRecord, saveFile, writeOutsideServer } = await createTestHistory()
      await writeOutsideServer("Plan.md", "one")
      await saveFile("Plan.md", "two")

      expect(await isUnchangedSinceLastRecord("Plan.md")).toBe(true)
      await writeOutsideServer("Plan.md", "typed in Obsidian")
      expect(await isUnchangedSinceLastRecord("Plan.md")).toBe(false)
    })

    it("is false for a deleted note that somebody wrote again with another text", async () => {
      const { deleteFile, isUnchangedSinceLastRecord, writeOutsideServer } =
        await createTestHistory()
      await writeOutsideServer("Plan.md", "one")
      await deleteFile("Plan.md")
      await writeOutsideServer("Plan.md", "a new note")

      expect(await isUnchangedSinceLastRecord("Plan.md")).toBe(false)
    })

    it("is true for a note the server created again after a delete", async () => {
      const { deleteFile, isUnchangedSinceLastRecord, saveFile, writeOutsideServer } =
        await createTestHistory()
      await writeOutsideServer("Plan.md", "one")
      await deleteFile("Plan.md")
      await saveFile("Plan.md", "again")

      expect(await isUnchangedSinceLastRecord("Plan.md")).toBe(true)
    })

    it("is true when the server stopped between the record and the change", async () => {
      const { isUnchangedSinceLastRecord, startCall, vaultPath, writeOutsideServer } =
        await createTestHistory()
      await writeOutsideServer("Plan.md", "one")
      // The change is reported as made, and the file stays as it was
      await startCall().recordChange(
        {
          change: { kind: "saved", fullPath: join(vaultPath, "Plan.md"), content: "two" },
          applyChange: () => Promise.resolve(),
        },
        logger,
      )

      expect(await isUnchangedSinceLastRecord("Plan.md")).toBe(true)
    })

    it("is true at the old path of a move that stopped before it removed the old file", async () => {
      const { isUnchangedSinceLastRecord, startCall, vaultPath, writeOutsideServer } =
        await createTestHistory()
      await writeOutsideServer("Old.md", "text")
      const newFullPath = join(vaultPath, "New.md")
      await startCall("vault_move_note").recordChange(
        {
          change: { kind: "moved", fullPath: join(vaultPath, "Old.md"), newFullPath },
          applyChange: () => writeFile(newFullPath, "text"),
        },
        logger,
      )

      expect(await isUnchangedSinceLastRecord("Old.md")).toBe(true)
      expect(await isUnchangedSinceLastRecord("New.md")).toBe(true)
    })

    it("is false for a path without a record", async () => {
      const { isUnchangedSinceLastRecord, writeOutsideServer } = await createTestHistory()
      await writeOutsideServer("Plan.md", "one")

      expect(await isUnchangedSinceLastRecord("Plan.md")).toBe(false)
    })
  })
})
