import { describe, expect, it, onTestFinished, vi } from "vitest"
import { existsSync } from "node:fs"
import { chmod, link, lstat, mkdir, readFile, readdir, rm, stat, symlink } from "node:fs/promises"
import { join } from "node:path"

// Pass-through spies, so a test can stand in for a disk that opens one entry
// under two spellings (stub-entry-identity.ts)
vi.mock("node:fs/promises", { spy: true })
import { logger } from "../../../../logger.js"
import { permissionDeniedError } from "../../../../__tests__/helpers/permission-denied-error.js"
import { runsAsRoot } from "../../../../__tests__/runs-as-root.js"
import { tempDiskIgnoresLetterCase } from "../../../../__tests__/helpers/temp-disk-ignores-letter-case.js"
import { withExclusiveFileLock } from "../../../../utils/file-write-lock.js"
import { stubLstatAliases } from "../../__tests__/helpers/stub-entry-identity.js"
import type { RestoreResult } from "../restore-version.js"
import { restoreVersion } from "../restore-version.js"
import { createTestHistory } from "./helpers/create-test-history.js"

const CHANGED_SINCE_MESSAGE =
  'changed since the last recorded change: "Plan.md" is not as this server left it, so somebody changed it in Obsidian or another program'

type RestoreCall = {
  path: string
  /** Counted from the newest entry of the path's history, which is 0. */
  versionIndex?: number
  operationId?: string
  overwrite?: boolean
  notesOnly?: boolean
  windowsBindMount?: boolean
}

/** A test history with a restore over it, and the bytes and mode of a file. */
const createRestorableVault = async () => {
  const testHistory = await createTestHistory()
  const { history, startCall, vaultPath } = testHistory
  const restore = ({
    path,
    versionIndex = 0,
    operationId = history.listFileVersions(path, logger)[versionIndex]?.operation.operationId ??
      "no version",
    overwrite = false,
    notesOnly = false,
    windowsBindMount = false,
  }: RestoreCall): Promise<RestoreResult> => {
    return restoreVersion(
      {
        versionHistory: history,
        vaultPath,
        notesOnly,
        path,
        operationId,
        overwrite,
        windowsBindMount,
        changeRecorder: startCall("vault_restore_version"),
      },
      logger,
    )
  }
  const readText = (path: string): Promise<string> => readFile(join(vaultPath, path), "utf8")
  return { ...testHistory, restore, readText }
}

describe("restoreVersion", () => {
  it("puts back the text from before an edit, and keeps the text it replaces", async () => {
    const { describeHistory, readText, restore, saveFile, writeOutsideServer } =
      await createRestorableVault()
    await writeOutsideServer("Plan.md", "first")
    await saveFile("Plan.md", "second")

    const result = await restore({ path: "Plan.md" })

    expect(result).toEqual({ path: "Plan.md", outcome: "restored", byteLength: 5, advisories: [] })
    expect(await readText("Plan.md")).toBe("first")
    expect(describeHistory("Plan.md")).toEqual([
      {
        changeKind: "edited",
        path: "Plan.md",
        tool: "vault_restore_version",
        earlierText: "second",
      },
      { changeKind: "edited", path: "Plan.md", tool: "vault_write_note", earlierText: "first" },
    ])
  })

  it("leaves an existing file the permission bits it has now", async () => {
    const { readText, restore, saveFile, vaultPath, writeOutsideServer } =
      await createRestorableVault()
    await writeOutsideServer("Plan.md", "first")
    await chmod(join(vaultPath, "Plan.md"), 0o640)
    await saveFile("Plan.md", "second")
    await chmod(join(vaultPath, "Plan.md"), 0o600)

    await restore({ path: "Plan.md" })

    expect(await readText("Plan.md")).toBe("first")
    expect((await stat(join(vaultPath, "Plan.md"))).mode & 0o777).toBe(0o600)
  })

  it("takes a restore back like any other change", async () => {
    const { readText, restore, saveFile, writeOutsideServer } = await createRestorableVault()
    await writeOutsideServer("Plan.md", "first")
    await saveFile("Plan.md", "second")
    await restore({ path: "Plan.md" })

    await restore({ path: "Plan.md" })

    expect(await readText("Plan.md")).toBe("second")
  })

  it("restores bytes that are not UTF-8, a byte-order mark and CRLF as they were", async () => {
    const { restore, saveFile, vaultPath, writeOutsideServer } = await createRestorableVault()
    const bytes = Buffer.from([0xef, 0xbb, 0xbf, 0x61, 0x0d, 0x0a, 0xff, 0xfe, 0x0d, 0x0a])
    await writeOutsideServer("Plan.md", bytes)
    await saveFile("Plan.md", "second")

    await restore({ path: "Plan.md" })

    expect(await readFile(join(vaultPath, "Plan.md"))).toEqual(bytes)
  })

  it("changes nothing, and records nothing, when the file has the text already", async () => {
    const { describeHistory, restore, saveFile, writeOutsideServer } = await createRestorableVault()
    await writeOutsideServer("Plan.md", "first")
    await saveFile("Plan.md", "second")
    await writeOutsideServer("Plan.md", "first")

    const result = await restore({ path: "Plan.md" })

    expect(result).toEqual({ path: "Plan.md", outcome: "unchanged", byteLength: 5, advisories: [] })
    expect(describeHistory("Plan.md")).toEqual([
      { changeKind: "edited", path: "Plan.md", tool: "vault_write_note", earlierText: "first" },
    ])
  })

  it("creates a deleted note again, in its folder and with its permission bits", async () => {
    const { deleteFile, describeHistory, readText, restore, vaultPath, writeOutsideServer } =
      await createRestorableVault()
    await writeOutsideServer("Work/Plan.md", "first")
    await chmod(join(vaultPath, "Work/Plan.md"), 0o600)
    await deleteFile("Work/Plan.md")
    await rm(join(vaultPath, "Work"), { recursive: true })

    const result = await restore({ path: "Work/Plan.md" })

    expect(result).toEqual({
      path: "Work/Plan.md",
      outcome: "restored",
      byteLength: 5,
      advisories: [],
    })
    expect(await readText("Work/Plan.md")).toBe("first")
    expect((await stat(join(vaultPath, "Work/Plan.md"))).mode & 0o777).toBe(0o600)
    expect(describeHistory("Work/Plan.md")[0]).toEqual({
      changeKind: "created",
      path: "Work/Plan.md",
      tool: "vault_restore_version",
      earlierText: null,
    })
  })

  it("creates a deleted note again on a Windows drive, without a hard link or its old mode", async () => {
    const { deleteFile, readText, restore, vaultPath, writeOutsideServer } =
      await createRestorableVault()
    await writeOutsideServer("Plan.md", "first")
    const newFileMode = (await stat(join(vaultPath, "Plan.md"))).mode
    await chmod(join(vaultPath, "Plan.md"), 0o600)
    await deleteFile("Plan.md")
    vi.mocked(link).mockClear()

    await restore({ path: "Plan.md", windowsBindMount: true })

    expect(await readText("Plan.md")).toBe("first")
    expect((await stat(join(vaultPath, "Plan.md"))).mode).toBe(newFileMode)
    expect(link).not.toHaveBeenCalled()
  })

  it.each([
    // No new name may hold a colon
    { path: "Plan: draft.md" },
    // A new name with a question mark gets advice on the devices that refuse it
    { path: "Ready?.md" },
  ])("gives a deleted note its old name $path again, with no advice on it", async ({ path }) => {
    const { deleteFile, readText, restore, writeOutsideServer } = await createRestorableVault()
    await writeOutsideServer(path, "first")
    await deleteFile(path)

    expect(await restore({ path })).toEqual({
      path,
      outcome: "restored",
      byteLength: 5,
      advisories: [],
    })
    expect(await readText(path)).toBe("first")
  })

  it("leaves a file alone that another program creates while the restore runs", async () => {
    const { deleteFile, describeHistory, readText, restore, writeOutsideServer } =
      await createRestorableVault()
    await writeOutsideServer("Plan.md", "first")
    await deleteFile("Plan.md")
    const actualFs = await vi.importActual<typeof import("node:fs/promises")>("node:fs/promises")
    // The restore gives its new file the name with a hard link, as its last step
    vi.mocked(link).mockImplementationOnce(async (...args) => {
      await writeOutsideServer("Plan.md", "from another device")
      return actualFs.link(...args)
    })

    await expect(restore({ path: "Plan.md" })).rejects.toThrow(new Error(CHANGED_SINCE_MESSAGE))

    expect(await readText("Plan.md")).toBe("from another device")
    expect(describeHistory("Plan.md")).toEqual([
      { changeKind: "deleted", path: "Plan.md", tool: "vault_delete_note", earlierText: "first" },
    ])
  })

  it("creates a note again that was deleted outside the server after its last change", async () => {
    const { readText, restore, saveFile, vaultPath, writeOutsideServer } =
      await createRestorableVault()
    await writeOutsideServer("Plan.md", "first")
    await saveFile("Plan.md", "second")
    await rm(join(vaultPath, "Plan.md"))

    await restore({ path: "Plan.md" })

    expect(await readText("Plan.md")).toBe("first")
  })

  it("gives a note its old name with a colon again when it was deleted outside the server after an edit", async () => {
    const { readText, restore, saveFile, vaultPath, writeOutsideServer } =
      await createRestorableVault()
    await writeOutsideServer("Plan: draft.md", "first")
    await saveFile("Plan: draft.md", "second")
    await rm(join(vaultPath, "Plan: draft.md"))

    expect(await restore({ path: "Plan: draft.md" })).toEqual({
      path: "Plan: draft.md",
      outcome: "restored",
      byteLength: 5,
      advisories: [],
    })
    expect(await readText("Plan: draft.md")).toBe("first")
  })

  it("restores a text file that is no note", async () => {
    const { readText, restore, saveFile, writeOutsideServer } = await createRestorableVault()
    await writeOutsideServer("Map.canvas", '{"nodes":[]}')
    await saveFile("Map.canvas", "{}")

    await restore({ path: "Map.canvas" })

    expect(await readText("Map.canvas")).toBe('{"nodes":[]}')
  })

  it("restores a text from before a move at the new path, and names the old one", async () => {
    const { moveFile, readText, restore, saveFile, writeOutsideServer } =
      await createRestorableVault()
    await writeOutsideServer("Plan.md", "first")
    await saveFile("Plan.md", "second")
    await moveFile({ oldPath: "Plan.md", newPath: "Work/Plan.md" })

    const result = await restore({ path: "Work/Plan.md", versionIndex: 1 })

    expect(result).toEqual({
      path: "Work/Plan.md",
      outcome: "restored",
      byteLength: 5,
      advisories: [
        'The text is from when the file was at "Plan.md", so a relative link in it can lead elsewhere now.',
      ],
    })
    expect(await readText("Work/Plan.md")).toBe("first")
  })

  it("names the old path when it creates a moved note again that was deleted", async () => {
    const { deleteFile, moveFile, readText, restore, writeOutsideServer } =
      await createRestorableVault()
    await writeOutsideServer("Plan.md", "first")
    await moveFile({ oldPath: "Plan.md", newPath: "Work/Plan.md" })
    await deleteFile("Work/Plan.md")

    // The newest entry is the delete, and the one before it is the move
    expect(await restore({ path: "Work/Plan.md", versionIndex: 1 })).toEqual({
      path: "Work/Plan.md",
      outcome: "restored",
      byteLength: 5,
      advisories: [
        'The text is from when the file was at "Plan.md", so a relative link in it can lead elsewhere now.',
      ],
    })
    expect(await readText("Work/Plan.md")).toBe("first")
  })

  it("refuses a colon in a copy at a moved note's old path, and leaves the moved note", async () => {
    const { moveFile, readText, restore, vaultPath, writeOutsideServer } =
      await createRestorableVault()
    await writeOutsideServer("Plan: draft.md", "first")
    await moveFile({ oldPath: "Plan: draft.md", newPath: "Plan.md" })

    await expect(restore({ path: "Plan: draft.md" })).rejects.toThrow(
      new Error(
        'EINVAL: Obsidian does not allow ":" in a name, and Obsidian Sync skips "Plan: draft.md" on every other device; use a name without ":"',
      ),
    )
    expect(existsSync(join(vaultPath, "Plan: draft.md"))).toBe(false)
    expect(await readText("Plan.md")).toBe("first")
  })

  it("refuses a colon in a copy at a moved note's old path made from an edit before the move", async () => {
    const { moveFile, readText, restore, saveFile, vaultPath, writeOutsideServer } =
      await createRestorableVault()
    await writeOutsideServer("Plan: draft.md", "first")
    await saveFile("Plan: draft.md", "second")
    await moveFile({ oldPath: "Plan: draft.md", newPath: "Plan.md" })

    // The newest entry is the move, and the one before it is the edit
    await expect(restore({ path: "Plan: draft.md", versionIndex: 1 })).rejects.toThrow(
      new Error(
        'EINVAL: Obsidian does not allow ":" in a name, and Obsidian Sync skips "Plan: draft.md" on every other device; use a name without ":"',
      ),
    )
    expect(existsSync(join(vaultPath, "Plan: draft.md"))).toBe(false)
    expect(await readText("Plan.md")).toBe("second")
  })

  it("gives a moved note that was deleted its name again from a version before the move", async () => {
    const { deleteFile, moveFile, readText, restore, writeOutsideServer } =
      await createRestorableVault()
    await writeOutsideServer("Plan: a.md", "first")
    await moveFile({ oldPath: "Plan: a.md", newPath: "Plan: b.md" })
    await deleteFile("Plan: b.md")

    // The newest entry is the delete, and the one before it is the move
    expect(await restore({ path: "Plan: b.md", versionIndex: 1 })).toEqual({
      path: "Plan: b.md",
      outcome: "restored",
      byteLength: 5,
      advisories: [
        'The text is from when the file was at "Plan: a.md", so a relative link in it can lead elsewhere now.',
      ],
    })
    expect(await readText("Plan: b.md")).toBe("first")
  })

  it("advises on a device character in a copy at a moved note's old path", async () => {
    const { moveFile, readText, restore, writeOutsideServer } = await createRestorableVault()
    await writeOutsideServer("Ready?.md", "first")
    await moveFile({ oldPath: "Ready?.md", newPath: "Ready.md" })

    expect(await restore({ path: "Ready?.md" })).toEqual({
      path: "Ready?.md",
      outcome: "restored",
      byteLength: 5,
      advisories: [
        `Windows and Android can't store "?" in a name, so "Ready?.md" can't be kept on a device that runs either; a name without it can.`,
      ],
    })
    expect(await readText("Ready?.md")).toBe("first")
  })

  it("gives no advice on a deleted note's folder that it creates again", async () => {
    const { deleteFile, readText, restore, vaultPath, writeOutsideServer } =
      await createRestorableVault()
    await writeOutsideServer("C#/Plan.md", "first")
    await deleteFile("C#/Plan.md")
    await rm(join(vaultPath, "C#"), { recursive: true })

    expect(await restore({ path: "C#/Plan.md" })).toEqual({
      path: "C#/Plan.md",
      outcome: "restored",
      byteLength: 5,
      advisories: [],
    })
    expect(await readText("C#/Plan.md")).toBe("first")
  })

  it("refuses a colon at a move's destination that somebody deleted outside the server", async () => {
    const { moveFile, restore, vaultPath, writeOutsideServer } = await createRestorableVault()
    await writeOutsideServer("Plan: a.md", "first")
    await moveFile({ oldPath: "Plan: a.md", newPath: "Plan: b.md" })
    // The history cannot tell this delete from a move that was never made
    await rm(join(vaultPath, "Plan: b.md"))

    await expect(restore({ path: "Plan: b.md" })).rejects.toThrow(
      new Error(
        'EINVAL: Obsidian does not allow ":" in a name, and Obsidian Sync skips "Plan: b.md" on every other device; use a name without ":"',
      ),
    )
    expect(existsSync(join(vaultPath, "Plan: b.md"))).toBe(false)
  })

  it("makes a copy at the old path of a moved note, and leaves the moved note", async () => {
    const { moveFile, readText, restore, writeOutsideServer } = await createRestorableVault()
    await writeOutsideServer("Plan.md", "first")
    await moveFile({ oldPath: "Plan.md", newPath: "Roadmap.md" })

    await restore({ path: "Plan.md" })

    expect(await readText("Plan.md")).toBe("first")
    expect(await readText("Roadmap.md")).toBe("first")
  })

  describe("a file that is not as the server left it", () => {
    it("is replaced only with overwrite, which keeps the outside text", async () => {
      const { readEarlierTexts, readText, restore, saveFile, writeOutsideServer } =
        await createRestorableVault()
      await writeOutsideServer("Plan.md", "first")
      await saveFile("Plan.md", "second")
      await writeOutsideServer("Plan.md", "from Obsidian")

      await expect(restore({ path: "Plan.md" })).rejects.toThrow(new Error(CHANGED_SINCE_MESSAGE))
      expect(await readText("Plan.md")).toBe("from Obsidian")

      await restore({ path: "Plan.md", overwrite: true })

      expect(await readText("Plan.md")).toBe("first")
      expect(readEarlierTexts("Plan.md")).toEqual(["from Obsidian", "first"])
    })

    it("counts as unchanged when a recorded change was never made", async () => {
      const { history, readText, restore, saveFile, startCall, vaultPath, writeOutsideServer } =
        await createRestorableVault()
      await writeOutsideServer("Plan.md", "first")
      await saveFile("Plan.md", "second")
      const operationId =
        history.listFileVersions("Plan.md", logger)[0]?.operation.operationId ?? ""
      // The server stops between the record and the rename, so the change below
      // neither happens nor fails
      const fullPath = join(vaultPath, "Plan.md")
      void startCall().recordChange(
        {
          change: { kind: "saved", fullPath, content: "third" },
          applyChange: () => new Promise(() => {}),
        },
        logger,
      )
      await vi.waitFor(() => expect(history.listFileVersions("Plan.md", logger)).toHaveLength(2))

      await restore({ path: "Plan.md", operationId })

      expect(await readText("Plan.md")).toBe("first")
    })

    it("is never replaced when its own text could not be kept", async () => {
      const { restore, saveFile, vaultPath, writeOutsideServer } = await createRestorableVault()
      await writeOutsideServer("data.csv", "a,b")
      await saveFile("data.csv", "c,d")
      const binaryBytes = Buffer.from([0xff, 0x01, 0x02])
      await writeOutsideServer("data.csv", binaryBytes)

      await expect(restore({ path: "data.csv", overwrite: true })).rejects.toThrow(
        new Error(
          'cannot restore "data.csv": what is there now is a folder, is not UTF-8 text or is larger than 5 MiB, so no version of it could be kept',
        ),
      )
      expect(await readFile(join(vaultPath, "data.csv"))).toEqual(binaryBytes)
    })
  })

  it.skipIf(runsAsRoot)(
    "never replaces a file the server has no permission to read, not even with overwrite",
    async () => {
      const { describeHistory, restore, saveFile, vaultPath, writeOutsideServer } =
        await createRestorableVault()
      const fullPath = join(vaultPath, "data.csv")
      await writeOutsideServer("data.csv", "a,b")
      await saveFile("data.csv", "c,d")
      await chmod(fullPath, 0o000)

      await expect(restore({ path: "data.csv", overwrite: true })).rejects.toThrow(
        permissionDeniedError({ syscall: "open", path: fullPath }),
      )
      expect((await stat(fullPath)).mode & 0o777).toBe(0o000)
      await chmod(fullPath, 0o600)
      expect(await readFile(fullPath, "utf8")).toBe("c,d")
      expect(await readdir(vaultPath)).toEqual(["data.csv"])
      expect(describeHistory("data.csv")).toEqual([
        { changeKind: "edited", path: "data.csv", tool: "vault_write_note", earlierText: "a,b" },
      ])
    },
  )

  it.each([
    {
      label: "an operation of another file",
      path: "Other.md",
      message: (operationId: string) => {
        return `no such version: operation "${operationId}" is not in the history of "Other.md"`
      },
    },
    {
      label: "the operation that created the file",
      path: "New.md",
      message: (operationId: string) => {
        return `no earlier text: operation "${operationId}" created "New.md"`
      },
    },
  ])("refuses $label", async ({ path, message }) => {
    const { history, restore, saveFile, writeOutsideServer } = await createRestorableVault()
    await writeOutsideServer("Other.md", "other")
    await saveFile("New.md", "new")
    const operationId = history.listFileVersions("New.md", logger)[0]?.operation.operationId ?? ""

    await expect(restore({ path, operationId })).rejects.toThrow(new Error(message(operationId)))
  })

  it("refuses a file whose versions are not kept", async () => {
    const { restore, saveFile, writeOutsideServer } = await createRestorableVault()
    await writeOutsideServer("photo.png", Buffer.from([0x89, 0x50, 0x00]))
    await saveFile("photo.png", Buffer.from([0x89, 0x51, 0x00]))

    await expect(restore({ path: "photo.png" })).rejects.toThrow(
      new Error(
        'no earlier text: "photo.png" was an image, a PDF, another file that is not UTF-8 text, or larger than 5 MiB, and no version of those is kept',
      ),
    )
  })

  it("refuses a path that is a folder or a link that leads nowhere now", async () => {
    const { deleteFile, restore, vaultPath, writeOutsideServer } = await createRestorableVault()
    await writeOutsideServer("Folder.md", "first")
    await writeOutsideServer("Link.md", "first")
    await deleteFile("Folder.md")
    await deleteFile("Link.md")
    await mkdir(join(vaultPath, "Folder.md"))
    await symlink(join(vaultPath, "missing"), join(vaultPath, "Link.md"))

    await expect(restore({ path: "Folder.md" })).rejects.toThrow(
      new Error(
        'cannot restore "Folder.md": a folder has this name now, so no version of it could be kept',
      ),
    )
    await expect(restore({ path: "Link.md" })).rejects.toThrow(
      new Error('not a file: "Link.md" is a link that leads nowhere'),
    )
  })

  it("refuses a file that is no note while only notes are served", async () => {
    const { restore, saveFile, writeOutsideServer } = await createRestorableVault()
    await writeOutsideServer("Map.canvas", "{}")
    await saveFile("Map.canvas", "[]")

    await expect(restore({ path: "Map.canvas", notesOnly: true })).rejects.toThrow(
      new Error('path must end in ".md" (received "Map.canvas")'),
    )
  })

  it("refuses while another write to the file runs", async () => {
    const { restore, saveFile, vaultPath, writeOutsideServer } = await createRestorableVault()
    await writeOutsideServer("Plan.md", "first")
    await saveFile("Plan.md", "second")
    const otherWrite = Promise.withResolvers<undefined>()
    const lockedWrite = withExclusiveFileLock(join(vaultPath, "Plan.md"), () => otherWrite.promise)
    onTestFinished(async () => {
      otherWrite.resolve(undefined)
      await lockedWrite
    })

    await expect(restore({ path: "Plan.md" })).rejects.toThrow(
      new Error("concurrent write in progress"),
    )
  })

  it("refuses while another write runs to the file that a path with a backslash names", async () => {
    const { restore, saveFile, vaultPath, writeOutsideServer } = await createRestorableVault()
    await writeOutsideServer("Work/Plan.md", "first")
    await saveFile("Work/Plan.md", "second")
    const otherWrite = Promise.withResolvers<undefined>()
    const notePath = join(vaultPath, "Work/Plan.md")
    const lockedWrite = withExclusiveFileLock(notePath, () => otherWrite.promise)
    onTestFinished(async () => {
      otherWrite.resolve(undefined)
      await lockedWrite
    })

    await expect(restore({ path: "Work\\Plan.md" })).rejects.toThrow(
      new Error("concurrent write in progress"),
    )
  })

  describe("path guards", () => {
    it("refuses an alias of a hidden folder, and creates nothing through it", async () => {
      const { deleteFile, restore, vaultPath, writeOutsideServer } = await createRestorableVault()
      await writeOutsideServer("Work/Plan.md", "first")
      await deleteFile("Work/Plan.md")
      await rm(join(vaultPath, "Work"), { recursive: true })
      await mkdir(join(vaultPath, ".trash"))
      stubLstatAliases(new Map([[join(vaultPath, "Work"), join(vaultPath, ".trash")]]))

      await expect(restore({ path: "Work/Plan.md" })).rejects.toThrow(
        new Error('hidden path blocked: "Work/Plan.md" targets a hidden file or folder'),
      )
      expect(await readdir(vaultPath)).toEqual([".trash"])
    })

    it("holds the file's lock while it checks the stored names", async () => {
      const { restore, saveFile, vaultPath, writeOutsideServer } = await createRestorableVault()
      await writeOutsideServer("Plan.md", "first")
      await saveFile("Plan.md", "second")
      const actualFs = await vi.importActual<typeof import("node:fs/promises")>("node:fs/promises")
      const refusals: unknown[] = []
      onTestFinished(() => vi.mocked(lstat).mockRestore())
      // The check of the stored names makes the restore's first lstat
      vi.mocked(lstat).mockImplementationOnce(async (path, options) => {
        try {
          await withExclusiveFileLock(join(vaultPath, "Plan.md"), async () => {})
        } catch (error) {
          refusals.push(error)
        }
        return actualFs.lstat(path, options)
      })

      await restore({ path: "Plan.md" })

      expect(refusals).toEqual([new Error("concurrent write in progress")])
    })

    it.skipIf(tempDiskIgnoresLetterCase)(
      "refuses to create a deleted note beside another spelling of its name",
      async () => {
        const { deleteFile, restore, vaultPath, writeOutsideServer } = await createRestorableVault()
        await writeOutsideServer("Plan.md", "first")
        await deleteFile("Plan.md")
        await writeOutsideServer("PLAN.md", "another note")

        await expect(restore({ path: "Plan.md" })).rejects.toThrow(
          new Error(
            `EEXIST: a device that ignores letter case can't keep "Plan.md" apart from the existing "PLAN.md"; use that spelling, or a name that differs in more than letter case`,
          ),
        )
        expect(await readdir(vaultPath)).toEqual(["PLAN.md"])
      },
    )
  })
})
