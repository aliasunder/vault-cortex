import { DateTime } from "luxon"
import { describe, expect, it, onTestFinished, vi } from "vitest"
import { chmod, link, rename, rm, stat, unlink, utimes } from "node:fs/promises"
import { join } from "node:path"
import { setTimeout as sleep } from "node:timers/promises"
import { logger } from "../../../../logger.js"
import {
  withExclusiveFileLock,
  withExclusiveMultiFileLock,
} from "../../../../utils/file-write-lock.js"
import { stubFolderListing } from "../../__tests__/helpers/stub-entry-identity.js"
import { stubRenameWait } from "../../__tests__/helpers/stub-rename-wait.js"
import { tempDiskIgnoresLetterCase } from "../../../../__tests__/helpers/temp-disk-ignores-letter-case.js"
import { atomicWriteFile } from "../../vault-filesystem.js"
import { createVersionHistory } from "../version-history.js"
import { createRefusingRecorder, textNotKeptMessage } from "./helpers/create-refusing-recorder.js"
import { unrecordedChanges } from "../change-recorder.js"
import { createUndoVault } from "./helpers/create-undo-vault.js"
import type { UndoVault } from "./helpers/create-undo-vault.js"
import { damageFile } from "./helpers/damage-file.js"

// Pass-through spies, so a test can fail one call or stand in for a disk that
// opens one entry under two spellings
vi.mock("node:fs/promises", { spy: true })
vi.mock("../../vault-filesystem.js", { spy: true })
// helpers/stub-rename-wait.ts stubs the wait of a letter-case rename
vi.mock("node:timers/promises", { spy: true })

/** Written as a code point so no invisible literal hides in the source. */
const BOM = String.fromCodePoint(0xfeff)

const NOTHING = {
  undone: [],
  notUndone: [],
  unchangedCount: 0,
  prunedFolderCount: 0,
}

const PNG_BYTES = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x00, 0x01])

/** Stops the clock at a time in epoch milliseconds, which the next calls then start at. */
const startCallsAt = (now: number): void => {
  vi.useFakeTimers({ toFake: ["Date"], now })
  onTestFinished(() => {
    vi.useRealTimers()
  })
}

/** Lets the next calls start five seconds after the files' real times. A note written
 *  in the last two seconds before a move counts as written since. */
const startCallsLater = (): void => {
  startCallsAt(DateTime.now().plus({ seconds: 5 }).toMillis())
}

/** Makes the saves of one file fail until the returned function is called. By name
 *  and not by turn, because several files are saved at once. */
const failSavesOf = async (fileName: string, error: Error): Promise<() => void> => {
  const { atomicWriteFile: writeForReal } = await vi.importActual<
    typeof import("../../vault-filesystem.js")
  >("../../vault-filesystem.js")
  vi.mocked(atomicWriteFile).mockImplementation(async (params, writeLogger) => {
    if (params.filePath.endsWith(fileName)) throw error
    return writeForReal(params, writeLogger)
  })
  const saveForReal = (): void => {
    vi.mocked(atomicWriteFile).mockImplementation(writeForReal)
  }
  onTestFinished(saveForReal)
  return saveForReal
}

describe("undoing a tag merge", () => {
  const TAGGED_VAULT = {
    "Both tags.md": "---\ntags: [draft, review, z]\n---\nText #draft and #review.\n",
    "Nested.md": "---\ntags:\n  - draft/first # keep\nid: 007\n---\n#draft/second\n",
    "Windows.md": "---\r\ntags: [Draft]\r\n---\r\nLine #draft\r\nno end",
    "Marked.md": `${BOM}#draft at the start\n`,
    "Sub/Review only.md": "---\ntags: [review]\n---\n#review stays\n",
    "Untagged.md": "No tag here.\n",
  }

  it("gives every note its exact text back, and touches no other", async () => {
    const vault = await createUndoVault(TAGGED_VAULT)
    const vaultBefore = await vault.readVault()
    const untouchedPath = join(vault.vaultPath, "Sub/Review only.md")
    await utimes(untouchedPath, 1, 1)
    const mergeId = await vault.renameTag({ from: "draft", to: "review" })
    const vaultAfterMerge = await vault.readVault()

    const result = await vault.undo(mergeId)

    expect(vaultAfterMerge).not.toEqual(vaultBefore)
    expect(await vault.readVault()).toEqual(vaultBefore)
    expect((await stat(untouchedPath)).mtimeMs).toBe(1000)
    expect(result).toEqual({
      ...NOTHING,
      undone: [
        { path: "Both tags.md", action: "text_restored" },
        { path: "Marked.md", action: "text_restored" },
        { path: "Nested.md", action: "text_restored" },
        { path: "Windows.md", action: "text_restored" },
      ],
    })
  })

  it("previews the same files, and changes nothing", async () => {
    const vault = await createUndoVault(TAGGED_VAULT)
    const mergeId = await vault.renameTag({ from: "draft", to: "review" })
    await vault.writeOutside("Nested.md", "#review and later work\n")
    const vaultAfterMerge = await vault.readVault()

    const preview = await vault.preview(mergeId)

    expect(await vault.readVault()).toEqual(vaultAfterMerge)
    expect(vault.findNewestOperationId()).toBe(mergeId)
    expect(await vault.undo(mergeId)).toEqual(preview)
  })

  it("leaves a note alone that was changed since, also after a preview", async () => {
    const vault = await createUndoVault(TAGGED_VAULT)
    const mergeId = await vault.renameTag({ from: "draft", to: "review" })
    await vault.writeOutside("Nested.md", "#review and later work\n")
    const preview = await vault.preview(mergeId)
    await vault.writeOutside("Windows.md", "changed after the preview")

    const result = await vault.undo(mergeId)

    expect(preview.notUndone).toEqual([{ path: "Nested.md", reason: "it was changed since" }])
    expect(result).toEqual({
      ...NOTHING,
      undone: [
        { path: "Both tags.md", action: "text_restored" },
        { path: "Marked.md", action: "text_restored" },
      ],
      notUndone: [
        { path: "Nested.md", reason: "it was changed since" },
        { path: "Windows.md", reason: "it was changed since" },
      ],
    })
    const vaultNow = await vault.readVault()
    expect(vaultNow["Nested.md"]).toBe("#review and later work\n")
    expect(vaultNow["Windows.md"]).toBe("changed after the preview")
  })

  it("names where a note went that was moved or deleted since", async () => {
    const vault = await createUndoVault(TAGGED_VAULT)
    const mergeId = await vault.renameTag({ from: "draft", to: "review" })
    await vault.move("Nested.md", "Sub/Moved.md")
    await vault.move("Sub/Moved.md", "Sub/Moved again.md")
    await vault.deleteNote("Windows.md")
    await unlink(join(vault.vaultPath, "Marked.md"))

    const { notUndone } = await vault.undo(mergeId)

    expect(notUndone).toEqual([
      { path: "Marked.md", reason: "it is no longer at this path" },
      { path: "Nested.md", reason: 'it is at "Sub/Moved again.md" now' },
      { path: "Windows.md", reason: "it was deleted since" },
    ])
    expect(await vault.readVault()).not.toHaveProperty("Windows.md")
  })

  it("waits for a note that another call is writing, and leaves what that call wrote", async () => {
    const vault = await createUndoVault({ "A.md": "#draft", "B.md": "#draft" })
    const mergeId = await vault.renameTag({ from: "draft", to: "review" })
    const { promise: writeEnds, resolve: endWrite } = Promise.withResolvers<undefined>()
    const otherCall = withExclusiveFileLock(join(vault.vaultPath, "A.md"), async () => {
      await writeEnds
      await vault.writeOutside("A.md", "written by the other call")
    })

    const undo = vault.undo(mergeId)
    await vi.waitFor(async () => {
      expect(await vault.readVault()).toEqual({ "A.md": "#review", "B.md": "#draft" })
    })
    endWrite(undefined)
    await otherCall

    expect(await undo).toEqual({
      ...NOTHING,
      undone: [{ path: "B.md", action: "text_restored" }],
      notUndone: [{ path: "A.md", reason: "it was changed since" }],
    })
    expect(await vault.readVault()).toEqual({
      "A.md": "written by the other call",
      "B.md": "#draft",
    })
  })

  it("puts both notes back whose names share one write lock", async () => {
    // The lock folds "ı" to "i", as it folds letter case
    const vault = await createUndoVault({ "Sinir.md": "#draft one", "Sınır.md": "#draft two" })
    const mergeId = await vault.renameTag({ from: "draft", to: "review" })

    const result = await vault.undo(mergeId)

    expect(result).toEqual({
      ...NOTHING,
      undone: [
        { path: "Sinir.md", action: "text_restored" },
        { path: "Sınır.md", action: "text_restored" },
      ],
    })
    expect(await vault.readVault()).toEqual({ "Sinir.md": "#draft one", "Sınır.md": "#draft two" })
  })

  it("finishes with the same call after some notes could not be written", async () => {
    const vault = await createUndoVault({ "A.md": "#draft", "B.md": "#draft" })
    const mergeId = await vault.renameTag({ from: "draft", to: "review" })
    const diskError = Object.assign(new Error(`EIO: i/o error, rename '${vault.vaultPath}'`), {
      code: "EIO",
    })
    const letSavesSucceed = await failSavesOf("A.md", diskError)

    const firstUndo = await vault.undo(mergeId)
    letSavesSucceed()
    const secondUndo = await vault.undo(mergeId)

    expect(firstUndo.notUndone).toEqual([{ path: "A.md", reason: "it could not be changed (EIO)" }])
    expect(secondUndo).toEqual({
      ...NOTHING,
      undone: [{ path: "A.md", action: "text_restored" }],
      unchangedCount: 1,
    })
    expect(await vault.readVault()).toEqual({ "A.md": "#draft", "B.md": "#draft" })
  })

  it("logs why a note was left alone, and sums up the undo and its preview", async () => {
    const warn = vi.fn()
    const info = vi.fn()
    const vault = await createUndoVault(
      { "A.md": "#draft", "B.md": "#draft" },
      { logger: { ...logger, warn, info } },
    )
    const mergeId = await vault.renameTag({ from: "draft", to: "review" })
    await failSavesOf("A.md", Object.assign(new Error("EIO: i/o error"), { code: "EIO" }))

    await vault.preview(mergeId)
    await vault.undo(mergeId)

    const counts = { operationId: mergeId, unchanged: 0 }
    expect(info).toHaveBeenCalledWith("previewed an undo", { ...counts, undone: 2, notUndone: 0 })
    expect(info).toHaveBeenCalledWith("undid an operation", { ...counts, undone: 1, notUndone: 1 })
    expect(warn).toHaveBeenCalledExactlyOnceWith("undo left a file alone", {
      path: "A.md",
      error: "[Error]: EIO: i/o error",
    })
  })

  it("does nothing when it is repeated", async () => {
    const vault = await createUndoVault({ "A.md": "#draft", "B.md": "#draft" })
    const mergeId = await vault.renameTag({ from: "draft", to: "review" })
    await vault.undo(mergeId)
    const undoId = vault.findNewestOperationId()
    await vault.writeOutside("A.md", "later work")

    const result = await vault.undo(mergeId)

    expect(result).toEqual({
      ...NOTHING,
      notUndone: [{ path: "A.md", reason: "it was changed since" }],
      unchangedCount: 1,
    })
    expect(vault.findNewestOperationId()).toBe(undoId)
    expect(await vault.readVault()).toEqual({ "A.md": "later work", "B.md": "#draft" })
  })

  it("still works after a restart of the server", async () => {
    const vault = await createUndoVault({ "A.md": "#draft" })
    const mergeId = await vault.renameTag({ from: "draft", to: "review" })
    const versionHistory = createVersionHistory(
      { vaultPath: vault.vaultPath, dbPath: vault.dbPath, retentionDays: 30, maxBytes: 1_000_000 },
      logger,
    )

    await vault.undo(mergeId, { versionHistory })

    expect(await vault.readVault()).toEqual({ "A.md": "#draft" })
  })
})

describe("undoing one change", () => {
  it("deletes a note the operation created, unless it was changed since", async () => {
    const vault = await createUndoVault()
    const createId = await vault.writeNote("New.md", "text")
    const otherCreateId = await vault.writeNote("Other.md", "text")
    await vault.writeOutside("Other.md", "later work")

    const result = await vault.undo(createId)
    const otherResult = await vault.undo(otherCreateId)

    expect(result).toEqual({ ...NOTHING, undone: [{ path: "New.md", action: "deleted" }] })
    expect(otherResult).toEqual({
      ...NOTHING,
      notUndone: [{ path: "Other.md", reason: "it was changed since" }],
    })
    expect(await vault.readVault()).toEqual({ "Other.md": "later work" })
  })

  it("keeps a created note that changes between the decision and the delete", async () => {
    const vault = await createUndoVault()
    const createId = await vault.writeNote("New.md", "text")

    const result = await vault.undo(createId, {
      deleteFile: async ({ checkBeforeDelete }) => {
        await vault.writeOutside("New.md", "later work")
        await checkBeforeDelete()
        throw new Error("the check let the delete go on")
      },
    })

    expect(result.notUndone).toEqual([{ path: "New.md", reason: "it was changed since" }])
  })

  // On a disk that ignores letter case, the delete would still find such a note
  it("keeps a created note that gets another name between the decision and the delete", async () => {
    const vault = await createUndoVault()
    const createId = await vault.writeNote("New.md", "text")

    const result = await vault.undo(createId, {
      deleteFile: async ({ checkBeforeDelete }) => {
        await rename(join(vault.vaultPath, "New.md"), join(vault.vaultPath, "Newer.md"))
        await checkBeforeDelete()
        throw new Error("the check let the delete go on")
      },
    })

    expect(result.notUndone).toEqual([{ path: "New.md", reason: "it is no longer at this path" }])
  })

  it("keeps a created note in a protected folder", async () => {
    const vault = await createUndoVault({ "About Me/Me.md": "me" })
    const createId = await vault.writeNote("About Me/New.md", "text")

    const { notUndone } = await vault.undo(createId)

    expect(notUndone).toEqual([
      { path: "About Me/New.md", reason: 'cannot delete protected path "About Me/New.md"' },
    ])
    expect(await vault.readVault()).toHaveProperty(["About Me/New.md"])
  })

  it("counts a created note as unchanged that was deleted outside the server since", async () => {
    const vault = await createUndoVault()
    const createId = await vault.writeNote("New.md", "text")
    await unlink(join(vault.vaultPath, "New.md"))

    expect(await vault.undo(createId)).toEqual({ ...NOTHING, unchangedCount: 1 })
    expect(await vault.readVault()).toEqual({})
  })

  it("names a created note that another call is writing, and does not delete it", async () => {
    const vault = await createUndoVault()
    const createId = await vault.writeNote("New.md", "text")

    const result = await withExclusiveFileLock(join(vault.vaultPath, "New.md"), () => {
      return vault.undo(createId)
    })

    expect(result).toEqual({
      ...NOTHING,
      notUndone: [{ path: "New.md", reason: "concurrent write in progress" }],
    })
    expect(await vault.readVault()).toEqual({ "New.md": "text\n" })
  })

  it("names a created note that is at another path now", async () => {
    const vault = await createUndoVault()
    const createId = await vault.writeNote("New.md", "text")
    await vault.move("New.md", "Moved.md")

    const { notUndone } = await vault.undo(createId)

    expect(notUndone).toEqual([{ path: "New.md", reason: 'it is at "Moved.md" now' }])
  })

  it("creates a deleted note again, byte for byte and with its mode", async () => {
    const vault = await createUndoVault()
    const bytes = Buffer.from([0x23, 0x20, 0xff, 0xfe, 0x0d, 0x0a])
    await vault.writeOutside("Deep/Folder/Odd bytes.md", bytes)
    const fullPath = join(vault.vaultPath, "Deep/Folder/Odd bytes.md")
    await chmod(fullPath, 0o600)
    const vaultBefore = await vault.readVault()
    const deleteId = await vault.deleteNote("Deep/Folder/Odd bytes.md")
    await rm(join(vault.vaultPath, "Deep"), { recursive: true })

    const result = await vault.undo(deleteId)

    expect(result).toEqual({
      ...NOTHING,
      undone: [{ path: "Deep/Folder/Odd bytes.md", action: "created_again" }],
    })
    expect(await vault.readVault()).toEqual(vaultBefore)
    expect((await stat(fullPath)).mode & 0o777).toBe(0o600)
  })

  it("gives a deleted note its old name again, also with a colon, which no new name may hold", async () => {
    const vault = await createUndoVault({ "Plan: draft.md": "text" })
    const deleteId = await vault.deleteNote("Plan: draft.md")

    const result = await vault.undo(deleteId)

    expect(result).toEqual({
      ...NOTHING,
      undone: [{ path: "Plan: draft.md", action: "created_again" }],
    })
    expect(await vault.readVault()).toEqual({ "Plan: draft.md": "text" })
  })

  it("counts a deleted note as unchanged that somebody put back already", async () => {
    const vault = await createUndoVault({ "Plan.md": "text" })
    const deleteId = await vault.deleteNote("Plan.md")
    await vault.writeOutside("Plan.md", "text")

    expect(await vault.undo(deleteId)).toEqual({ ...NOTHING, unchangedCount: 1 })
  })

  it("leaves another file alone that is at a deleted note's path now", async () => {
    const vault = await createUndoVault({ "Plan.md": "old" })
    const deleteId = await vault.deleteNote("Plan.md")
    await vault.writeOutside("Plan.md", "a new note")

    const { notUndone } = await vault.undo(deleteId)

    expect(notUndone).toEqual([{ path: "Plan.md", reason: "another file is at this path now" }])
    expect(await vault.readVault()).toEqual({ "Plan.md": "a new note" })
  })

  it("keeps a file that another program makes while a deleted one is created again", async () => {
    const vault = await createUndoVault({ "Plan.md": "old" })
    const deleteId = await vault.deleteNote("Plan.md")

    const { undone, notUndone } = await vault.undo(deleteId, {
      changeRecorder: {
        ...unrecordedChanges,
        recordChange: async (params, recordLogger) => {
          await vault.writeOutside("Plan.md", "made meanwhile")
          return unrecordedChanges.recordChange(params, recordLogger)
        },
      },
    })

    expect(undone).toEqual([])
    expect(notUndone).toEqual([{ path: "Plan.md", reason: "another file is at this path now" }])
    expect(await vault.readVault()).toEqual({ "Plan.md": "made meanwhile" })
  })

  it("does not take a later file of the same name for one that was deleted in Obsidian", async () => {
    const vault = await createUndoVault({ "Other.md": "another note\n" })
    const createId = await vault.writeNote("New.md", "new")
    await unlink(join(vault.vaultPath, "New.md"))
    await vault.move("Other.md", "New.md")
    await vault.move("New.md", "Sorted.md")

    const result = await vault.undo(createId)

    expect(result).toEqual({ ...NOTHING, unchangedCount: 1 })
  })

  it("leaves images alone whose content no version holds", async () => {
    const vault = await createUndoVault({ "old.png": PNG_BYTES, "gone.png": PNG_BYTES })
    const newBytes = Buffer.concat([PNG_BYTES, Buffer.from([0x02])])
    const operationId = await vault.runCall(async (recorder) => {
      await vault.save("new.png", newBytes, recorder)
      await vault.save("old.png", newBytes, recorder)
      await vault.deleteFile("gone.png", recorder)
    })
    const vaultBefore = await vault.readVault()

    const { undone, notUndone } = await vault.undo(operationId)

    expect(undone).toEqual([])
    expect(notUndone).toEqual([
      { path: "gone.png", reason: "no earlier version of it is kept" },
      { path: "new.png", reason: "no version of it would be kept, so it is not deleted" },
      { path: "old.png", reason: "no earlier version of it is kept" },
    ])
    expect(await vault.readVault()).toEqual(vaultBefore)
  })

  it("says of a replaced image that moved on both where it is and that no version is kept", async () => {
    const vault = await createUndoVault({ "photo.png": PNG_BYTES })
    const newBytes = Buffer.concat([PNG_BYTES, Buffer.from([0x02])])
    const replaceId = await vault.runCall((recorder) => vault.save("photo.png", newBytes, recorder))
    await vault.move("photo.png", "images/photo.png")

    const { notUndone } = await vault.undo(replaceId)

    expect(notUndone).toEqual([
      {
        path: "photo.png",
        reason: 'it is at "images/photo.png" now, and no earlier version of it is kept',
      },
    ])
  })

  it("leaves a folder alone that has an edited file's name now", async () => {
    const vault = await createUndoVault({ Plan: "no extension" })
    const editId = await vault.runCall((recorder) => vault.save("Plan", "changed", recorder))
    await rm(join(vault.vaultPath, "Plan"))
    await vault.writeOutside("Plan/Inside.md", "inside")

    const { notUndone } = await vault.undo(editId)

    expect(notUndone).toEqual([
      {
        path: "Plan",
        reason: "no version of what is there now would be kept, so it is not changed",
      },
    ])
    expect(await vault.readVault()).toEqual({ "Plan/Inside.md": "inside" })
  })

  it("leaves a note alone whose text of now cannot be kept, and says why", async () => {
    const vault = await createUndoVault({ "Plan.md": "first" })
    const editId = await vault.writeNote("Plan.md", "second")

    const result = await vault.undo(editId, { changeRecorder: createRefusingRecorder() })

    expect(result).toEqual({
      ...NOTHING,
      notUndone: [{ path: "Plan.md", reason: textNotKeptMessage("Plan.md") }],
    })
    expect(await vault.readVault()).toEqual({ "Plan.md": "second\n" })
  })

  it("changes nothing with a step the server's owner switched off", async () => {
    const vault = await createUndoVault({ "Edited.md": "a", "Deleted.md": "b" })
    const operationId = await vault.runCall(async (recorder) => {
      await vault.save("Edited.md", "a2", recorder)
      await vault.deleteFile("Deleted.md", recorder)
      await vault.save("Created.md", "c", recorder)
    })
    const vaultBefore = await vault.readVault()

    const { undone, notUndone } = await vault.undo(operationId, { isStepAllowed: () => false })

    expect(undone).toEqual([])
    expect(notUndone).toEqual([
      { path: "Created.md", reason: "this server does not let a client delete it" },
      { path: "Deleted.md", reason: "this server does not let a client write it" },
      { path: "Edited.md", reason: "this server does not let a client write it" },
    ])
    expect(await vault.readVault()).toEqual(vaultBefore)
  })
})

describe("the order of undos", () => {
  it("goes back and forth: an undo, its undo, and the undo again", async () => {
    const vault = await createUndoVault({ "Plan.md": "first" })
    const editId = await vault.writeNote("Plan.md", "second")

    await vault.undo(editId)
    const undoId = vault.findNewestOperationId()
    const afterUndo = await vault.readVault()
    await vault.undo(undoId)
    const afterRedo = await vault.readVault()
    await vault.undo(editId)

    expect(afterUndo).toEqual({ "Plan.md": "first" })
    expect(afterRedo).toEqual({ "Plan.md": "second\n" })
    expect(await vault.readVault()).toEqual({ "Plan.md": "first" })
  })

  it("takes back changes newest first when a text returns to an earlier one", async () => {
    const vault = await createUndoVault({ "Plan.md": "P\n" })
    const operationIds = [
      await vault.writeNote("Plan.md", "S"),
      await vault.writeNote("Plan.md", "P"),
      await vault.writeNote("Plan.md", "S"),
    ]
    const textsAfterUndo: string[] = []

    for (const operationId of operationIds.toReversed()) {
      await vault.undo(operationId)
      textsAfterUndo.push((await vault.readVault())["Plan.md"] ?? "no file")
    }

    expect(textsAfterUndo).toEqual(["P\n", "S\n", "P\n"])
  })

  it("takes the same change back that was made again, and names the file", async () => {
    const vault = await createUndoVault({ "Plan.md": "first" })
    const editId = await vault.writeNote("Plan.md", "second")
    await vault.undo(editId)
    await vault.writeNote("Plan.md", "second")

    const result = await vault.undo(editId)

    expect(result.undone).toEqual([{ path: "Plan.md", action: "text_restored" }])
    expect(await vault.readVault()).toEqual({ "Plan.md": "first" })
  })
})

describe("after a stop of the server between a record and its change", () => {
  /** Records a save that never happens. */
  const recordSaveOnly = (
    vault: UndoVault,
    params: { path: string; content: string; tool?: string },
  ): Promise<string> => {
    const { path, content, tool } = params
    return vault.runCall((recorder) => {
      const change = { kind: "saved" as const, fullPath: join(vault.vaultPath, path), content }
      return recorder.recordChange({ change, applyChange: async () => {} }, logger)
    }, tool)
  }

  it("finds nothing to undo for the change that was not made", async () => {
    const vault = await createUndoVault({ "Plan.md": "first" })
    const editId = await recordSaveOnly(vault, { path: "Plan.md", content: "second" })

    expect(await vault.undo(editId)).toEqual({ ...NOTHING, unchangedCount: 1 })
  })

  it("finishes an undo that was stopped there", async () => {
    const vault = await createUndoVault({ "Plan.md": "first" })
    const editId = await vault.writeNote("Plan.md", "second")
    const stoppedUndo = { path: "Plan.md", content: "first", tool: "vault_undo_operation" }
    await recordSaveOnly(vault, stoppedUndo)

    const { undone } = await vault.undo(editId)

    expect(undone).toEqual([{ path: "Plan.md", action: "text_restored" }])
    expect(await vault.readVault()).toEqual({ "Plan.md": "first" })
  })
})

describe("an operation that cannot be undone now", () => {
  it("is refused when the history does not hold it", async () => {
    const vault = await createUndoVault()

    await expect(vault.undo("unknown")).rejects.toThrow(new Error('no such operation: "unknown"'))
    await expect(vault.preview("unknown")).rejects.toThrow(
      new Error('no such operation: "unknown"'),
    )
  })

  it("is refused when it moved several files, and nothing is changed", async () => {
    const vault = await createUndoVault({ "A.md": "a", "B.md": "b" })
    const operationId = await vault.runCall(async (recorder) => {
      await vault.moveFile({ oldPath: "A.md", newPath: "A2.md" }, recorder)
      await vault.moveFile({ oldPath: "B.md", newPath: "B2.md" }, recorder)
    })

    await expect(vault.undo(operationId)).rejects.toThrow(
      new Error("cannot undo an operation that moved several files, nothing was changed"),
    )
    expect(await vault.readVault()).toEqual({ "A2.md": "a", "B2.md": "b" })
  })

  it("is refused while the call that made it runs", async () => {
    const vault = await createUndoVault({ "Plan.md": "first" })
    const messages: unknown[] = []

    await vault.runCall(async (recorder) => {
      await vault.save("Plan.md", "second", recorder)
      const runningId = recorder.getOperationId() ?? "none"
      const attempts = await Promise.allSettled([vault.undo(runningId), vault.preview(runningId)])
      messages.push(...attempts.map((attempt) => "reason" in attempt && attempt.reason.message))
      messages.push(runningId)
    })

    const [undoMessage, previewMessage, runningId] = messages
    expect(undoMessage).toBe(`operation "${runningId}" is still running or being undone`)
    expect(previewMessage).toBe(undoMessage)
    expect(await vault.readVault()).toEqual({ "Plan.md": "second" })
  })

  it("is refused while another undo of it runs", async () => {
    const vault = await createUndoVault()
    const createId = await vault.writeNote("New.md", "text")
    const { promise: deleteGoesOn, resolve: letDeleteGoOn } = Promise.withResolvers<undefined>()

    const firstUndo = vault.undo(createId, {
      deleteFile: async () => {
        await deleteGoesOn
        return { prunedFolderCount: 0 }
      },
    })
    await expect(vault.undo(createId)).rejects.toThrow(
      new Error(`operation "${createId}" is still running or being undone`),
    )
    letDeleteGoOn(undefined)
    await firstUndo
  })

  it("is not refused while a preview of it runs", async () => {
    const vault = await createUndoVault()
    const createId = await vault.writeNote("New.md", "text")

    const [preview, undo] = await Promise.allSettled([
      vault.preview(createId),
      vault.undo(createId),
    ])

    expect(preview.status).toBe("fulfilled")
    expect(undo).toEqual({
      status: "fulfilled",
      value: { ...NOTHING, undone: [{ path: "New.md", action: "deleted" }] },
    })
  })
})

describe("when the history was replaced after an undo read the operation", () => {
  it("refuses to move another note that is at the new path now", async () => {
    const vault = await createUndoVault({ "A.md": "the moved one\n" })
    const moveId = await vault.move("A.md", "B.md")
    const operationChanges = vault.history.readOperation(moveId, logger)
    await vault.move("B.md", "C.md")
    await vault.writeOutside("B.md", "another note\n")
    damageFile(vault.dbPath)
    // Stands for an undo that read the operation just before the damage
    const versionHistory = { ...vault.history, readOperation: () => operationChanges }

    await expect(vault.undo(moveId, { versionHistory })).rejects.toThrow(
      new Error("the operation is no longer on record"),
    )

    expect(await vault.readVault()).toEqual({
      "B.md": "another note\n",
      "C.md": "the moved one\n",
    })
  })
})

describe("the size limit during an undo", () => {
  it("spares the operation that is being undone", async () => {
    // Each text differs from the others, so each is stored whole
    const createText = (seed: number): string => {
      return Array.from({ length: 4_000 }, (_, index) => {
        return ((index * 7919 + seed * 104_729) % 1_000_003).toString(36)
      }).join(" ")
    }
    const paths = Array.from({ length: 12 }, (_, index) => `Note ${index}.md`)
    const files = Object.fromEntries(paths.map((path, index) => [path, createText(index)]))
    const vault = await createUndoVault(files, { maxBytes: 200_000 })
    const vaultBefore = await vault.readVault()
    const editId = await vault.runCall(async (recorder) => {
      for (const [index, path] of paths.entries()) {
        await vault.save(path, createText(index + 100), recorder)
      }
    })

    const { undone, notUndone } = await vault.undo(editId)

    expect(notUndone).toEqual([])
    expect(undone).toEqual(paths.toSorted().map((path) => ({ path, action: "text_restored" })))
    expect(await vault.readVault()).toEqual(vaultBefore)
  })
})

describe("undoing a move", () => {
  /** Two notes with one name, so that a bare link needs a longer spelling while
   *  the moved one is away. */
  const LINKED_VAULT = {
    "A/Note.md": "I link to [[A/Note]], [here](../Other.md) and [[Other]].\n",
    "C/Note.md": "The other note of that name.\n",
    "Other.md": "Links to [[A/Note|the note]] and ![[A/Note#Part]].\n",
    "A/Bare.md": "A bare [[Note]] and [text](Note.md).\n",
    "Board.canvas":
      '{"nodes":[{"id":"1","type":"file","file":"A/Note.md","x":0,"y":0,"width":1,"height":1},{"id":"2","type":"text","text":"See [[A/Note]]","x":0,"y":0,"width":1,"height":1}],"edges":[]}',
    "Unlinked.md": "No link.\n",
  }

  it("gives every file its exact text back in one operation, which can be undone", async () => {
    const vault = await createUndoVault(LINKED_VAULT)
    const vaultBefore = await vault.readVault()
    const moveId = await vault.move("A/Note.md", "Z/Renamed.md")
    const vaultAfterMove = await vault.readVault()

    const preview = await vault.preview(moveId)
    const vaultAfterPreview = await vault.readVault()
    const result = await vault.undo(moveId)

    expect(vaultAfterPreview).toEqual(vaultAfterMove)
    expect(await vault.readVault()).toEqual(vaultBefore)
    expect(result).toEqual(preview)
    expect(result).toEqual({
      ...NOTHING,
      undone: [
        { path: "Z/Renamed.md", action: "moved_back", pathNow: "A/Note.md" },
        { path: "A/Bare.md", action: "text_restored" },
        { path: "Board.canvas", action: "text_restored" },
        { path: "Other.md", action: "text_restored" },
      ],
    })

    await vault.undo(vault.findNewestOperationId())
    expect(await vault.readVault()).toEqual(vaultAfterMove)
    const { total } = vault.history.listOperations({ limit: 1, notesOnly: false }, logger)
    expect(total).toBe(3)
  })

  it("keeps later edits, and updates the links in them and in later notes", async () => {
    const vault = await createUndoVault(LINKED_VAULT)
    const moveId = await vault.move("A/Note.md", "Z/Renamed.md")
    await vault.writeOutside("Other.md", "Later work, still linking to [[Z/Renamed]].\n")
    await vault.writeOutside("Written since.md", "A new link to [[Renamed]].\n")

    const result = await vault.undo(moveId)

    const vaultNow = await vault.readVault()
    expect(vaultNow["Other.md"]).toBe("Later work, still linking to [[A/Note]].\n")
    expect(vaultNow["Written since.md"]).toBe("A new link to [[Note]].\n")
    expect(vaultNow["A/Bare.md"]).toBe(LINKED_VAULT["A/Bare.md"])
    expect(result).toEqual({
      ...NOTHING,
      undone: [
        { path: "Z/Renamed.md", action: "moved_back", pathNow: "A/Note.md" },
        { path: "A/Bare.md", action: "text_restored" },
        { path: "Board.canvas", action: "text_restored" },
        { path: "Written since.md", action: "links_updated" },
      ],
      notUndone: [
        {
          path: "Other.md",
          reason:
            "it was changed since, so it keeps its text; any link in it to the moved file is updated",
        },
      ],
    })
  })

  it("moves a note back that was edited since, with its edits", async () => {
    const vault = await createUndoVault(LINKED_VAULT)
    const moveId = await vault.move("A/Note.md", "Z/Renamed.md")
    await vault.writeOutside("Z/Renamed.md", "Rewritten since.\n")

    const result = await vault.undo(moveId)

    expect(result.undone.at(0)).toEqual({
      path: "Z/Renamed.md",
      action: "moved_back",
      pathNow: "A/Note.md",
      isAsBefore: false,
    })
    expect((await vault.readVault())["A/Note.md"]).toBe("Rewritten since.\n")
  })

  it("puts a link back that the move changed only to keep it on its file", async () => {
    // A `real.md` under the linking note's folder takes `[[real]]` from `m/real.md`,
    // so the move spells that link out
    const vault = await createUndoVault({
      "m/real.md": "the target\n",
      "q/real.md": "moved under p\n",
      "p/s.md": "[[real]]\n",
    })
    const vaultBefore = await vault.readVault()
    const moveId = await vault.move("q/real.md", "p/x/real.md")
    const linkAfterMove = (await vault.readVault())["p/s.md"]

    await vault.undo(moveId)

    expect(linkAfterMove).toBe("[[m/real]]\n")
    expect(await vault.readVault()).toEqual(vaultBefore)
  })

  it("leaves a note and a canvas as they are whose links reached nothing until the move", async () => {
    const vault = await createUndoVault({
      "Draft.md": "to be renamed\n",
      "Ideas.md": "One day: [[Project X]]\n",
      "Board.canvas":
        '{"nodes":[{"id":"1","type":"text","text":"[[Project X]]","x":0,"y":0,"width":1,"height":1}],"edges":[]}',
    })
    startCallsLater()
    const vaultBefore = await vault.readVault()
    const moveId = await vault.move("Draft.md", "Project X.md")
    await vault.writeOutside("Written since.md", "About [[Project X]]\n")
    // The calls run five seconds ahead, so its real times would lie before the move
    const inAnHour = DateTime.now().plus({ hours: 1 }).toJSDate()
    await utimes(join(vault.vaultPath, "Written since.md"), inAnHour, inAnHour)

    const { undone } = await vault.undo(moveId)

    expect(await vault.readVault()).toEqual({
      ...vaultBefore,
      "Written since.md": "About [[Draft]]\n",
    })
    expect(undone).toEqual([
      { path: "Project X.md", action: "moved_back", pathNow: "Draft.md" },
      { path: "Written since.md", action: "links_updated" },
    ])
  })

  it("counts a note as written since when only its modification time says so", async () => {
    const vault = await createUndoVault({
      "Draft.md": "to be renamed\n",
      "Ideas.md": "One day: [[Project X]]\n",
    })
    // Stands for a FAT disk, whose change time can be the file's creation time
    const inAnHour = DateTime.now().plus({ hours: 1 }).toJSDate()
    await utimes(join(vault.vaultPath, "Ideas.md"), inAnHour, inAnHour)
    startCallsLater()
    const moveId = await vault.move("Draft.md", "Project X.md")

    const { undone } = await vault.undo(moveId)

    expect((await vault.readVault())["Ideas.md"]).toBe("One day: [[Draft]]\n")
    expect(undone).toEqual([
      { path: "Project X.md", action: "moved_back", pathNow: "Draft.md" },
      { path: "Ideas.md", action: "links_updated" },
    ])
  })

  it("counts a note as written since that a program saved with an old modification time", async () => {
    const vault = await createUndoVault({ "Draft.md": "to be renamed\n" })
    const moveId = await vault.move("Draft.md", "Project X.md")
    await vault.writeOutside("Synced since.md", "About [[Project X]]\n")
    const anHourAgo = DateTime.now().minus({ hours: 1 }).toJSDate()
    await utimes(join(vault.vaultPath, "Synced since.md"), anHourAgo, anHourAgo)

    const { undone } = await vault.undo(moveId)

    expect((await vault.readVault())["Synced since.md"]).toBe("About [[Draft]]\n")
    expect(undone).toEqual([
      { path: "Project X.md", action: "moved_back", pathNow: "Draft.md" },
      { path: "Synced since.md", action: "links_updated" },
    ])
  })

  it.each([
    { label: "a note", oldPath: "Plan: draft.md", newPath: "Plan draft.md" },
    { label: "an image", oldPath: "Shot 10:30.png", newPath: "Shot 1030.png" },
    { label: "a note in a folder", oldPath: "At 10:30/Plan.md", newPath: "At 1030/Plan.md" },
  ])(
    "moves $label back to a name with a colon, which no new name may hold",
    async ({ oldPath, newPath }) => {
      const files = { [oldPath]: "content\n", "Index.md": `![[${oldPath}]]\n` }
      const vault = await createUndoVault(files)
      const moveId = await vault.move(oldPath, newPath)
      await rm(join(vault.vaultPath, "At 10:30"), { recursive: true, force: true })

      const result = await vault.undo(moveId)

      expect(result).toEqual({
        ...NOTHING,
        undone: [
          { path: newPath, action: "moved_back", pathNow: oldPath },
          { path: "Index.md", action: "text_restored" },
        ],
      })
      expect(await vault.readVault()).toEqual(files)
    },
  )

  it("leaves a note as it is whose link led nowhere, also when a note of that name was made since", async () => {
    const vault = await createUndoVault({
      "Draft.md": "to be renamed\n",
      "Ideas.md": "One day: [[Project X]]\n",
    })
    startCallsLater()
    const moveId = await vault.move("Draft.md", "Project X.md")
    await vault.writeOutside("Archive/Project X.md", "Made since\n")

    const { undone } = await vault.undo(moveId)

    expect(await vault.readVault()).toEqual({
      "Draft.md": "to be renamed\n",
      "Ideas.md": "One day: [[Project X]]\n",
      "Archive/Project X.md": "Made since\n",
    })
    expect(undone).toEqual([{ path: "Project X.md", action: "moved_back", pathNow: "Draft.md" }])
  })

  it("leaves a link that led nowhere as it is through an undo, its undo and one more", async () => {
    const vault = await createUndoVault({
      "Draft.md": "to be renamed\n",
      "Ideas.md": "One day: [[Project X]]\n",
    })
    startCallsLater()
    const vaultBefore = await vault.readVault()
    const moveId = await vault.move("Draft.md", "Project X.md")
    const vaultMoved = await vault.readVault()

    await vault.undo(moveId)
    expect(await vault.readVault()).toEqual(vaultBefore)
    await vault.undo(vault.findNewestOperationId())
    expect(await vault.readVault()).toEqual(vaultMoved)
    await vault.undo(vault.findNewestOperationId())
    expect(await vault.readVault()).toEqual(vaultBefore)
  })

  it("names no note that the undone operation left as it was, also when it was edited since", async () => {
    const vault = await createUndoVault({
      "Draft.md": "to be renamed\n",
      "Ideas.md": "One day: [[Project X]]\n",
    })
    startCallsLater()
    const moveId = await vault.move("Draft.md", "Project X.md")
    // This undo updates the link in Ideas.md, then puts the exact text back
    await vault.undo(moveId)
    const undoId = vault.findNewestOperationId()
    await vault.writeOutside("Ideas.md", "One day: [[Project X]], and more\n")

    const planned = await vault.preview(undoId)
    const result = await vault.undo(undoId)

    const expectedResult = {
      ...NOTHING,
      undone: [{ path: "Draft.md", action: "moved_back", pathNow: "Project X.md" }],
      unchangedCount: 1,
    }
    expect(planned).toEqual(expectedResult)
    expect(result).toEqual(expectedResult)
    expect(await vault.readVault()).toEqual({
      "Project X.md": "to be renamed\n",
      "Ideas.md": "One day: [[Project X]], and more\n",
    })
  })

  it("keeps what another program saves, right after the move back, to a note whose link led nowhere before the move", async () => {
    const vault = await createUndoVault({
      "Draft.md": "to be renamed\n",
      "Ideas.md": "One day: [[Project X]]\n",
      "Log.md": "Also: [[Project X]]\n",
    })
    startCallsLater()
    const moveId = await vault.move("Draft.md", "Project X.md")

    const result = await vault.undo(moveId, {
      moveFile: async (...moveArguments) => {
        const moveResult = await vault.moveBack(...moveArguments)
        await vault.writeOutside("Ideas.md", "saved in Obsidian meanwhile\n")
        return moveResult
      },
    })

    expect(await vault.readVault()).toEqual({
      "Draft.md": "to be renamed\n",
      "Ideas.md": "saved in Obsidian meanwhile\n",
      "Log.md": "Also: [[Project X]]\n",
    })
    expect(result).toEqual({
      ...NOTHING,
      undone: [
        { path: "Project X.md", action: "moved_back", pathNow: "Draft.md" },
        { path: "Ideas.md", action: "links_updated" },
      ],
    })
  })

  describe("with a Canvas over 5 MiB, of which no text is kept", () => {
    const buildCanvas = (link: string): string => {
      const text = `${link} ${"x".repeat(5 * 1024 * 1024)}`
      return JSON.stringify({
        nodes: [{ id: "1", type: "text", text, x: 0, y: 0, width: 1, height: 1 }],
        edges: [],
      })
    }

    it("names it when only the move back changed a link in it", async () => {
      const vault = await createUndoVault({
        "Draft.md": "to be renamed\n",
        "Big.canvas": buildCanvas("[[Project X]]"),
      })
      startCallsLater()
      const moveId = await vault.move("Draft.md", "Project X.md")

      const { undone } = await vault.undo(moveId)

      expect(undone).toEqual([
        { path: "Project X.md", action: "moved_back", pathNow: "Draft.md" },
        { path: "Big.canvas", action: "links_updated" },
      ])
      const { "Big.canvas": canvasNow = "" } = await vault.readVault()
      expect(JSON.parse(canvasNow)).toEqual(JSON.parse(buildCanvas("[[Draft]]")))
    })

    it("updates the links that the move changed in it", async () => {
      const vault = await createUndoVault({
        "Draft.md": "to be renamed\n",
        "Big.canvas": buildCanvas("[[Draft]]"),
      })
      const moveId = await vault.move("Draft.md", "Plan.md")

      const planned = await vault.preview(moveId)
      const result = await vault.undo(moveId)

      const undone = [
        { path: "Plan.md", action: "moved_back", pathNow: "Draft.md" },
        { path: "Big.canvas", action: "links_updated" },
      ]
      expect(planned).toEqual({ ...NOTHING, undone })
      expect(result).toEqual({ ...NOTHING, undone })
      const { "Big.canvas": canvasNow = "" } = await vault.readVault()
      expect(JSON.parse(canvasNow)).toEqual(JSON.parse(buildCanvas("[[Draft]]")))
    })

    it.each([
      { label: "somebody removed the link", textSince: buildCanvas("no link") },
      { label: "it is no longer valid JSON", textSince: buildCanvas("[[Plan]]").slice(0, -1) },
    ])("does not say that its links were updated when $label since", async ({ textSince }) => {
      const vault = await createUndoVault({
        "Draft.md": "to be renamed\n",
        "Big.canvas": buildCanvas("[[Draft]]"),
      })
      const moveId = await vault.move("Draft.md", "Plan.md")
      await vault.writeOutside("Big.canvas", textSince)

      const result = await vault.undo(moveId)

      expect(result).toEqual({
        ...NOTHING,
        undone: [{ path: "Plan.md", action: "moved_back", pathNow: "Draft.md" }],
        notUndone: [{ path: "Big.canvas", reason: "no earlier version of it is kept" }],
      })
      expect(await vault.readVault()).toEqual({
        "Draft.md": "to be renamed\n",
        "Big.canvas": textSince,
      })
    })

    it("updates the links in one that grew past the limit by the move's longer link", async () => {
      const emptySize = Buffer.byteLength(buildCanvas("[[Draft]]")) - 5 * 1024 * 1024
      const nearLimit = buildCanvas("[[Draft]]").replace("x".repeat(emptySize + 2), "")
      const vault = await createUndoVault({ "Draft.md": "text\n", "Near.canvas": nearLimit })
      const moveId = await vault.move("Draft.md", "A longer name.md")

      const result = await vault.undo(moveId)

      expect(result).toEqual({
        ...NOTHING,
        undone: [
          { path: "A longer name.md", action: "moved_back", pathNow: "Draft.md" },
          { path: "Near.canvas", action: "links_updated" },
        ],
      })
      const { "Near.canvas": canvasNow = "" } = await vault.readVault()
      expect(JSON.parse(canvasNow)).toEqual(JSON.parse(nearLimit))
    })

    it("says that it was deleted since", async () => {
      const vault = await createUndoVault({
        "Draft.md": "to be renamed\n",
        "Big.canvas": buildCanvas("[[Draft]]"),
      })
      const moveId = await vault.move("Draft.md", "Plan.md")
      await vault.deleteFile("Big.canvas")

      const result = await vault.undo(moveId)

      expect(result).toEqual({
        ...NOTHING,
        undone: [{ path: "Plan.md", action: "moved_back", pathNow: "Draft.md" }],
        notUndone: [
          {
            path: "Big.canvas",
            reason: "it was deleted since, and no earlier version of it is kept",
          },
        ],
      })
    })
  })

  it("says why a note keeps its text when the move back changes nothing in it", async () => {
    // The first move takes the name `real`, so the link is spelled out. The move back
    // leaves it, and `[[real]]` would lead to the note made since.
    const vault = await createUndoVault({
      "x/draft.md": "to be moved\n",
      "m/real.md": "the linked note\n",
      "Log.md": "See [[real]]\n",
    })
    const moveId = await vault.move("x/draft.md", "real.md")
    await vault.writeOutside("a/real.md", "made since\n")

    const result = await vault.undo(moveId)

    expect(result).toEqual({
      ...NOTHING,
      undone: [{ path: "real.md", action: "moved_back", pathNow: "x/draft.md" }],
      notUndone: [
        { path: "Log.md", reason: "a link in its earlier text would lead to another file now" },
      ],
    })
    expect((await vault.readVault())["Log.md"]).toBe("See [[m/real]]\n")
  })

  it("says nothing of links in a note that lost its link to the moved one since", async () => {
    const vault = await createUndoVault({ "Draft.md": "text\n", "Log.md": "See [[Draft]]\n" })
    const moveId = await vault.move("Draft.md", "Plan.md")
    await vault.writeOutside("Log.md", "rewritten without a link\n")

    const planned = await vault.preview(moveId)
    const { notUndone } = await vault.undo(moveId)

    // The preview does not look for the link
    expect(planned.notUndone).toEqual([
      {
        path: "Log.md",
        reason:
          "it was changed since, so it keeps its text; any link in it to the moved file is updated",
      },
    ])
    expect(notUndone).toEqual([{ path: "Log.md", reason: "it was changed since" }])
  })

  it("is listed with one change for each file, also for one that it writes twice", async () => {
    // The move back spells `[[note]]` as `[[Note]]`, then the exact text goes back
    const vault = await createUndoVault({ "Note.md": "[[note]]\n", "One.md": "[[note]] one\n" })
    const moveId = await vault.move("Note.md", "Renamed.md")
    await vault.undo(moveId)

    const files = vault.history.listOperationFiles(
      { operationId: vault.findNewestOperationId(), notesOnly: false },
      logger,
    )

    expect(
      files.map(({ operation: _operation, earlierText: _earlierText, ...file }) => file),
    ).toEqual([
      { change: "moved", path: "Renamed.md", newPath: "Note.md", modeBefore: 0o644 },
      { change: "edited", path: "One.md", modeBefore: 0o644 },
    ])
  })

  it("keeps the updated links of a note whose exact text the disk refuses, and finishes the others", async () => {
    // The move back spells `[[note]]` as `[[Note]]`, so both notes need their exact text
    const warn = vi.fn()
    const vault = await createUndoVault(
      { "Note.md": "The note.\n", "One.md": "[[note]] one\n", "Two.md": "[[note]] two\n" },
      { logger: { ...logger, warn } },
    )
    const moveId = await vault.move("Note.md", "Renamed.md")

    const result = await vault.undo(moveId, {
      moveFile: async (...moveArguments) => {
        const moveResult = await vault.moveBack(...moveArguments)
        await failSavesOf("One.md", Object.assign(new Error("EIO: i/o error"), { code: "EIO" }))
        return moveResult
      },
    })

    expect(result).toEqual({
      ...NOTHING,
      undone: [
        { path: "Renamed.md", action: "moved_back", pathNow: "Note.md" },
        { path: "One.md", action: "links_updated" },
        { path: "Two.md", action: "text_restored" },
      ],
    })
    expect(await vault.readVault()).toEqual({
      "Note.md": "The note.\n",
      "One.md": "[[Note]] one\n",
      "Two.md": "[[note]] two\n",
    })
    expect(warn).toHaveBeenCalledExactlyOnceWith("undo could not put a file's exact text back", {
      path: "One.md",
      error: "[Error]: EIO: i/o error",
    })
  })

  it("counts a note as written since whose times lie two seconds before the move", async () => {
    // A FAT disk rounds the time of a write down by up to two seconds, so a note saved
    // right after the move can look like this
    const vault = await createUndoVault({
      "Draft.md": "to be renamed\n",
      "Ideas.md": "One day: [[Project X]]\n",
    })
    const { ctimeMs } = await stat(join(vault.vaultPath, "Ideas.md"))
    startCallsAt(Math.ceil(ctimeMs) + 2_000)
    const moveId = await vault.move("Draft.md", "Project X.md")

    const { undone } = await vault.undo(moveId)

    expect((await vault.readVault())["Ideas.md"]).toBe("One day: [[Draft]]\n")
    expect(undone).toEqual([
      { path: "Project X.md", action: "moved_back", pathNow: "Draft.md" },
      { path: "Ideas.md", action: "links_updated" },
    ])
  })

  it("leaves a note as it is whose times lie 2.1 seconds before the move", async () => {
    const vaultBefore = {
      "Draft.md": "to be renamed\n",
      "Ideas.md": "One day: [[Project X]]\n",
    }
    const vault = await createUndoVault(vaultBefore)
    const { ctimeMs } = await stat(join(vault.vaultPath, "Ideas.md"))
    startCallsAt(Math.ceil(ctimeMs) + 2_100)
    const moveId = await vault.move("Draft.md", "Project X.md")

    const { undone } = await vault.undo(moveId)

    expect(await vault.readVault()).toEqual(vaultBefore)
    expect(undone).toEqual([{ path: "Project X.md", action: "moved_back", pathNow: "Draft.md" }])
  })

  it("keeps the earlier text of a note that had it again before the undo", async () => {
    // While `A/Note.md` is away, `[[Note]]` leads to `C/Note.md`, so the move back
    // spells that link out
    const vault = await createUndoVault({
      "A/Note.md": "The note.\n",
      "C/Note.md": "Another note of that name.\n",
      "A/First.md": "[[Note]] first\n",
    })
    const vaultBefore = await vault.readVault()
    const moveId = await vault.move("A/Note.md", "Z/Renamed.md")
    await vault.writeOutside("A/First.md", "[[Note]] first\n")

    const result = await vault.undo(moveId)

    expect(await vault.readVault()).toEqual(vaultBefore)
    expect(result).toEqual({
      ...NOTHING,
      undone: [{ path: "Z/Renamed.md", action: "moved_back", pathNow: "A/Note.md" }],
      unchangedCount: 1,
    })
  })

  it("keeps the mover's spelling where the earlier link would lead to a note made since", async () => {
    const cardWithLink = (link: string): string => {
      // As Obsidian and the mover format a Canvas
      return `{\n\t"nodes":[\n\t\t{"id":"1","type":"text","text":"See ${link}","x":0,"y":0,"width":1,"height":1}\n\t],\n\t"edges":[]\n}`
    }
    const vault = await createUndoVault({
      "Work/Plan.md": "I am [[Plan]].\n",
      "Log.md": "See [[Plan]].\n",
      "Exact.md": "See [[Work/Plan]].\n",
      "Board.canvas": cardWithLink("[[Plan]]"),
    })
    const moveId = await vault.move("Work/Plan.md", "Archive/Old plan.md")
    await vault.writeOutside("Plan.md", "A new plan.\n")

    const { undone, notUndone } = await vault.undo(moveId)

    expect(await vault.readVault()).toEqual({
      "Work/Plan.md": "I am [[Work/Plan]].\n",
      "Log.md": "See [[Work/Plan]].\n",
      "Exact.md": "See [[Work/Plan]].\n",
      "Board.canvas": cardWithLink("[[Work/Plan]]"),
      "Plan.md": "A new plan.\n",
    })
    expect(notUndone).toEqual([])
    expect(undone).toEqual([
      {
        path: "Archive/Old plan.md",
        action: "moved_back",
        pathNow: "Work/Plan.md",
        isAsBefore: false,
      },
      { path: "Board.canvas", action: "links_updated" },
      { path: "Exact.md", action: "text_restored" },
      { path: "Log.md", action: "links_updated" },
    ])
  })

  it("moves an image back, also one that was replaced since", async () => {
    const vault = await createUndoVault({
      "photo.png": PNG_BYTES,
      "scan.png": PNG_BYTES,
      "Plan.md": "![[photo.png]] ![[scan.png]]\n",
    })
    const photoMoveId = await vault.move("photo.png", "images/photo of us.png")
    const photoResult = await vault.undo(photoMoveId)
    const vaultAfterFirstUndo = await vault.readVault()
    const scanMoveId = await vault.move("scan.png", "images/page.png")
    const newBytes = Buffer.concat([PNG_BYTES, Buffer.from([0x07])])
    await vault.writeOutside("images/page.png", newBytes)

    const { undone } = await vault.undo(scanMoveId)

    expect(photoResult).toEqual({
      ...NOTHING,
      undone: [
        { path: "images/photo of us.png", action: "moved_back", pathNow: "photo.png" },
        { path: "Plan.md", action: "text_restored" },
      ],
    })
    expect(vaultAfterFirstUndo).toEqual({
      "Plan.md": "![[photo.png]] ![[scan.png]]\n",
      "photo.png": PNG_BYTES.toString("latin1"),
      "scan.png": PNG_BYTES.toString("latin1"),
    })
    expect(undone.at(0)).toEqual({
      path: "images/page.png",
      action: "moved_back",
      pathNow: "scan.png",
      isAsBefore: false,
    })
    expect(await vault.readVault()).toEqual({
      "Plan.md": "![[photo.png]] ![[scan.png]]\n",
      "photo.png": PNG_BYTES.toString("latin1"),
      "scan.png": newBytes.toString("latin1"),
    })
  })

  it("keeps a save that another program makes between the move back and the exact text", async () => {
    const vault = await createUndoVault(LINKED_VAULT)
    const moveId = await vault.move("A/Note.md", "Z/Renamed.md")

    const { undone } = await vault.undo(moveId, {
      moveFile: async (...moveArguments) => {
        const moveResult = await vault.moveBack(...moveArguments)
        await vault.writeOutside("A/Bare.md", "saved in Obsidian meanwhile")
        await vault.writeOutside("A/Note.md", "saved in Obsidian too")
        return moveResult
      },
    })

    const vaultNow = await vault.readVault()
    expect(vaultNow["A/Bare.md"]).toBe("saved in Obsidian meanwhile")
    expect(vaultNow["A/Note.md"]).toBe("saved in Obsidian too")
    expect(undone).toEqual([
      { path: "Z/Renamed.md", action: "moved_back", pathNow: "A/Note.md", isAsBefore: false },
      { path: "A/Bare.md", action: "links_updated" },
      { path: "Board.canvas", action: "text_restored" },
      { path: "Other.md", action: "text_restored" },
    ])
  })

  it("keeps what another call writes to a linking note right after the move back", async () => {
    const vault = await createUndoVault(LINKED_VAULT)
    const moveId = await vault.move("A/Note.md", "Z/Renamed.md")
    const otherCalls: Promise<void>[] = []

    const { undone, notUndone } = await vault.undo(moveId, {
      moveFile: async (...moveArguments) => {
        const moveResult = await vault.moveBack(...moveArguments)
        const barePath = join(vault.vaultPath, "A/Bare.md")
        const otherCall = withExclusiveFileLock(barePath, async () => {
          await sleep(20)
          await vault.writeOutside("A/Bare.md", "written by the other call")
        })
        otherCalls.push(otherCall)
        return moveResult
      },
    })
    await Promise.all(otherCalls)

    expect(notUndone).toEqual([])
    expect(undone).toEqual([
      { path: "Z/Renamed.md", action: "moved_back", pathNow: "A/Note.md" },
      { path: "A/Bare.md", action: "links_updated" },
      { path: "Board.canvas", action: "text_restored" },
      { path: "Other.md", action: "text_restored" },
    ])
    expect((await vault.readVault())["A/Bare.md"]).toBe("written by the other call")
  })

  it("puts the exact text back into both linking notes whose names share one write lock", async () => {
    // The lock folds "ı" to "i", as it folds letter case
    const vaultBefore = {
      "W/Note.md": "The note.\n",
      "C/Note.md": "The other note of that name.\n",
      "W/Sinir.md": "[one](Note.md)\n",
      "W/Sınır.md": "[two](Note.md)\n",
    }
    const vault = await createUndoVault(vaultBefore)
    const moveId = await vault.move("W/Note.md", "Z/Note.md")

    const result = await vault.undo(moveId)

    expect(await vault.readVault()).toEqual(vaultBefore)
    expect(result).toEqual({
      ...NOTHING,
      undone: [
        { path: "Z/Note.md", action: "moved_back", pathNow: "W/Note.md" },
        { path: "W/Sinir.md", action: "text_restored" },
        { path: "W/Sınır.md", action: "text_restored" },
      ],
    })
  })

  it("keeps a save that another program makes just before the move back", async () => {
    const vault = await createUndoVault(LINKED_VAULT)
    const moveId = await vault.move("A/Note.md", "Z/Renamed.md")

    const { undone } = await vault.undo(moveId, {
      moveFile: async (...moveArguments) => {
        await vault.writeOutside("Other.md", "Saved in Obsidian, with [[Z/Renamed]].\n")
        await vault.writeOutside("Z/Renamed.md", "Saved in Obsidian too.\n")
        return vault.moveBack(...moveArguments)
      },
    })

    const vaultNow = await vault.readVault()
    expect(vaultNow["Other.md"]).toBe("Saved in Obsidian, with [[A/Note]].\n")
    expect(vaultNow["A/Note.md"]).toBe("Saved in Obsidian too.\n")
    expect(undone).toEqual([
      { path: "Z/Renamed.md", action: "moved_back", pathNow: "A/Note.md", isAsBefore: false },
      { path: "A/Bare.md", action: "text_restored" },
      { path: "Board.canvas", action: "text_restored" },
      { path: "Other.md", action: "links_updated" },
    ])
  })

  it("updates the links of a file whose write the server's owner switched off", async () => {
    const vault = await createUndoVault(LINKED_VAULT)
    const moveId = await vault.move("A/Note.md", "Z/Renamed.md")

    const { undone } = await vault.undo(moveId, {
      isStepAllowed: ({ step, path }) => step !== "write" || path.endsWith(".md"),
    })

    expect(undone).toEqual([
      { path: "Z/Renamed.md", action: "moved_back", pathNow: "A/Note.md" },
      { path: "A/Bare.md", action: "text_restored" },
      { path: "Board.canvas", action: "links_updated" },
      { path: "Other.md", action: "text_restored" },
    ])
    // The mover saves a canvas in Obsidian's layout, so this is not the exact earlier text
    expect((await vault.readVault())["Board.canvas"]).toBe(
      [
        "{",
        '\t"nodes":[',
        '\t\t{"id":"1","type":"file","file":"A/Note.md","x":0,"y":0,"width":1,"height":1},',
        '\t\t{"id":"2","type":"text","text":"See [[A/Note]]","x":0,"y":0,"width":1,"height":1}',
        "\t],",
        '\t"edges":[]',
        "}",
      ].join("\n"),
    )
  })

  describe("when it is not only the new path that has a file", () => {
    it("compares the other files when the note is back at its old path already", async () => {
      const vault = await createUndoVault({
        "A/Note.md": "note\n",
        "One.md": "[[A/Note]] one\n",
        "Two.md": "[[A/Note]] two\n",
      })
      const moveId = await vault.move("A/Note.md", "Z/Renamed.md")
      await vault.writeOutside("Two.md", "[[Z/Renamed]] two, edited\n")
      await vault.writeOutside("A/Note.md", "note\n")
      await unlink(join(vault.vaultPath, "Z/Renamed.md"))

      const result = await vault.undo(moveId)

      expect(result).toEqual({
        ...NOTHING,
        undone: [{ path: "One.md", action: "text_restored" }],
        notUndone: [
          {
            path: "Two.md",
            reason: 'it was changed since; a link in it can still lead to "Z/Renamed.md"',
          },
        ],
        unchangedCount: 1,
      })
    })

    it("names a leftover link in a file that this server does not let a client write", async () => {
      const vault = await createUndoVault({ "A/Note.md": "note\n", "One.md": "[[A/Note]] one\n" })
      const moveId = await vault.move("A/Note.md", "Z/Renamed.md")
      await vault.writeOutside("A/Note.md", "note\n")
      await unlink(join(vault.vaultPath, "Z/Renamed.md"))

      const { notUndone } = await vault.undo(moveId, {
        isStepAllowed: ({ step }) => step !== "write",
      })

      expect(notUndone).toEqual([
        {
          path: "One.md",
          reason:
            'this server does not let a client write it; a link in it can still lead to "Z/Renamed.md"',
        },
      ])
    })

    it("names the old path when another note is there and the moved one is gone", async () => {
      const vault = await createUndoVault({ "A.md": "the moved one\n", "One.md": "[[A]]\n" })
      const moveId = await vault.move("A.md", "B.md")
      await vault.deleteNote("B.md")
      await vault.writeOutside("A.md", "another note\n")

      const result = await vault.undo(moveId)

      expect(result).toEqual({
        ...NOTHING,
        undone: [{ path: "One.md", action: "text_restored" }],
        notUndone: [
          {
            path: "A.md",
            reason: "the file at this path now was changed since, or is another one",
          },
        ],
      })
      expect(await vault.readVault()).toEqual({ "A.md": "another note\n", "One.md": "[[A]]\n" })
    })

    it("refuses when another file has the old path, and changes nothing", async () => {
      const vault = await createUndoVault(LINKED_VAULT)
      const moveId = await vault.move("A/Note.md", "Z/Renamed.md")
      await vault.writeOutside("A/Note.md", "a new note of that name")
      const vaultBefore = await vault.readVault()
      const message =
        'cannot undo the move, nothing was changed: "A/Note.md" and "Z/Renamed.md" both exist; compare the two, and ask the user which one to keep'

      await expect(vault.undo(moveId)).rejects.toThrow(new Error(message))
      await expect(vault.preview(moveId)).rejects.toThrow(new Error(message))
      expect(await vault.readVault()).toEqual(vaultBefore)
    })

    it("refuses when neither path has a file, and names where it is", async () => {
      const vault = await createUndoVault({ "A/Note.md": "note\n", "One.md": "[[A/Note]]\n" })
      const moveId = await vault.move("A/Note.md", "Z/Renamed.md")
      await vault.move("Z/Renamed.md", "Archive/Note.md")

      await expect(vault.undo(moveId)).rejects.toThrow(
        new Error(
          'cannot undo the move of "Z/Renamed.md", nothing was changed: it is at "Archive/Note.md" now',
        ),
      )
    })

    it.each([
      {
        label: "move",
        changeAgain: (vault: UndoVault) => vault.move("Z/Renamed.md", "Archive/C.md"),
      },
      { label: "delete", changeAgain: (vault: UndoVault) => vault.deleteNote("Z/Renamed.md") },
    ])("moves the note back once its later $label is undone", async ({ changeAgain }) => {
      const vault = await createUndoVault({ "A/Note.md": "note\n", "One.md": "[[A/Note]]\n" })
      const vaultBefore = await vault.readVault()
      const moveId = await vault.move("A/Note.md", "Z/Renamed.md")
      const laterId = await changeAgain(vault)

      await vault.undo(laterId)
      await vault.undo(moveId)

      expect(await vault.readVault()).toEqual(vaultBefore)
    })

    it("does not move another note that has the new path now", async () => {
      const vault = await createUndoVault({ "Inbox/Draft.md": "the moved one\n" })
      const moveId = await vault.move("Inbox/Draft.md", "Projects/Draft.md")
      await vault.move("Projects/Draft.md", "Archive/Draft.md")
      await vault.writeOutside("Projects/Draft.md", "another draft\n")
      const vaultBefore = await vault.readVault()

      await expect(vault.undo(moveId)).rejects.toThrow(
        new Error(
          'cannot undo the move, nothing was changed: another file is at "Projects/Draft.md" now, and of the moved one the history says: it is at "Archive/Draft.md" now',
        ),
      )
      expect(await vault.readVault()).toEqual(vaultBefore)
    })

    it("does not move another note that a tool put at the new path after the moved one left it in Obsidian", async () => {
      const vault = await createUndoVault({ "Draft.md": "the moved one\n", "X.md": "another\n" })
      const moveId = await vault.move("Draft.md", "Plan.md")
      await rename(join(vault.vaultPath, "Plan.md"), join(vault.vaultPath, "Kept.md"))
      await vault.move("X.md", "Plan.md")
      const vaultBefore = await vault.readVault()

      await expect(vault.undo(moveId)).rejects.toThrow(
        new Error(
          'cannot undo the move, nothing was changed: another file is at "Plan.md" now, and of the moved one the history says: it is no longer at this path',
        ),
      )
      expect(await vault.readVault()).toEqual(vaultBefore)
    })

    it("moves a note back that was edited, deleted and brought back by the undo of the delete", async () => {
      const vault = await createUndoVault({ "A.md": "one\n", "One.md": "[[A]]\n" })
      const moveId = await vault.move("A.md", "B.md")
      await vault.writeNote("B.md", "edited since\n")
      const deleteId = await vault.deleteNote("B.md")
      await vault.undo(deleteId)

      const result = await vault.undo(moveId)

      expect(result).toEqual({
        ...NOTHING,
        undone: [
          { path: "B.md", action: "moved_back", pathNow: "A.md", isAsBefore: false },
          { path: "One.md", action: "text_restored" },
        ],
      })
      expect(await vault.readVault()).toEqual({ "A.md": "edited since\n", "One.md": "[[A]]\n" })
    })

    it("does not move another note that a tool created at the path of the deleted one", async () => {
      const vault = await createUndoVault({ "A.md": "one\n" })
      const moveId = await vault.move("A.md", "B.md")
      await vault.deleteNote("B.md")
      await vault.writeNote("B.md", "another note\n")

      await expect(vault.undo(moveId)).rejects.toThrow(
        new Error(
          'cannot undo the move, nothing was changed: another file is at "B.md" now, and of the moved one the history says: it was deleted since',
        ),
      )
      expect(await vault.readVault()).toEqual({ "B.md": "another note\n" })
    })

    it("moves a note back that went on, came back and was edited", async () => {
      const vault = await createUndoVault({ "A.md": "note\n" })
      const moveId = await vault.move("A.md", "B.md")
      await vault.move("B.md", "C.md")
      await vault.move("C.md", "B.md")
      await vault.writeOutside("B.md", "edited\n")

      await vault.undo(moveId)

      expect(await vault.readVault()).toEqual({ "A.md": "edited\n" })
    })

    it("refuses a move the server's owner switched off", async () => {
      const vault = await createUndoVault({ "A.md": "note\n", "One.md": "[[A]]\n" })
      const moveId = await vault.move("A.md", "B.md")
      const vaultBefore = await vault.readVault()

      await expect(
        vault.undo(moveId, { isStepAllowed: ({ step }) => step !== "move" }),
      ).rejects.toThrow(
        new Error(
          'cannot undo the move of "B.md", nothing was changed: this server does not let a client move it',
        ),
      )
      expect(await vault.readVault()).toEqual(vaultBefore)
    })
  })
})

describe("undoing a move that stopped halfway", () => {
  const HALF_MOVED_VAULT = {
    "A/Note.md": "The note.\n",
    "C/Note.md": "Another note of that name.\n",
    "A/First.md": "[[Note]] first\n",
    "A/Second.md": "[[Note]] second\n",
  }

  /** Moves `A/Note.md` with a disk that fails the save of the second linking
   *  note, so that both files are left. */
  const moveHalfway = async (vault: UndoVault): Promise<string> => {
    const letSavesSucceed = await failSavesOf("Second.md", new Error("the disk failed"))
    let moveId = "no operation"
    await vault.runCall(async (recorder) => {
      await expect(
        vault.moveBack({ fromPath: "A/Note.md", toPath: "Z/Renamed.md" }, logger, recorder),
      ).rejects.toThrow(/^move incomplete/)
      moveId = recorder.getOperationId() ?? moveId
    })
    letSavesSucceed()
    return moveId
  }

  const HALF_MOVE_MESSAGE =
    'cannot undo the move, nothing was changed: "A/Note.md" and "Z/Renamed.md" both exist; "A/Note.md" has the content from before the move, and "Z/Renamed.md" is as the move left it; delete "Z/Renamed.md", then undo the operation again'

  it("names the file to delete, and gives the first vault back after that", async () => {
    const vault = await createUndoVault(HALF_MOVED_VAULT)
    const vaultBefore = await vault.readVault()
    const moveId = await moveHalfway(vault)
    const vaultHalfMoved = await vault.readVault()

    await expect(vault.undo(moveId)).rejects.toThrow(new Error(HALF_MOVE_MESSAGE))
    const vaultAfterRefusal = await vault.readVault()
    await vault.deleteNote("Z/Renamed.md")
    const result = await vault.undo(moveId)

    expect(vaultAfterRefusal).toEqual(vaultHalfMoved)
    expect(result).toEqual({
      ...NOTHING,
      undone: [{ path: "A/First.md", action: "text_restored" }],
      unchangedCount: 1,
    })
    expect(await vault.readVault()).toEqual(vaultBefore)
  })

  it("names the new file, because without the old one a link can reach another note", async () => {
    const vault = await createUndoVault(HALF_MOVED_VAULT)
    const moveId = await moveHalfway(vault)
    // An edit that keeps the link the move had not updated yet
    await vault.writeOutside("A/Second.md", "[[Note]] second, edited\n")

    await vault.deleteNote("A/Note.md")
    await vault.undo(moveId)

    expect((await vault.readVault())["A/Second.md"]).toBe("[[C/Note]] second, edited\n")
  })

  it("names neither file to delete when the new one was edited since", async () => {
    const vault = await createUndoVault(HALF_MOVED_VAULT)
    const moveId = await moveHalfway(vault)
    await vault.writeOutside("Z/Renamed.md", "The note, edited since.\n")

    await expect(vault.undo(moveId)).rejects.toThrow(
      new Error(
        'cannot undo the move, nothing was changed: "A/Note.md" and "Z/Renamed.md" both exist; compare the two, and ask the user which one to keep',
      ),
    )
  })

  it("covers an undo that stopped before the mover's last delete", async () => {
    const vault = await createUndoVault(HALF_MOVED_VAULT)
    const vaultBefore = await vault.readVault()
    const moveId = await vault.move("A/Note.md", "Z/Renamed.md")
    const movedText = (await vault.readVault())["Z/Renamed.md"] ?? "no file"

    const stoppedUndo = vault.undo(moveId, {
      moveFile: async (...moveArguments) => {
        await vault.moveBack(...moveArguments)
        await vault.writeOutside("Z/Renamed.md", movedText)
        throw new Error("the server stopped here")
      },
    })
    await expect(stoppedUndo).rejects.toThrow(new Error("the server stopped here"))
    await expect(vault.undo(moveId)).rejects.toThrow(new Error(HALF_MOVE_MESSAGE))
    await vault.deleteNote("Z/Renamed.md")
    await vault.undo(moveId)

    expect(await vault.readVault()).toEqual(vaultBefore)
  })

  it("names a note as changed since whose link an undo that stopped left in another spelling", async () => {
    const vault = await createUndoVault({ "Note.md": "The note.\n", "One.md": "[[note]] one\n" })
    const moveId = await vault.move("Note.md", "Renamed.md")
    const stoppedUndo = vault.undo(moveId, {
      moveFile: async (...moveArguments) => {
        await vault.moveBack(...moveArguments)
        throw new Error("the server stopped here")
      },
    })
    await expect(stoppedUndo).rejects.toThrow(new Error("the server stopped here"))

    const result = await vault.undo(moveId)

    expect(result).toEqual({
      ...NOTHING,
      notUndone: [
        {
          path: "One.md",
          reason: 'it was changed since; a link in it can still lead to "Renamed.md"',
        },
      ],
      unchangedCount: 1,
    })
    expect(await vault.readVault()).toEqual({
      "Note.md": "The note.\n",
      "One.md": "[[Note]] one\n",
    })
  })

  it("covers an image of which both files are left", async () => {
    const vault = await createUndoVault({ "photo.png": PNG_BYTES })
    const moveId = await vault.move("photo.png", "images/photo.png")
    await link(join(vault.vaultPath, "images/photo.png"), join(vault.vaultPath, "photo.png"))

    await expect(vault.undo(moveId)).rejects.toThrow(
      new Error(
        'cannot undo the move, nothing was changed: "photo.png" and "images/photo.png" both exist; "photo.png" has the content from before the move, and "images/photo.png" is as the move left it; delete "images/photo.png", then undo the operation again',
      ),
    )
  })
})

describe("undoing a move while another call moves the file", () => {
  it("names no file to delete until the other call ends, because one of the two is about to go", async () => {
    const vault = await createUndoVault({ "Old.md": "text\n" })
    const moveId = await vault.move("Old.md", "New.md")
    // The other call has made the file at its next path and holds both files
    await vault.writeOutside("Old.md", "text\n")
    const runningMove = Promise.withResolvers<string>()
    const paths = ["Old.md", "New.md"].map((path) => join(vault.vaultPath, path))
    const otherCall = withExclusiveMultiFileLock(paths, () => runningMove.promise)

    await expect(vault.preview(moveId)).rejects.toThrow(new Error("concurrent write in progress"))
    await expect(vault.undo(moveId)).rejects.toThrow(new Error("concurrent write in progress"))

    runningMove.resolve("moved")
    await otherCall
    await expect(vault.preview(moveId)).rejects.toThrow(
      new Error(
        'cannot undo the move, nothing was changed: "Old.md" and "New.md" both exist; "Old.md" has the content from before the move, and "New.md" is as the move left it; delete "New.md", then undo the operation again',
      ),
    )
  })
})

describe("undoing a letter-case rename", () => {
  it("gives the old name and the exact links back", async () => {
    stubRenameWait()
    const vault = await createUndoVault({
      "plan.md": "I am [[plan]].\n",
      "Links.md": "See [[plan]].\n",
    })
    const vaultBefore = await vault.readVault()
    const renameId = await vault.move("plan.md", "Plan.md")
    const vaultAfterRename = await vault.readVault()

    const { undone } = await vault.undo(renameId)

    expect(vaultAfterRename).toEqual({
      "Links.md": "See [[Plan]].\n",
      "Plan.md": "I am [[Plan]].\n",
    })
    expect(await vault.readVault()).toEqual(vaultBefore)
    // The rename is on record as two changes, and the second one is what it left,
    // so the note does not count as edited since
    expect(undone).toEqual([
      { path: "Plan.md", action: "moved_back", pathNow: "plan.md" },
      { path: "Links.md", action: "text_restored" },
    ])
  })

  it.skipIf(tempDiskIgnoresLetterCase)(
    "is no half-finished move on a disk where both spellings open the file",
    async () => {
      stubRenameWait()
      const vault = await createUndoVault({ "plan.md": "No link of its own.\n" })
      const renameId = await vault.move("plan.md", "Plan.md")
      // Both names open the file, and the folder lists the new one only
      await link(join(vault.vaultPath, "Plan.md"), join(vault.vaultPath, "plan.md"))
      stubFolderListing({ folderPath: vault.vaultPath, listedNames: ["Plan.md"] })

      const { undone } = await vault.preview(renameId)

      expect(undone).toEqual([{ path: "Plan.md", action: "moved_back", pathNow: "plan.md" }])
    },
  )
})

describe("empty folders", () => {
  it("counts the folders that a delete and a move back leave empty and remove", async () => {
    const vault = await createUndoVault({ "A.md": "note\n" })
    const createId = await vault.writeNote("New/Deep/Note.md", "text")
    const moveId = await vault.move("A.md", "Moved/A.md")
    const deleteFile = vi.fn(async () => ({ prunedFolderCount: 2 }))
    const moveFile = vi.fn(async () => ({ updated_notes: [], pruned_empty_folders: 1 }))

    const createUndo = await vault.undo(createId, { deleteFile })
    const moveUndo = await vault.undo(moveId, { moveFile })

    expect(createUndo.prunedFolderCount).toBe(2)
    expect(moveUndo.prunedFolderCount).toBe(1)
  })
})
