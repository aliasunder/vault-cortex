import { describe, expect, it, onTestFinished, vi } from "vitest"
import {
  chmod,
  link,
  readdir,
  readFile,
  rename,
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
import { logger } from "../../../../logger.js"
import { tempDiskIgnoresLetterCase } from "../../../../__tests__/helpers/temp-disk-ignores-letter-case.js"
import { UUID_PATTERN } from "../../../../__tests__/helpers/uuid-pattern.js"
import { runsAsRoot } from "../../../../__tests__/runs-as-root.js"
import { captureRejection } from "../../__tests__/helpers/capture-rejection.js"
import { stubFolderListing } from "../../__tests__/helpers/stub-entry-identity.js"
import { EarlierTextNotKeptError } from "../change-recorder.js"
import type { VaultChange } from "../change-recorder.js"
import { MAX_KEPT_FILE_BYTES } from "../file-state.js"
import { openHistoryFile } from "../history-file.js"
import type { HistoryFile } from "../history-file.js"
import { createHistoryRecorder } from "../history-recorder.js"
import { createTestHistory } from "./helpers/create-test-history.js"

/** For a recorder in a test that never needs an expiry. */
const startExpiry = (): Promise<void> => Promise.resolve()

const createFailingHistoryFile = (error: Error): HistoryFile => ({
  run: () => {
    throw error
  },
  removeDamagedCopyBefore: () => {},
  remove: () => {},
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

describe("history recorder", () => {
  it("records an edit with its text, its source and its time", async () => {
    const { history, save, writeOutside, vaultPath } = await createTestHistory()
    await writeOutside("Projects/Plan.md", "first")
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

    await save("Projects/Plan.md", "second", recorder)

    expect(history.listVersions("Projects/Plan.md", logger)).toEqual([
      {
        change: "edited",
        path: "Projects/Plan.md",
        operation: {
          operationId: expect.stringMatching(UUID_PATTERN),
          startedAt: callTime.toMillis(),
          tool: "vault_patch_note",
          member: "sam",
          app: "claude-ai",
        },
        earlierText: { textId: 1, bytes: 5 },
        modeBefore: 0o640,
      },
    ])
    expect(history.readText(1, logger).toString()).toBe("first")
  })

  it("cuts a long app name", async () => {
    const { history, save } = await createTestHistory()
    const recorder = history.startRecorder({
      tool: "vault_write_note",
      member: undefined,
      app: "a".repeat(150),
    })

    await save("Plan.md", "text", recorder)

    expect(history.listVersions("Plan.md", logger)[0]?.operation.app).toBe("a".repeat(100))
  })

  it("records a created file without an earlier text", async () => {
    const { history, save } = await createTestHistory()

    await save("Plan.md", "first")

    expect(history.listVersions("Plan.md", logger)).toEqual([
      {
        change: "created",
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
    const { history, save, writeOutside } = await createTestHistory()
    await writeOutside("Plan.md", "same")

    await save("Plan.md", "same")

    expect(history.listOperations({ limit: 20, notesOnly: false }, logger)).toEqual({
      operations: [],
      total: 0,
    })
  })

  it("keeps a deleted note's text", async () => {
    const { deleteFile, describeHistory, writeOutside } = await createTestHistory()
    await writeOutside("Plan.md", "gone")

    await deleteFile("Plan.md")

    expect(describeHistory("Plan.md")).toEqual([
      { change: "deleted", path: "Plan.md", tool: "vault_delete_note", earlierText: "gone" },
    ])
  })

  it("keeps a note with bytes that are not UTF-8 as they are", async () => {
    const { history, save, writeOutside } = await createTestHistory()
    const bytes = Buffer.from([0x63, 0x61, 0x66, 0xe9, 0x0d, 0x0a])
    await writeOutside("Plan.md", bytes)

    await save("Plan.md", "café\n")

    expect(history.readText(1, logger)).toEqual(bytes)
  })

  it("keeps a note of any size, and another text file only up to the limit", async () => {
    const { history, save, writeOutside } = await createTestHistory()
    const largeText = "x".repeat(MAX_KEPT_FILE_BYTES + 1)
    await writeOutside("Large.md", largeText)
    await writeOutside("large.csv", largeText)
    await writeOutside("fits.csv", largeText.slice(1))

    await save("Large.md", "small")
    await save("large.csv", "small")
    await save("fits.csv", "small")

    const readEarlierBytes = (path: string): number | undefined => {
      return history.listVersions(path, logger)[0]?.earlierText?.bytes
    }
    expect(readEarlierBytes("Large.md")).toBe(MAX_KEPT_FILE_BYTES + 1)
    expect(readEarlierBytes("large.csv")).toBeUndefined()
    expect(readEarlierBytes("fits.csv")).toBe(MAX_KEPT_FILE_BYTES)
  })

  it("records a file that is no text without its bytes", async () => {
    const { describeHistory, save, writeOutside } = await createTestHistory()
    await writeOutside("photo.png", Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x00, 0x01]))

    await save("photo.png", Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x00, 0x02]))

    expect(describeHistory("photo.png")).toEqual([
      { change: "edited", path: "photo.png", tool: "vault_write_note", earlierText: null },
    ])
  })

  it("follows a symlinked note to the text it shows", async () => {
    const { readEarlierTexts, save, vaultPath, writeOutside } = await createTestHistory()
    await writeOutside("Real.md", "through the link")
    await symlink(join(vaultPath, "Real.md"), join(vaultPath, "Linked.md"))

    await save("Linked.md", "new")

    expect(readEarlierTexts("Linked.md")).toEqual(["through the link"])
  })

  it("keeps an edit through a second spelling in the history of the stored name", async () => {
    const { describeHistory, save, vaultPath, writeOutside } = await createTestHistory()
    await writeOutside("Plan.md", "first")
    await openUnderBothNames({ vaultPath, storedName: "Plan.md", otherName: "plan.md" })

    await save("plan.md", "second")

    expect(describeHistory("Plan.md")).toEqual([
      { change: "edited", path: "Plan.md", tool: "vault_write_note", earlierText: "first" },
    ])
  })

  it("leaves the file as it is when its text cannot be kept", async () => {
    const { vaultPath, writeOutside } = await createTestHistory()
    await writeOutside("Plan.md", "first")
    const saveWith = (error: Error): Promise<unknown> => {
      const recorder = createHistoryRecorder({
        vaultRoot: vaultPath,
        historyFile: createFailingHistoryFile(error),
        maxBytes: 500_000_000,
        startExpiry,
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
    const { dbPath, history, readEarlierTexts, save, vaultPath, writeOutside } =
      await createTestHistory()
    await writeOutside("Old.md", "old")
    await save("Old.md", "new")
    await writeOutside("Plan.md", "first")
    const historyFile = openHistoryFile(dbPath, logger)
    const removeOperation = vi.fn(() => {
      throw new Database.SqliteError("database or disk is full", "SQLITE_FULL")
    })
    const recorder = createHistoryRecorder({
      vaultRoot: vaultPath,
      historyFile: {
        ...historyFile,
        run: (work, workLogger) => {
          return historyFile.run((store) => work({ ...store, removeOperation }), workLogger)
        },
      },
      maxBytes: 1,
      startExpiry,
      source: { tool: "vault_write_note", member: undefined, app: undefined },
    })

    await save("Plan.md", "second", recorder)

    expect(removeOperation).toHaveBeenCalledTimes(1)
    expect(await readFile(join(vaultPath, "Plan.md"), "utf8")).toBe("second")
    expect(readEarlierTexts("Plan.md")).toEqual(["first"])
    expect(history.listOperations({ limit: 20, notesOnly: false }, logger).total).toBe(2)
  })

  it("starts no expiry when removing the oldest operation was all it could do", async () => {
    const { dbPath, history, save, startCall, vaultPath } = await createTestHistory()
    await save("Old.md", "text", startCall("old create"))
    const startExpiry = vi.fn(() => Promise.resolve())
    const recorder = createHistoryRecorder({
      vaultRoot: vaultPath,
      historyFile: openHistoryFile(dbPath, logger),
      maxBytes: 1,
      startExpiry,
      source: { tool: "new create", member: undefined, app: undefined },
    })

    await save("New.md", "text", recorder)

    const { operations } = history.listOperations({ limit: 20, notesOnly: false }, logger)
    expect(operations.map(({ tool }) => tool)).toEqual(["new create"])
    expect(startExpiry).not.toHaveBeenCalled()
  })

  it("keeps the change's text in a new file when making room finds the old one damaged", async () => {
    const { dbPath, vaultPath, writeOutside, save } = await createTestHistory()
    await writeOutside("Old.md", "old")
    await save("Old.md", "new")
    await writeOutside("Plan.md", "first")
    const historyFile = openHistoryFile(dbPath, logger)
    const removeOperation = vi.fn(() => {
      throw new Database.SqliteError("database disk image is malformed", "SQLITE_CORRUPT")
    })
    const recorder = createHistoryRecorder({
      vaultRoot: vaultPath,
      historyFile: {
        ...historyFile,
        run: (work, workLogger) => {
          return historyFile.run((store) => work({ ...store, removeOperation }), workLogger)
        },
      },
      maxBytes: 1,
      startExpiry,
      source: { tool: "vault_write_note", member: undefined, app: undefined },
    })

    await save("Plan.md", "second", recorder)

    expect(removeOperation).toHaveBeenCalledTimes(1)
    const changes = historyFile.run((store) => store.listChangesOfPath("Plan.md"), logger)
    expect(changes.map(({ earlierBytes }) => earlierBytes)).toEqual([5])
    expect(historyFile.run((store) => store.countOperations({ notesOnly: false }), logger)).toBe(1)
  })

  it.skipIf(runsAsRoot)(
    "deletes a file it may not read without its text, and refuses such a note",
    async () => {
      const { deleteFile, describeHistory, vaultPath, writeOutside } = await createTestHistory()
      await writeOutside("private.csv", "a,b")
      await writeOutside("Private.md", "secret")
      await chmod(join(vaultPath, "private.csv"), 0o000)
      await chmod(join(vaultPath, "Private.md"), 0o000)

      await deleteFile("private.csv")
      const refusal = await captureRejection(deleteFile("Private.md"))

      expect(refusal).toMatchObject({ code: "EACCES", syscall: "open" })
      expect(describeHistory("private.csv")).toEqual([
        { change: "deleted", path: "private.csv", tool: "vault_delete_note", earlierText: null },
      ])
      expect(await readdir(vaultPath)).toEqual(["Private.md"])
    },
  )

  it.skipIf(runsAsRoot)("moves a file it may not read, without its text", async () => {
    const { describeHistory, moveFile, vaultPath, writeOutside } = await createTestHistory()
    await writeOutside("private.csv", "a,b")
    await chmod(join(vaultPath, "private.csv"), 0o000)

    await moveFile({ oldPath: "private.csv", newPath: "moved.csv" })

    expect(describeHistory("moved.csv")).toEqual([
      {
        change: "moved",
        path: "private.csv",
        newPath: "moved.csv",
        tool: "vault_move_note",
        earlierText: null,
      },
    ])
    expect(await readdir(vaultPath)).toEqual(["moved.csv"])
  })

  it.skipIf(runsAsRoot).each([{ path: "private.csv" }, { path: "Private.canvas" }])(
    "refuses a save over $path, which it may not read, before the save is made",
    async ({ path }) => {
      const { describeHistory, startCall, vaultPath, writeOutside } = await createTestHistory()
      const fullPath = join(vaultPath, path)
      await writeOutside(path, "{}")
      await chmod(fullPath, 0o000)
      const applyChange = vi.fn<() => Promise<void>>()

      const refusal = await captureRejection(
        startCall().recordChange(
          { change: { kind: "saved", fullPath, content: "new" }, applyChange },
          logger,
        ),
      )

      expect(refusal).toMatchObject({ code: "EACCES", syscall: "open", path: fullPath })
      expect(applyChange).not.toHaveBeenCalled()
      expect(describeHistory(path)).toEqual([])
    },
  )

  it("lets a change go ahead that loses no text when it cannot be recorded", async () => {
    const { vaultPath, writeOutside } = await createTestHistory()
    const imageBytes = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x00])
    await writeOutside("dot.png", imageBytes)
    const recorder = createHistoryRecorder({
      vaultRoot: vaultPath,
      historyFile: createFailingHistoryFile(
        new Database.SqliteError("database or disk is full", "SQLITE_FULL"),
      ),
      maxBytes: 500_000_000,
      startExpiry,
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
      const { history, startCall, vaultPath, writeOutside } = await createTestHistory()
      await writeOutside("Plan.md", "first")

      const failedSave = startCall().recordChange(
        {
          change: { kind: "saved", fullPath: join(vaultPath, "Plan.md"), content: "second" },
          applyChange: () => Promise.reject(failure),
        },
        logger,
      )

      await expect(failedSave).rejects.toBe(failure)
      expect(history.listOperations({ limit: 20, notesOnly: false }, logger).total).toBe(0)
    })

    it.skipIf(runsAsRoot).each([
      {
        label: "delete",
        describeChange: (vaultPath: string): VaultChange => {
          return { kind: "deleted", fullPath: join(vaultPath, "private.csv") }
        },
      },
      {
        label: "move",
        describeChange: (vaultPath: string): VaultChange => {
          return {
            kind: "moved",
            fullPath: join(vaultPath, "private.csv"),
            newFullPath: join(vaultPath, "moved.csv"),
          }
        },
      },
    ])(
      "takes back the record of a $label of a file it may not read",
      async ({ describeChange }) => {
        const { history, startCall, vaultPath, writeOutside } = await createTestHistory()
        await writeOutside("private.csv", "a,b")
        await chmod(join(vaultPath, "private.csv"), 0o000)
        const countOperations = (): number => {
          return history.listOperations({ limit: 20, notesOnly: false }, logger).total
        }
        const applyChange = vi.fn(() => {
          // The record is written before the change is made
          expect(countOperations()).toBe(1)
          return Promise.reject(failure)
        })

        const failedChange = startCall().recordChange(
          { change: describeChange(vaultPath), applyChange },
          logger,
        )

        await expect(failedChange).rejects.toBe(failure)
        expect(countOperations()).toBe(0)
      },
    )

    it("keeps the records of the files the call changed before the one that failed", async () => {
      const { describeHistory, save, startCall, vaultPath, writeOutside } =
        await createTestHistory()
      await writeOutside("A.md", "a")
      await writeOutside("B.md", "b")
      const recorder = startCall("vault_rename_tag")
      await save("A.md", "a2", recorder)

      const failedSave = recorder.recordChange(
        {
          change: { kind: "saved", fullPath: join(vaultPath, "B.md"), content: "b2" },
          applyChange: () => Promise.reject(failure),
        },
        logger,
      )

      await expect(failedSave).rejects.toBe(failure)
      expect(describeHistory("A.md")).toEqual([
        { change: "edited", path: "A.md", tool: "vault_rename_tag", earlierText: "a" },
      ])
      expect(describeHistory("B.md")).toEqual([])
    })

    it("throws the change's own error when its record cannot be taken back", async () => {
      const { dbPath, vaultPath, writeOutside } = await createTestHistory()
      await writeOutside("Plan.md", "first")
      const historyFile = openHistoryFile(dbPath, logger)
      const removeChange = vi.fn(() => {
        throw new Database.SqliteError("database or disk is full", "SQLITE_FULL")
      })
      const recorder = createHistoryRecorder({
        vaultRoot: vaultPath,
        historyFile: {
          ...historyFile,
          run: (work, workLogger) => {
            return historyFile.run((store) => work({ ...store, removeChange }), workLogger)
          },
        },
        maxBytes: 500_000_000,
        startExpiry,
        source: { tool: "vault_write_note", member: undefined, app: undefined },
      })

      const failedSave = recorder.recordChange(
        {
          change: { kind: "saved", fullPath: join(vaultPath, "Plan.md"), content: "second" },
          applyChange: () => Promise.reject(failure),
        },
        logger,
      )

      await expect(failedSave).rejects.toBe(failure)
      expect(removeChange).toHaveBeenCalledTimes(1)
    })

    it("keeps the text again when the same call tries the change once more", async () => {
      const { readEarlierTexts, save, startCall, vaultPath, writeOutside } =
        await createTestHistory()
      await writeOutside("Plan.md", "first")
      const recorder = startCall()
      const failedSave = recorder.recordChange(
        {
          change: { kind: "saved", fullPath: join(vaultPath, "Plan.md"), content: "second" },
          applyChange: () => Promise.reject(failure),
        },
        logger,
      )
      await expect(failedSave).rejects.toBe(failure)

      await save("Plan.md", "second", recorder)

      expect(readEarlierTexts("Plan.md")).toEqual(["first"])
    })

    it("keeps the record when the file was changed all the same", async () => {
      const { readEarlierTexts, startCall, vaultPath, writeOutside } = await createTestHistory()
      await writeOutside("Plan.md", "first")

      const failedSave = startCall().recordChange(
        {
          change: { kind: "saved", fullPath: join(vaultPath, "Plan.md"), content: "second" },
          applyChange: async () => {
            await writeOutside("Plan.md", "second")
            throw failure
          },
        },
        logger,
      )

      await expect(failedSave).rejects.toBe(failure)
      expect(readEarlierTexts("Plan.md")).toEqual(["first"])
    })

    it("keeps the record when the file left its path", async () => {
      const { readEarlierTexts, startCall, vaultPath, writeOutside } = await createTestHistory()
      await writeOutside("Plan.md", "first")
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
      const { describeHistory, startCall, vaultPath, writeOutside } = await createTestHistory()
      await writeOutside("Old.md", "[[a]]")

      const failedMove = startCall("vault_move_note").recordChange(
        {
          change: {
            kind: "moved",
            fullPath: join(vaultPath, "Old.md"),
            newFullPath: join(vaultPath, "New.md"),
            newContent: "[[b]]",
          },
          applyChange: async () => {
            await writeOutside("New.md", "[[b]]")
            throw failure
          },
        },
        logger,
      )

      await expect(failedMove).rejects.toBe(failure)
      expect(describeHistory("New.md")).toEqual([
        {
          change: "moved",
          path: "Old.md",
          newPath: "New.md",
          tool: "vault_move_note",
          earlierText: "[[a]]",
        },
      ])
    })

    it("takes the record of a letter-case rename back when the file still has its old name", async () => {
      const { describeHistory, startCall, vaultPath, writeOutside } = await createTestHistory()
      await writeOutside("plan.md", "text")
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
      const { describeHistory, startCall, vaultPath, writeOutside } = await createTestHistory()
      await writeOutside("plan.md", "text")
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
          change: "moved",
          path: "plan.md",
          newPath: "Plan.md",
          tool: "vault_move_note",
          earlierText: "text",
        },
      ])
    })

    it("keeps the record when another program saves under the old name during a failed letter-case rename", async () => {
      const { readEarlierTexts, startCall, vaultPath, writeOutside } = await createTestHistory()
      await writeOutside("plan.md", "first")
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
            await writeOutside("plan.md", "second")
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
      expect(history.listOperations({ limit: 20, notesOnly: false }, logger).total).toBe(0)
    })

    it("keeps the record of a new file that was made all the same", async () => {
      const { describeHistory, startCall, vaultPath, writeOutside } = await createTestHistory()

      const failedCreate = startCall().recordChange(
        {
          change: { kind: "saved", fullPath: join(vaultPath, "Plan.md"), content: "ours" },
          applyChange: async () => {
            await writeOutside("Plan.md", "ours")
            throw failure
          },
        },
        logger,
      )

      await expect(failedCreate).rejects.toBe(failure)
      expect(describeHistory("Plan.md")).toEqual([
        { change: "created", path: "Plan.md", tool: "vault_write_note", earlierText: null },
      ])
    })

    it("records no creation when another program made the file first", async () => {
      const { history, startCall, vaultPath, writeOutside } = await createTestHistory()

      const failedCreate = startCall().recordChange(
        {
          change: { kind: "saved", fullPath: join(vaultPath, "Plan.md"), content: "ours" },
          applyChange: async () => {
            await writeOutside("Plan.md", "from another device")
            throw failure
          },
        },
        logger,
      )

      await expect(failedCreate).rejects.toBe(failure)
      expect(history.listVersions("Plan.md", logger)).toEqual([])
    })
  })

  describe("a move", () => {
    it("records both paths, and the old file's removal only once", async () => {
      const { history, readEarlierTexts, startCall, vaultPath, writeOutside } =
        await createTestHistory()
      await writeOutside("Old.md", "[[a]]")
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

      const { operations, total } = history.listOperations({ limit: 20, notesOnly: false }, logger)
      expect(total).toBe(1)
      const files = history.listOperationFiles(
        { operationId: operations[0]?.operationId ?? "", notesOnly: false },
        logger,
      )
      expect(files).toEqual([
        {
          change: "moved",
          path: "Old.md",
          newPath: "New.md",
          operation: files[0]?.operation,
          earlierText: { textId: 1, bytes: 5 },
          modeBefore: 0o644,
        },
      ])
      expect(readEarlierTexts("New.md")).toEqual(["[[a]]"])
    })

    it("keeps a text that landed at the old path during the move, as an operation of its own", async () => {
      const { history, readEarlierTexts, startCall, vaultPath, writeOutside } =
        await createTestHistory()
      await writeOutside("Old.md", "moved text")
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
      await writeOutside("Old.md", "edited on the phone")
      await recorder.recordChange(
        {
          change: { kind: "deleted", fullPath: oldFullPath },
          applyChange: () => unlink(oldFullPath),
        },
        logger,
      )

      expect(readEarlierTexts("Old.md")).toEqual(["edited on the phone", "moved text"])
      expect(readEarlierTexts("New.md")).toEqual(["moved text"])
      expect(history.listOperations({ limit: 20, notesOnly: false }, logger).total).toBe(2)
    })

    it("records no delete when another program removed the old file during the move", async () => {
      const { describeHistory, moveFile, startCall, vaultPath, writeOutside } =
        await createTestHistory()
      await writeOutside("Old.md", "moved text")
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
          change: "moved",
          path: "Old.md",
          newPath: "New.md",
          tool: "vault_move_note",
          earlierText: "moved text",
        },
      ])
    })

    it("sees a later change to a moved image, which it does not read", async () => {
      const { isAsLastRecorded, startCall, vaultPath, writeOutside } = await createTestHistory()
      await writeOutside("photo.png", Buffer.from([0x89, 0x50, 0x00]))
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

      expect(await isAsLastRecorded("picture.png")).toBe(true)
      await writeOutside("picture.png", Buffer.from([0x89, 0x50, 0x00, 0x01]))
      expect(await isAsLastRecorded("picture.png")).toBe(false)
    })

    it("records a letter-case rename under the spelling that was asked for", async () => {
      const { describeHistory, moveFile, vaultPath, writeOutside } = await createTestHistory()
      await writeOutside("plan.md", "text")
      await openUnderBothNames({ vaultPath, storedName: "plan.md", otherName: "Plan.md" })

      await moveFile({ oldPath: "plan.md", newPath: "Plan.md" })

      expect(describeHistory("Plan.md")).toEqual([
        {
          change: "moved",
          path: "plan.md",
          newPath: "Plan.md",
          tool: "vault_move_note",
          earlierText: "text",
        },
      ])
    })
  })
})
