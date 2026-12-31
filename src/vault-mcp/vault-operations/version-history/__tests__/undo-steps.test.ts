import { describe, expect, it, vi } from "vitest"
import { readdir } from "node:fs/promises"
import { join } from "node:path"
import { logger } from "../../../../logger.js"
import { loadConfig } from "../../../config.js"
import { readTrashFileState } from "../../vault-filesystem.js"
import { createUndoSteps } from "../undo-steps.js"
import { createTestHistory } from "./helpers/create-test-history.js"

/** The delete of an undo over a vault with one file in a folder of its own. */
const setupDelete = async (path: string) => {
  const { startCall, vaultPath, writeOutside } = await createTestHistory()
  await writeOutside(path, "text")
  const search = {
    getBacklinks: () => [],
    getLinksNaming: () => [],
    recordTrashEntry: vi.fn(),
    deleteTrashEntry: vi.fn(),
  }
  const { deleteFile } = createUndoSteps({
    vaultPath,
    config: loadConfig({}),
    search,
    pruneEmptyFolders: false,
    maxTextBytes: undefined,
    changeRecorder: startCall("vault_undo_operation"),
  })
  return { deleteFile, search, vaultPath, writeOutside }
}

const FILES = [
  { label: "note", path: "New/Plan.md" },
  { label: "text file", path: "New/Data.csv" },
]

describe("the delete of an undo", () => {
  it.each(FILES)(
    "records the $label it moves to .trash/ for the retention sweep, and keeps the empty folder",
    async ({ path }) => {
      const { deleteFile, search, vaultPath } = await setupDelete(path)

      const result = await deleteFile({ path, checkBeforeDelete: async () => {} }, logger)

      const { identity } = await readTrashFileState(join(vaultPath, ".trash", path))
      expect(result).toEqual({ prunedFolderCount: 0, trashLocation: `.trash/${path}` })
      expect(search.recordTrashEntry).toHaveBeenCalledExactlyOnceWith({
        trashPath: `.trash/${path}`,
        fileIdentity: identity,
      })
      expect(await readdir(join(vaultPath, "New"))).toEqual([])
    },
  )

  it("drops an old trash record at the path where the vault keeps a deleted note", async () => {
    const { deleteFile, search, writeOutside } = await setupDelete("New/Plan.md")
    await writeOutside(".obsidian/app.json", '{"trashOption":"local"}')

    await deleteFile({ path: "New/Plan.md", checkBeforeDelete: async () => {} }, logger)

    expect(search.recordTrashEntry).not.toHaveBeenCalled()
    expect(search.deleteTrashEntry).toHaveBeenCalledExactlyOnceWith(".trash/New/Plan.md")
  })

  it("refuses to delete a note in the daily notes folder that the vault's settings name", async () => {
    const { deleteFile, vaultPath, writeOutside } = await setupDelete("Journal/Today.md")
    await writeOutside(".obsidian/daily-notes.json", '{"folder":"Journal"}')

    await expect(
      deleteFile({ path: "Journal/Today.md", checkBeforeDelete: async () => {} }, logger),
    ).rejects.toThrow(new Error('cannot delete protected path "Journal/Today.md"'))

    expect(await readdir(join(vaultPath, "Journal"))).toEqual(["Today.md"])
  })

  it.each(FILES)("keeps the $label when the check before the delete throws", async ({ path }) => {
    const { deleteFile, vaultPath } = await setupDelete(path)
    const checkBeforeDelete = async (): Promise<void> => {
      throw new Error("it was changed since")
    }

    await expect(deleteFile({ path, checkBeforeDelete }, logger)).rejects.toThrow(
      new Error("it was changed since"),
    )

    expect(await readdir(vaultPath, { recursive: true })).toEqual(["New", path])
  })
})
