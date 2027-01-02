import { describe, expect, it, onTestFinished, vi } from "vitest"
import {
  chmod,
  link,
  readdir,
  readFile,
  rename,
  stat,
  symlink,
  unlink,
  writeFile,
} from "node:fs/promises"
import { join } from "node:path"
import Database from "better-sqlite3"
import { DateTime } from "luxon"

// Pass-through spies, so a test can stand in for a disk that opens one entry
// under two spellings (stub-entry-identity.ts)
vi.mock("node:fs/promises", { spy: true })
import { logger } from "../../../../../logger.js"
import { tempDiskIgnoresLetterCase } from "../../../../../__tests__/helpers/temp-disk-ignores-letter-case.js"
import { UUID_PATTERN } from "../../../../../__tests__/helpers/uuid-pattern.js"
import { permissionDeniedError } from "../../../../../__tests__/helpers/permission-denied-error.js"
import { runsAsRoot } from "../../../../../__tests__/runs-as-root.js"
import { captureRejection } from "../../../__tests__/helpers/capture-rejection.js"
import { stubFolderListing } from "../../../__tests__/helpers/stub-entry-identity.js"
import { EarlierTextNotKeptError } from "../../contract/change-recorder-contract.js"
import { MAX_VERSIONED_FILE_BYTES } from "../../contract/version-history-contract.js"
import { openHistoryDatabase } from "../../db/history-database.js"
import type { HistoryDatabase } from "../../db/history-database.js"
import { createHistoryChangeRecorder } from "../history-change-recorder.js"
import { createTestHistory } from "../../__tests__/helpers/create-test-history.js"

/** For a recorder in a test that never needs a retention pass. */
const runRetention = (): Promise<void> => Promise.resolve()

const createFailingHistoryDatabase = (error: Error): HistoryDatabase => ({
  runOnStore: () => {
    throw error
  },
  removeDamagedCopyWrittenBefore: () => {},
  closeAndDeleteFiles: () => {},
})

/** Makes a file open under a second letter case and be listed under the stored one
 *  only, as on a disk that ignores letter case. On such a disk it already does. */
const openUnderBothNames = async (params: {
  vaultPath: string
  storedName: string
  otherName: string
}): Promise<void> => {
  const { vaultPath, storedName, otherName } = params

  if (tempDiskIgnoresLetterCase) return
  await link(join(vaultPath, storedName), join(vaultPath, otherName))
  stubFolderListing({ folderPath: vaultPath, listedNames: [storedName] })
}

describe("history change recorder", () => {
  it("records an edit with its text, its source and its time", async () => {
    const { history, saveFile, writeOutsideServer, vaultPath } = await createTestHistory()
    await writeOutsideServer("Projects/Plan.md", "first")
    await chmod(join(vaultPath, "Projects/Plan.md"), 0o640)
    const callTime = DateTime.fromISO("2026-01-10T12:00:00Z")
    vi.useFakeTimers({ toFake: ["Date"], now: callTime.toJSDate() })
    onTestFinished(() => {
      vi.useRealTimers()
    })
    const recorder = history.startRecorder({
      tool: "vault_patch_note",
      member: "sam",
      app: "claude-ai",
    })

    await saveFile("Projects/Plan.md", "second", recorder)

    expect(history.listFileVersions("Projects/Plan.md", logger)).toEqual([
      {
        changeKind: "edited",
        path: "Projects/Plan.md",
        operation: {
          operationId: expect.stringMatching(UUID_PATTERN),
          startedAt: callTime.toMillis(),
          tool: "vault_patch_note",
          member: "sam",
          app: "claude-ai",
        },
        earlierText: { textId: 1, byteLength: 5 },
        modeBefore: 0o640,
      },
    ])
    expect(history.readEarlierText(1, logger).toString()).toBe("first")
  })

  it("cuts a long app name", async () => {
    const { history, saveFile } = await createTestHistory()
    const recorder = history.startRecorder({
      tool: "vault_write_note",
      member: undefined,
      app: "a".repeat(150),
    })

    await saveFile("Plan.md", "text", recorder)

    expect(history.listFileVersions("Plan.md", logger)[0]?.operation.app).toBe("a".repeat(100))
  })

  it("records a created file without an earlier text", async () => {
    const { history, saveFile } = await createTestHistory()

    await saveFile("Plan.md", "first")

    expect(history.listFileVersions("Plan.md", logger)).toEqual([
      {
        changeKind: "created",
        path: "Plan.md",
        operation: {
          operationId: expect.stringMatching(UUID_PATTERN),
          startedAt: expect.any(Number),
          tool: "vault_write_note",
          member: null,
          app: null,
        },
        earlierText: null,
        modeBefore: null,
      },
    ])
  })

  it("records nothing when a save leaves the file as it is", async () => {
    const { history, saveFile, writeOutsideServer } = await createTestHistory()
    await writeOutsideServer("Plan.md", "same")

    await saveFile("Plan.md", "same")

    expect(history.listRecentOperations({ limit: 20, notesOnly: false }, logger)).toEqual({
      operations: [],
      total: 0,
    })
  })

  it("keeps a deleted note's text", async () => {
    const { deleteFile, describeHistory, writeOutsideServer } = await createTestHistory()
    await writeOutsideServer("Plan.md", "gone")

    await deleteFile("Plan.md")

    expect(describeHistory("Plan.md")).toEqual([
      { changeKind: "deleted", path: "Plan.md", tool: "vault_delete_note", earlierText: "gone" },
    ])
  })

  it("keeps a note with bytes that are not UTF-8 as they are", async () => {
    const { history, saveFile, writeOutsideServer } = await createTestHistory()
    const bytes = Buffer.from([0x63, 0x61, 0x66, 0xe9, 0x0d, 0x0a])
    await writeOutsideServer("Plan.md", bytes)

    await saveFile("Plan.md", "café\n")

    expect(history.readEarlierText(1, logger)).toEqual(bytes)
  })

  it("keeps a note of any size, and another text file only up to the limit", async () => {
    const { history, saveFile, writeOutsideServer } = await createTestHistory()
    const largeText = "x".repeat(MAX_VERSIONED_FILE_BYTES + 1)
    await writeOutsideServer("Large.md", largeText)
    await writeOutsideServer("large.csv", largeText)
    await writeOutsideServer("fits.csv", largeText.slice(1))

    await saveFile("Large.md", "small")
    await saveFile("large.csv", "small")
    await saveFile("fits.csv", "small")

    const getEarlierByteLength = (path: string): number | undefined => {
      return history.listFileVersions(path, logger)[0]?.earlierText?.byteLength
    }
    expect(getEarlierByteLength("Large.md")).toBe(MAX_VERSIONED_FILE_BYTES + 1)
    expect(getEarlierByteLength("large.csv")).toBeUndefined()
    expect(getEarlierByteLength("fits.csv")).toBe(MAX_VERSIONED_FILE_BYTES)
  })

  it("records a file that is no text without its bytes", async () => {
    const { describeHistory, saveFile, writeOutsideServer } = await createTestHistory()
    await writeOutsideServer("photo.png", Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x00, 0x01]))

    await saveFile("photo.png", Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x00, 0x02]))

    expect(describeHistory("photo.png")).toEqual([
      { changeKind: "edited", path: "photo.png", tool: "vault_write_note", earlierText: null },
    ])
  })

  it("follows a symlinked note to the text it shows", async () => {
    const { readEarlierTexts, saveFile, vaultPath, writeOutsideServer } = await createTestHistory()
    await writeOutsideServer("Real.md", "through the link")
    await symlink(join(vaultPath, "Real.md"), join(vaultPath, "Linked.md"))

    await saveFile("Linked.md", "new")

    expect(readEarlierTexts("Linked.md")).toEqual(["through the link"])
  })

  it("keeps an edit through a second spelling in the history of the stored name", async () => {
    const { describeHistory, saveFile, vaultPath, writeOutsideServer } = await createTestHistory()
    await writeOutsideServer("Plan.md", "first")
    await openUnderBothNames({ vaultPath, storedName: "Plan.md", otherName: "plan.md" })

    await saveFile("plan.md", "second")

    expect(describeHistory("Plan.md")).toEqual([
      { changeKind: "edited", path: "Plan.md", tool: "vault_write_note", earlierText: "first" },
    ])
  })

  it("leaves the file as it is when its text cannot be kept", async () => {
    const { vaultPath, writeOutsideServer } = await createTestHistory()
    await writeOutsideServer("Plan.md", "first")
    const saveWith = (error: Error): Promise<unknown> => {
      const recorder = createHistoryChangeRecorder({
        vaultRoot: vaultPath,
        historyDatabase: createFailingHistoryDatabase(error),
        maxBytes: 500_000_000,
        runRetention,
        source: { tool: "vault_write_note", member: undefined, app: undefined },
      })
      const fullPath = join(vaultPath, "Plan.md")
      return captureRejection(
        recorder.recordChange(
          {
            change: { kind: "saved", fullPath, content: "second" },
            applyChange: () => writeFile(fullPath, "second"),
          },
          logger,
        ),
      )
    }

    const fullDiskError = await saveWith(
      new Database.SqliteError("database or disk is full", "SQLITE_FULL"),
    )
    const otherError = await saveWith(new Database.SqliteError("disk I/O error", "SQLITE_IOERR"))

    expect(fullDiskError).toBeInstanceOf(EarlierTextNotKeptError)
    expect(fullDiskError).toMatchObject({
      code: "ENOSPC",
      message:
        "ENOSPC: \"Plan.md\" was not changed, because its earlier text could not be kept: the server's data disk is full; ask the server's operator to free space",
    })
    expect(otherError).toMatchObject({
      code: "EIO",
      message:
        'EIO: "Plan.md" was not changed, because its earlier text could not be kept: the server could not write its version history; ask the server\'s operator to read the server log',
    })
    expect(await readFile(join(vaultPath, "Plan.md"), "utf8")).toBe("first")
  })

  it("makes a change whose text is kept when older versions cannot be removed", async () => {
    const { dbPath, history, readEarlierTexts, saveFile, vaultPath, writeOutsideServer } =
      await createTestHistory()
    await writeOutsideServer("Old.md", "old")
    await saveFile("Old.md", "new")
    await writeOutsideServer("Plan.md", "first")
    const historyDatabase = openHistoryDatabase(dbPath, logger)
    const removeOperation = vi.fn(() => {
      throw new Database.SqliteError("database or disk is full", "SQLITE_FULL")
    })
    const recorder = createHistoryChangeRecorder({
      vaultRoot: vaultPath,
      historyDatabase: {
        ...historyDatabase,
        runOnStore: (work, workLogger) => {
          return historyDatabase.runOnStore(
            (store) => work({ ...store, removeOperation }),
            workLogger,
          )
        },
      },
      maxBytes: 1,
      runRetention,
      source: { tool: "vault_write_note", member: undefined, app: undefined },
    })

    await saveFile("Plan.md", "second", recorder)

    expect(removeOperation).toHaveBeenCalledTimes(1)
    expect(await readFile(join(vaultPath, "Plan.md"), "utf8")).toBe("second")
    expect(readEarlierTexts("Plan.md")).toEqual(["first"])
    expect(history.listRecentOperations({ limit: 20, notesOnly: false }, logger).total).toBe(2)
  })

  it("starts no retention pass when removing the oldest operation was all it could do", async () => {
    const { dbPath, history, saveFile, startCall, vaultPath } = await createTestHistory()
    await saveFile("Old.md", "text", startCall("old create"))
    const runRetention = vi.fn(() => Promise.resolve())
    const recorder = createHistoryChangeRecorder({
      vaultRoot: vaultPath,
      historyDatabase: openHistoryDatabase(dbPath, logger),
      maxBytes: 1,
      runRetention,
      source: { tool: "new create", member: undefined, app: undefined },
    })

    await saveFile("New.md", "text", recorder)

    const { operations } = history.listRecentOperations({ limit: 20, notesOnly: false }, logger)
    expect(operations.map(({ tool }) => tool)).toEqual(["new create"])
    expect(runRetention).not.toHaveBeenCalled()
  })

  it("keeps the change's text in a new file when making room finds the old one damaged", async () => {
    const { dbPath, vaultPath, writeOutsideServer, saveFile } = await createTestHistory()
    await writeOutsideServer("Old.md", "old")
    await saveFile("Old.md", "new")
    await writeOutsideServer("Plan.md", "first")
    const historyDatabase = openHistoryDatabase(dbPath, logger)
    const removeOperation = vi.fn(() => {
      throw new Database.SqliteError("database disk image is malformed", "SQLITE_CORRUPT")
    })
    const recorder = createHistoryChangeRecorder({
      vaultRoot: vaultPath,
      historyDatabase: {
        ...historyDatabase,
        runOnStore: (work, workLogger) => {
          return historyDatabase.runOnStore(
            (store) => work({ ...store, removeOperation }),
            workLogger,
          )
        },
      },
      maxBytes: 1,
      runRetention,
      source: { tool: "vault_write_note", member: undefined, app: undefined },
    })

    await saveFile("Plan.md", "second", recorder)

    expect(removeOperation).toHaveBeenCalledTimes(1)
    const changes = historyDatabase.runOnStore(
      (store) => store.listChangesOfPath("Plan.md"),
      logger,
    )
    expect(changes.map(({ earlierByteLength }) => earlierByteLength)).toEqual([5])
    expect(
      historyDatabase.runOnStore((store) => store.countOperations({ notesOnly: false }), logger),
    ).toBe(1)
  })

  it.skipIf(runsAsRoot).each([
    { label: "delete of a file", path: "private.csv", newPath: undefined },
    { label: "delete of a note", path: "Private.md", newPath: undefined },
    { label: "move of a file", path: "private.csv", newPath: "moved.csv" },
  ])("refuses the $label it may not read, before the change is made", async ({ path, newPath }) => {
    const { deleteFile, describeHistory, moveFile, vaultPath, writeOutsideServer } =
      await createTestHistory()
    const fullPath = join(vaultPath, path)
    await writeOutsideServer(path, "a,b")
    await chmod(fullPath, 0o000)

    const change = newPath ? moveFile({ oldPath: path, newPath }) : deleteFile(path)

    await expect(change).rejects.toThrow(permissionDeniedError({ syscall: "open", path: fullPath }))
    expect(await readdir(vaultPath)).toEqual([path])
    expect((await stat(fullPath)).mode & 0o777).toBe(0o000)
    await chmod(fullPath, 0o600)
    expect(await readFile(fullPath, "utf8")).toBe("a,b")
    expect(describeHistory(path)).toEqual([])
  })

  it.skipIf(runsAsRoot).each([{ path: "private.csv" }, { path: "Private.canvas" }])(
    "refuses a save over $path, which it may not read, before the save is made",
    async ({ path }) => {
      const { describeHistory, startCall, vaultPath, writeOutsideServer } =
        await createTestHistory()
      const fullPath = join(vaultPath, path)
      await writeOutsideServer(path, "{}")
      await chmod(fullPath, 0o000)
      const applyChange = vi.fn<() => Promise<void>>()

      const save = startCall().recordChange(
        { change: { kind: "saved", fullPath, content: "new" }, applyChange },
        logger,
      )

      await expect(save).rejects.toThrow(permissionDeniedError({ syscall: "open", path: fullPath }))
      expect(applyChange).not.toHaveBeenCalled()
      expect(describeHistory(path)).toEqual([])
    },
  )

  it("lets a change go ahead that loses no text when it cannot be recorded", async () => {
    const { vaultPath, writeOutsideServer } = await createTestHistory()
    const imageBytes = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x00])
    await writeOutsideServer("dot.png", imageBytes)
    const recorder = createHistoryChangeRecorder({
      vaultRoot: vaultPath,
      historyDatabase: createFailingHistoryDatabase(
        new Database.SqliteError("database or disk is full", "SQLITE_FULL"),
      ),
      maxBytes: 500_000_000,
      runRetention,
      source: { tool: "vault_write_note", member: undefined, app: undefined },
    })
    const newNotePath = join(vaultPath, "New.md")
    const imagePath = join(vaultPath, "dot.png")

    await recorder.recordChange(
      {
        change: { kind: "saved", fullPath: newNotePath, content: "new" },
        applyChange: () => writeFile(newNotePath, "new"),
      },
      logger,
    )
    await recorder.recordChange(
      { change: { kind: "deleted", fullPath: imagePath }, applyChange: () => unlink(imagePath) },
      logger,
    )

    expect(await readdir(vaultPath)).toEqual(["New.md"])
  })

  describe("when the change itself fails", () => {
    const failure = new Error("EIO: the rename failed")

    it("takes the record back when the file is as it was", async () => {
      const { history, startCall, vaultPath, writeOutsideServer } = await createTestHistory()
      await writeOutsideServer("Plan.md", "first")

      const failedSave = startCall().recordChange(
        {
          change: { kind: "saved", fullPath: join(vaultPath, "Plan.md"), content: "second" },
          applyChange: () => Promise.reject(failure),
        },
        logger,
      )

      await expect(failedSave).rejects.toBe(failure)
      expect(history.listRecentOperations({ limit: 20, notesOnly: false }, logger).total).toBe(0)
    })

    it.skipIf(runsAsRoot)(
      "throws the change's own error, and keeps its record, when the file can no longer be read",
      async () => {
        const { readEarlierTexts, startCall, vaultPath, writeOutsideServer } =
          await createTestHistory()
        const fullPath = join(vaultPath, "Plan.md")
        await writeOutsideServer("Plan.md", "first")
        const warn = vi.spyOn(logger, "warn")
        onTestFinished(() => warn.mockRestore())

        const failedSave = startCall().recordChange(
          {
            change: { kind: "saved", fullPath, content: "second" },
            applyChange: async () => {
              await chmod(fullPath, 0o000)
              throw failure
            },
          },
          logger,
        )

        await expect(failedSave).rejects.toBe(failure)
        expect(readEarlierTexts("Plan.md")).toEqual(["first"])
        expect(warn).toHaveBeenCalledTimes(1)
        expect(warn).toHaveBeenCalledWith(
          "the record of a change that failed could not be removed",
          { path: "Plan.md", error: `[Error]: EACCES: permission denied, open '${fullPath}'` },
        )
      },
    )

    it("keeps the records of the files the call changed before the one that failed", async () => {
      const { describeHistory, saveFile, startCall, vaultPath, writeOutsideServer } =
        await createTestHistory()
      await writeOutsideServer("A.md", "a")
      await writeOutsideServer("B.md", "b")
      const recorder = startCall("vault_rename_tag")
      await saveFile("A.md", "a2", recorder)

      const failedSave = recorder.recordChange(
        {
          change: { kind: "saved", fullPath: join(vaultPath, "B.md"), content: "b2" },
          applyChange: () => Promise.reject(failure),
        },
        logger,
      )

      await expect(failedSave).rejects.toBe(failure)
      expect(describeHistory("A.md")).toEqual([
        { changeKind: "edited", path: "A.md", tool: "vault_rename_tag", earlierText: "a" },
      ])
      expect(describeHistory("B.md")).toEqual([])
    })

    it("throws the change's own error when its record cannot be taken back, and keeps the record", async () => {
      const { dbPath, readEarlierTexts, vaultPath, writeOutsideServer } = await createTestHistory()
      await writeOutsideServer("Plan.md", "first")
      const historyDatabase = openHistoryDatabase(dbPath, logger)
      const removeChange = vi.fn(() => {
        throw new Database.SqliteError("database or disk is full", "SQLITE_FULL")
      })
      const recorder = createHistoryChangeRecorder({
        vaultRoot: vaultPath,
        historyDatabase: {
          ...historyDatabase,
          runOnStore: (work, workLogger) => {
            return historyDatabase.runOnStore(
              (store) => work({ ...store, removeChange }),
              workLogger,
            )
          },
        },
        maxBytes: 500_000_000,
        runRetention,
        source: { tool: "vault_write_note", member: undefined, app: undefined },
      })
      const warn = vi.fn()

      const failedSave = recorder.recordChange(
        {
          change: { kind: "saved", fullPath: join(vaultPath, "Plan.md"), content: "second" },
          applyChange: () => Promise.reject(failure),
        },
        { ...logger, warn },
      )

      await expect(failedSave).rejects.toBe(failure)
      expect(removeChange).toHaveBeenCalledTimes(1)
      expect(warn).toHaveBeenCalledTimes(1)
      expect(warn).toHaveBeenCalledWith("the record of a change that failed could not be removed", {
        path: "Plan.md",
        error: "[SqliteError]: database or disk is full",
      })
      expect(readEarlierTexts("Plan.md")).toEqual(["first"])
    })

    it.skipIf(runsAsRoot)(
      "keeps the record when the file cannot be read to see what the change left",
      async () => {
        const { readEarlierTexts, startCall, vaultPath, writeOutsideServer } =
          await createTestHistory()
        await writeOutsideServer("Plan.md", "first")
        const fullPath = join(vaultPath, "Plan.md")
        const warn = vi.fn()

        const failedSave = startCall().recordChange(
          {
            change: { kind: "saved", fullPath, content: "second" },
            applyChange: async () => {
              await chmod(fullPath, 0o000)
              throw failure
            },
          },
          { ...logger, warn },
        )

        await expect(failedSave).rejects.toBe(failure)
        expect(readEarlierTexts("Plan.md")).toEqual(["first"])
        expect(warn).toHaveBeenCalledTimes(1)
        expect(warn).toHaveBeenCalledWith(
          "the record of a change that failed could not be removed",
          { path: "Plan.md", error: `[Error]: EACCES: permission denied, open '${fullPath}'` },
        )
      },
    )

    it("keeps the text again when the same call tries the change once more", async () => {
      const { readEarlierTexts, saveFile, startCall, vaultPath, writeOutsideServer } =
        await createTestHistory()
      await writeOutsideServer("Plan.md", "first")
      const recorder = startCall()
      const failedSave = recorder.recordChange(
        {
          change: { kind: "saved", fullPath: join(vaultPath, "Plan.md"), content: "second" },
          applyChange: () => Promise.reject(failure),
        },
        logger,
      )
      await expect(failedSave).rejects.toBe(failure)

      await saveFile("Plan.md", "second", recorder)

      expect(readEarlierTexts("Plan.md")).toEqual(["first"])
    })

    it("keeps the record when the file was changed all the same", async () => {
      const { readEarlierTexts, startCall, vaultPath, writeOutsideServer } =
        await createTestHistory()
      await writeOutsideServer("Plan.md", "first")

      const failedSave = startCall().recordChange(
        {
          change: { kind: "saved", fullPath: join(vaultPath, "Plan.md"), content: "second" },
          applyChange: async () => {
            await writeOutsideServer("Plan.md", "second")
            throw failure
          },
        },
        logger,
      )

      await expect(failedSave).rejects.toBe(failure)
      expect(readEarlierTexts("Plan.md")).toEqual(["first"])
    })

    it("keeps the record when the file left its path", async () => {
      const { readEarlierTexts, startCall, vaultPath, writeOutsideServer } =
        await createTestHistory()
      await writeOutsideServer("Plan.md", "first")
      const fullPath = join(vaultPath, "Plan.md")

      const failedDelete = startCall().recordChange(
        {
          change: { kind: "deleted", fullPath },
          applyChange: async () => {
            await unlink(fullPath)
            throw failure
          },
        },
        logger,
      )

      await expect(failedDelete).rejects.toBe(failure)
      expect(readEarlierTexts("Plan.md")).toEqual(["first"])
    })

    it("keeps the record of a move whose new file was made all the same", async () => {
      const { describeHistory, startCall, vaultPath, writeOutsideServer } =
        await createTestHistory()
      await writeOutsideServer("Old.md", "[[a]]")

      const failedMove = startCall("vault_move_note").recordChange(
        {
          change: {
            kind: "moved",
            fullPath: join(vaultPath, "Old.md"),
            newFullPath: join(vaultPath, "New.md"),
            newContent: "[[b]]",
          },
          applyChange: async () => {
            await writeOutsideServer("New.md", "[[b]]")
            throw failure
          },
        },
        logger,
      )

      await expect(failedMove).rejects.toBe(failure)
      expect(describeHistory("New.md")).toEqual([
        {
          changeKind: "moved",
          path: "Old.md",
          newPath: "New.md",
          tool: "vault_move_note",
          earlierText: "[[a]]",
        },
      ])
    })

    it("takes the record of a letter-case rename back when the file still has its old name", async () => {
      const { describeHistory, startCall, vaultPath, writeOutsideServer } =
        await createTestHistory()
      await writeOutsideServer("plan.md", "text")
      await openUnderBothNames({ vaultPath, storedName: "plan.md", otherName: "Plan.md" })

      const failedRename = startCall("vault_move_note").recordChange(
        {
          change: {
            kind: "moved",
            fullPath: join(vaultPath, "plan.md"),
            newFullPath: join(vaultPath, "Plan.md"),
          },
          applyChange: () => Promise.reject(failure),
        },
        logger,
      )

      await expect(failedRename).rejects.toBe(failure)
      expect(describeHistory("plan.md")).toEqual([])
    })

    it("keeps the record of a letter-case rename that was made all the same", async () => {
      const { describeHistory, startCall, vaultPath, writeOutsideServer } =
        await createTestHistory()
      await writeOutsideServer("plan.md", "text")
      const fullPath = join(vaultPath, "plan.md")
      const newFullPath = join(vaultPath, "Plan.md")

      const failedRename = startCall("vault_move_note").recordChange(
        {
          change: { kind: "moved", fullPath, newFullPath },
          applyChange: async () => {
            // By way of another name, as the server does it, because a disk that
            // ignores letter case can take the direct rename for no change
            await rename(fullPath, join(vaultPath, "parked.md"))
            await rename(join(vaultPath, "parked.md"), newFullPath)
            await openUnderBothNames({ vaultPath, storedName: "Plan.md", otherName: "plan.md" })
            throw failure
          },
        },
        logger,
      )

      await expect(failedRename).rejects.toBe(failure)
      expect(describeHistory("Plan.md")).toEqual([
        {
          changeKind: "moved",
          path: "plan.md",
          newPath: "Plan.md",
          tool: "vault_move_note",
          earlierText: "text",
        },
      ])
    })

    it("keeps the record when another program saves under the old name during a failed letter-case rename", async () => {
      const { readEarlierTexts, startCall, vaultPath, writeOutsideServer } =
        await createTestHistory()
      await writeOutsideServer("plan.md", "first")
      await openUnderBothNames({ vaultPath, storedName: "plan.md", otherName: "Plan.md" })

      // A letter-case rename records its move without new content, as the mover does
      const failedMove = startCall("vault_move_note").recordChange(
        {
          change: {
            kind: "moved",
            fullPath: join(vaultPath, "plan.md"),
            newFullPath: join(vaultPath, "Plan.md"),
          },
          applyChange: async () => {
            await writeOutsideServer("plan.md", "second")
            throw failure
          },
        },
        logger,
      )

      await expect(failedMove).rejects.toBe(failure)
      expect(readEarlierTexts("plan.md")).toEqual(["first"])
    })

    it("records no move of a file that another program removed first", async () => {
      const { history, startCall, vaultPath } = await createTestHistory()

      const failedMove = startCall("vault_move_note").recordChange(
        {
          change: {
            kind: "moved",
            fullPath: join(vaultPath, "Old.md"),
            newFullPath: join(vaultPath, "New.md"),
          },
          applyChange: () => Promise.reject(failure),
        },
        logger,
      )

      await expect(failedMove).rejects.toBe(failure)
      expect(history.listRecentOperations({ limit: 20, notesOnly: false }, logger).total).toBe(0)
    })

    it("keeps the record of a new file that was made all the same", async () => {
      const { describeHistory, startCall, vaultPath, writeOutsideServer } =
        await createTestHistory()

      const failedCreate = startCall().recordChange(
        {
          change: { kind: "saved", fullPath: join(vaultPath, "Plan.md"), content: "ours" },
          applyChange: async () => {
            await writeOutsideServer("Plan.md", "ours")
            throw failure
          },
        },
        logger,
      )

      await expect(failedCreate).rejects.toBe(failure)
      expect(describeHistory("Plan.md")).toEqual([
        { changeKind: "created", path: "Plan.md", tool: "vault_write_note", earlierText: null },
      ])
    })

    it("records no creation when another program made the file first", async () => {
      const { history, startCall, vaultPath, writeOutsideServer } = await createTestHistory()

      const failedCreate = startCall().recordChange(
        {
          change: { kind: "saved", fullPath: join(vaultPath, "Plan.md"), content: "ours" },
          applyChange: async () => {
            await writeOutsideServer("Plan.md", "from another device")
            throw failure
          },
        },
        logger,
      )

      await expect(failedCreate).rejects.toBe(failure)
      expect(history.listFileVersions("Plan.md", logger)).toEqual([])
    })
  })

  describe("a move", () => {
    it("records both paths, and the old file's removal only once", async () => {
      const { history, readEarlierTexts, startCall, vaultPath, writeOutsideServer } =
        await createTestHistory()
      await writeOutsideServer("Old.md", "[[a]]")
      const recorder = startCall("vault_move_note")
      const oldFullPath = join(vaultPath, "Old.md")
      const newFullPath = join(vaultPath, "New.md")

      await recorder.recordChange(
        {
          change: { kind: "moved", fullPath: oldFullPath, newFullPath, newContent: "[[b]]" },
          applyChange: () => writeFile(newFullPath, "[[b]]"),
        },
        logger,
      )
      await recorder.recordChange(
        {
          change: { kind: "deleted", fullPath: oldFullPath },
          applyChange: () => unlink(oldFullPath),
        },
        logger,
      )

      const { operations, total } = history.listRecentOperations(
        { limit: 20, notesOnly: false },
        logger,
      )
      expect(total).toBe(1)
      const files = history.listOperationFiles(
        { operationId: operations[0]?.operationId ?? "", notesOnly: false },
        logger,
      )
      expect(files).toEqual([
        {
          changeKind: "moved",
          path: "Old.md",
          newPath: "New.md",
          operation: files[0]?.operation,
          earlierText: { textId: 1, byteLength: 5 },
          modeBefore: 0o644,
        },
      ])
      expect(readEarlierTexts("New.md")).toEqual(["[[a]]"])
    })

    it("keeps a text that landed at the old path during the move, as an operation of its own", async () => {
      const { history, readEarlierTexts, startCall, vaultPath, writeOutsideServer } =
        await createTestHistory()
      await writeOutsideServer("Old.md", "moved text")
      const recorder = startCall("vault_move_note")
      const oldFullPath = join(vaultPath, "Old.md")
      const newFullPath = join(vaultPath, "New.md")

      await recorder.recordChange(
        {
          change: { kind: "moved", fullPath: oldFullPath, newFullPath, newContent: "moved text" },
          applyChange: () => writeFile(newFullPath, "moved text"),
        },
        logger,
      )
      await writeOutsideServer("Old.md", "edited on the phone")
      await recorder.recordChange(
        {
          change: { kind: "deleted", fullPath: oldFullPath },
          applyChange: () => unlink(oldFullPath),
        },
        logger,
      )

      expect(readEarlierTexts("Old.md")).toEqual(["edited on the phone", "moved text"])
      expect(readEarlierTexts("New.md")).toEqual(["moved text"])
      expect(history.listRecentOperations({ limit: 20, notesOnly: false }, logger).total).toBe(2)
    })

    it("records no delete when another program removed the old file during the move", async () => {
      const { describeHistory, moveFile, startCall, vaultPath, writeOutsideServer } =
        await createTestHistory()
      await writeOutsideServer("Old.md", "moved text")
      const recorder = startCall("vault_move_note")
      const oldFullPath = join(vaultPath, "Old.md")
      await moveFile({ oldPath: "Old.md", newPath: "New.md" }, recorder)

      const failedDelete = recorder.recordChange(
        {
          change: { kind: "deleted", fullPath: oldFullPath },
          applyChange: () => unlink(oldFullPath),
        },
        logger,
      )

      await expect(failedDelete).rejects.toMatchObject({ code: "ENOENT", syscall: "unlink" })
      expect(describeHistory("Old.md")).toEqual([
        {
          changeKind: "moved",
          path: "Old.md",
          newPath: "New.md",
          tool: "vault_move_note",
          earlierText: "moved text",
        },
      ])
    })

    it("sees a later change to a moved image, which it does not read", async () => {
      const { isUnchangedSinceLastRecord, startCall, vaultPath, writeOutsideServer } =
        await createTestHistory()
      await writeOutsideServer("photo.png", Buffer.from([0x89, 0x50, 0x00]))
      const oldFullPath = join(vaultPath, "photo.png")
      const newFullPath = join(vaultPath, "picture.png")

      await startCall("vault_move_file").recordChange(
        {
          change: { kind: "moved", fullPath: oldFullPath, newFullPath },
          applyChange: async () => {
            await link(oldFullPath, newFullPath)
            await unlink(oldFullPath)
          },
        },
        logger,
      )

      expect(await isUnchangedSinceLastRecord("picture.png")).toBe(true)
      await writeOutsideServer("picture.png", Buffer.from([0x89, 0x50, 0x00, 0x01]))
      expect(await isUnchangedSinceLastRecord("picture.png")).toBe(false)
    })

    it("records a letter-case rename under the spelling that was asked for", async () => {
      const { describeHistory, moveFile, vaultPath, writeOutsideServer } = await createTestHistory()
      await writeOutsideServer("plan.md", "text")
      await openUnderBothNames({ vaultPath, storedName: "plan.md", otherName: "Plan.md" })

      await moveFile({ oldPath: "plan.md", newPath: "Plan.md" })

      expect(describeHistory("Plan.md")).toEqual([
        {
          changeKind: "moved",
          path: "plan.md",
          newPath: "Plan.md",
          tool: "vault_move_note",
          earlierText: "text",
        },
      ])
    })
  })
})
