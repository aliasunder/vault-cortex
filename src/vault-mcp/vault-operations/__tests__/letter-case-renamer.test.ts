import { describe, it, expect, onTestFinished, vi } from "vitest"
import Database from "better-sqlite3"
import { mkdtempSync } from "node:fs"
import {
  link,
  lstat,
  mkdir,
  readFile,
  readdir,
  readlink,
  rename,
  rm,
  symlink,
  unlink,
  writeFile,
} from "node:fs/promises"
import { tmpdir } from "node:os"
import { join, relative } from "node:path"
import { setTimeout as sleep } from "node:timers/promises"
import { letterCaseRenamer } from "../letter-case-renamer.js"
import type { SyncClient } from "../letter-case-renamer.js"
import { trashDomainLockKey } from "../vault-filesystem.js"
import { withFileLock } from "../../../utils/file-write-lock.js"
import { logger } from "../../../logger.js"
import { stubRenameWait } from "./helpers/stub-rename-wait.js"

// Pass-through spies, so a test can make one call fail as a disk would
vi.mock("node:fs/promises", { spy: true })
// helpers/stub-rename-wait.ts stubs the timer
vi.mock("node:timers/promises", { spy: true })

const actualFs = await vi.importActual<typeof import("node:fs/promises")>("node:fs/promises")
const actualTimers =
  await vi.importActual<typeof import("node:timers/promises")>("node:timers/promises")

/** A temp vault holding "Notes/Spec.md", and a rename of it to "Notes/spec.md".
 *  Both are removed when the test ends. */
const setupVault = async () => {
  const vault = mkdtempSync(join(tmpdir(), "letter-case-"))
  onTestFinished(() => rm(vault, { recursive: true, force: true }))
  await mkdir(join(vault, "Notes"))
  await writeFile(join(vault, "Notes/Spec.md"), "spec text\n", "utf8")
  const clearStaleTrashEntry = vi.fn<(trashRelativePath: string) => void>()

  const renameSpec = (
    params: { syncClient?: SyncClient; hardLinksSupported?: boolean } = {},
  ): Promise<void> => {
    return letterCaseRenamer.renameLetterCase(
      {
        vaultPath: vault,
        oldPath: "Notes/Spec.md",
        newPath: "Notes/spec.md",
        kind: "note",
        hardLinksSupported: params.hardLinksSupported ?? true,
        syncClient: params.syncClient ?? { kind: "unknown" },
        clearStaleTrashEntry,
      },
      logger,
    )
  }

  /** Every file in the vault with its text, by its stored name. */
  const readVaultFiles = async (): Promise<Record<string, string>> => {
    const entries = await readdir(vault, { recursive: true, withFileTypes: true })
    const filePaths = entries
      .filter((entry) => entry.isFile())
      .map((entry) => join(entry.parentPath, entry.name))
    const textsByPath = await Promise.all(
      filePaths.map(async (filePath) => {
        return [relative(vault, filePath), await readFile(filePath, "utf8")] as const
      }),
    )
    return Object.fromEntries(textsByPath)
  }

  return { vault, renameSpec, readVaultFiles, clearStaleTrashEntry }
}

/** A Sync client's list holding the given paths, laid out as obsidian-headless
 *  lays it out. */
const createSyncList = (listedPaths: readonly string[]) => {
  const folder = mkdtempSync(join(tmpdir(), "letter-case-sync-"))
  const stateDbPath = join(folder, "state.db")
  const clientDb = new Database(stateDbPath)
  clientDb.pragma("journal_mode = WAL")
  clientDb.exec("CREATE TABLE local_files (path TEXT PRIMARY KEY, data TEXT NOT NULL)")
  const insertListedFile = clientDb.prepare("INSERT INTO local_files (path, data) VALUES (?, '{}')")
  const deleteListedFile = clientDb.prepare("DELETE FROM local_files WHERE path = ?")

  for (const path of listedPaths) insertListedFile.run(path)
  onTestFinished(async () => {
    clientDb.close()
    await rm(folder, { recursive: true, force: true })
  })

  const syncClient: SyncClient = { kind: "in-container", stateDbPath }
  return {
    syncClient,
    clientDb,
    addPath: (path: string) => insertListedFile.run(path),
    dropPath: (path: string) => deleteListedFile.run(path),
  }
}

/** Makes every hard link fail as a disk without them does. */
const refuseHardLinks = (): void => {
  vi.mocked(link).mockImplementation(async (existingPath, newPath) => {
    throw Object.assign(
      new Error(`EPERM: operation not permitted, link '${existingPath}' -> '${newPath}'`),
      { errno: -1, code: "EPERM", syscall: "link" },
    )
  })
  onTestFinished(() => vi.mocked(link).mockRestore())
}

/** Makes a rename out of .trash/ to any of the target names fail, as a full or
 *  failing disk would. */
const refuseRenamesTo = (targetFullPaths: readonly string[]): void => {
  vi.mocked(rename).mockImplementation(async (source, destination) => {
    if (targetFullPaths.includes(String(destination))) {
      throw Object.assign(new Error("EIO: i/o error, rename"), {
        errno: -5,
        code: "EIO",
        syscall: "rename",
      })
    }
    return actualFs.rename(source, destination)
  })
  onTestFinished(() => vi.mocked(rename).mockRestore())
}

describe("renameLetterCase", () => {
  it("takes the old name away before the wait and creates the new one after it", async () => {
    const { vault, renameSpec, readVaultFiles } = await setupVault()
    const filesDuringWait: Record<string, string>[] = []
    stubRenameWait(async () => {
      filesDuringWait.push(await readVaultFiles())
    })

    await renameSpec()

    expect(filesDuringWait).toEqual([{ ".trash/Notes/Spec.md": "spec text\n" }])
    expect(await readVaultFiles()).toEqual({ "Notes/spec.md": "spec text\n" })
    expect(await readdir(join(vault, ".trash"))).toEqual([])
  })

  it("pauses five seconds when there is no list to show that the old name left", async () => {
    const { renameSpec } = await setupVault()
    stubRenameWait()

    await renameSpec()

    expect(vi.mocked(sleep).mock.calls).toEqual([[5_000]])
  })

  it("finishes where a rename between the two spellings changes nothing", async () => {
    // A Docker Desktop mount and a FAT disk report success for such a rename
    // and keep the old name
    const { vault, renameSpec, readVaultFiles } = await setupVault()
    stubRenameWait()
    const spellings = [join(vault, "Notes/Spec.md"), join(vault, "Notes/spec.md")]
    vi.mocked(rename).mockImplementation(async (source, destination) => {
      if (spellings.includes(String(source)) && spellings.includes(String(destination))) return
      return actualFs.rename(source, destination)
    })
    onTestFinished(() => vi.mocked(rename).mockRestore())

    await renameSpec()

    expect(await readVaultFiles()).toEqual({ "Notes/spec.md": "spec text\n" })
  })

  it("finishes where the new spelling keeps opening the parked entry", async () => {
    // A Docker Desktop mount does this for any spelling looked up before, while
    // its listing already shows the name gone
    const { vault, renameSpec, readVaultFiles } = await setupVault()
    stubRenameWait()
    vi.mocked(lstat).mockImplementation(async (path, options) => {
      const opensParkedEntry = String(path) === join(vault, "Notes/spec.md")
      return actualFs.lstat(opensParkedEntry ? join(vault, ".trash/Notes/Spec.md") : path, options)
    })
    onTestFinished(() => vi.mocked(lstat).mockRestore())

    await renameSpec()

    expect(await readVaultFiles()).toEqual({ "Notes/spec.md": "spec text\n" })
  })

  it("finishes on a disk that refuses hard links", async () => {
    const { vault, renameSpec, readVaultFiles } = await setupVault()
    stubRenameWait()
    refuseHardLinks()

    await renameSpec()

    expect(await readVaultFiles()).toEqual({ "Notes/spec.md": "spec text\n" })
    expect(await readdir(join(vault, ".trash"))).toEqual([])
  })

  it("finishes without trying a hard link on a Windows drive", async () => {
    const { vault, renameSpec, readVaultFiles } = await setupVault()
    stubRenameWait()
    vi.mocked(link).mockClear()

    await renameSpec({ hardLinksSupported: false })

    expect(link).not.toHaveBeenCalled()
    expect(await readVaultFiles()).toEqual({ "Notes/spec.md": "spec text\n" })
    expect(await readdir(join(vault, ".trash"))).toEqual([])
  })

  it("renames a symlink without hard-linking it and keeps its target", async () => {
    const { vault, renameSpec } = await setupVault()
    await rm(join(vault, "Notes/Spec.md"))
    await writeFile(join(vault, "Notes/target.md"), "target text\n", "utf8")
    await symlink("target.md", join(vault, "Notes/Spec.md"))
    stubRenameWait()
    vi.mocked(link).mockClear()

    await renameSpec()

    // Whether a hard link follows a symlink depends on the system, so the
    // listing alone would not show that none was tried
    expect(link).not.toHaveBeenCalled()
    expect((await readdir(join(vault, "Notes"))).toSorted()).toEqual(["spec.md", "target.md"])
    expect(await readlink(join(vault, "Notes/spec.md"))).toBe("target.md")
  })

  it("creates the folder again when it was pruned during the wait", async () => {
    const { vault, renameSpec, readVaultFiles } = await setupVault()
    stubRenameWait(() => rm(join(vault, "Notes"), { recursive: true, force: true }))

    await renameSpec()

    expect(await readVaultFiles()).toEqual({ "Notes/spec.md": "spec text\n" })
  })

  it("parks beside an earlier trash entry of the same name and leaves that one there", async () => {
    const { vault, renameSpec, readVaultFiles, clearStaleTrashEntry } = await setupVault()
    await mkdir(join(vault, ".trash/Notes"), { recursive: true })
    await writeFile(join(vault, ".trash/Notes/Spec.md"), "deleted earlier\n", "utf8")
    stubRenameWait()

    await renameSpec()

    expect(await readVaultFiles()).toEqual({
      ".trash/Notes/Spec.md": "deleted earlier\n",
      "Notes/spec.md": "spec text\n",
    })
    expect(clearStaleTrashEntry).toHaveBeenCalledTimes(1)
    expect(clearStaleTrashEntry).toHaveBeenCalledWith(".trash/Notes/Spec 1.md")
  })

  it("succeeds when the parked name cannot be removed afterwards", async () => {
    const { vault, renameSpec, readVaultFiles } = await setupVault()
    stubRenameWait()
    const parkedFullPath = join(vault, ".trash/Notes/Spec.md")
    vi.mocked(unlink).mockImplementation(async (path) => {
      if (String(path) === parkedFullPath) throw new Error("EACCES: permission denied, unlink")
      return actualFs.unlink(path)
    })
    onTestFinished(() => vi.mocked(unlink).mockRestore())

    await expect(renameSpec()).resolves.toBeUndefined()

    expect(await readVaultFiles()).toEqual({
      ".trash/Notes/Spec.md": "spec text\n",
      "Notes/spec.md": "spec text\n",
    })
  })

  it("cleans up .trash/ only after the delete or sweep that is working there", async () => {
    const { vault, renameSpec, readVaultFiles } = await setupVault()
    const filesWhileLocked: Record<string, string>[] = []
    const lockHolders: Promise<void>[] = []
    // Taken during the wait, because parking the entry needs the lock too
    stubRenameWait(async () => {
      lockHolders.push(
        withFileLock(trashDomainLockKey(vault), async () => {
          await vi.waitFor(
            async () => {
              expect(await readdir(join(vault, "Notes"))).toEqual(["spec.md"])
            },
            { timeout: 4_000 },
          )
          // Long enough for a cleanup that ignores the lock to finish
          await actualTimers.setTimeout(50)
          filesWhileLocked.push(await readVaultFiles())
        }),
      )
    })

    await renameSpec()
    await Promise.all(lockHolders)

    expect(filesWhileLocked).toEqual([
      { ".trash/Notes/Spec.md": "spec text\n", "Notes/spec.md": "spec text\n" },
    ])
    expect(await readVaultFiles()).toEqual({ "Notes/spec.md": "spec text\n" })
  })
})

describe("renameLetterCase when a step fails", () => {
  it("changes nothing when the old name cannot be taken away", async () => {
    const { vault, renameSpec, readVaultFiles } = await setupVault()
    refuseRenamesTo([join(vault, ".trash/Notes/Spec.md")])

    await expect(renameSpec()).rejects.toThrow(
      new Error(
        'move aborted: could not rename to "Notes/spec.md", because the note could not be moved through .trash/. Nothing was written.',
      ),
    )
    expect(await readVaultFiles()).toEqual({ "Notes/Spec.md": "spec text\n" })
  })

  it("puts the entry back when the new name cannot be created", async () => {
    const { vault, renameSpec, readVaultFiles } = await setupVault()
    stubRenameWait()
    refuseHardLinks()
    refuseRenamesTo([join(vault, "Notes/spec.md")])

    await expect(renameSpec()).rejects.toThrow(
      new Error(
        'move aborted: could not rename to "Notes/spec.md", so the note is back under its old name.',
      ),
    )
    expect(await readVaultFiles()).toEqual({ "Notes/Spec.md": "spec text\n" })
  })

  it("names the parked entry when neither name can be created", async () => {
    const { vault, renameSpec, readVaultFiles } = await setupVault()
    stubRenameWait()
    refuseHardLinks()
    refuseRenamesTo([join(vault, "Notes/spec.md"), join(vault, "Notes/Spec.md")])

    await expect(renameSpec()).rejects.toThrow(
      new Error(
        'move incomplete: could not put "Notes/Spec.md" back. The note is in the vault as ".trash/Notes/Spec.md"; ask the vault\'s owner to move it back.',
      ),
    )
    expect(await readVaultFiles()).toEqual({ ".trash/Notes/Spec.md": "spec text\n" })
  })

  it.each(["Notes/Spec.md", "Notes/spec.md", "Notes/SPEC.md"])(
    "leaves both alone when another program creates %s during the wait",
    async (createdPath) => {
      const { vault, renameSpec, readVaultFiles } = await setupVault()
      stubRenameWait(() => writeFile(join(vault, createdPath), "from another device\n", "utf8"))

      await expect(renameSpec()).rejects.toThrow(
        new Error(
          `move incomplete: another program created "${createdPath}" during the rename, and it was left as it is. The note is in the vault as ".trash/Notes/Spec.md"; ask the vault's owner to move it back.`,
        ),
      )
      expect(await readVaultFiles()).toEqual({
        ".trash/Notes/Spec.md": "spec text\n",
        [createdPath]: "from another device\n",
      })
    },
  )

  it("leaves a file alone that appears between the check and the hard link", async () => {
    const { renameSpec, readVaultFiles } = await setupVault()
    stubRenameWait()
    vi.mocked(link).mockImplementationOnce(async (existingPath, newPath) => {
      await writeFile(newPath, "from another device\n", "utf8")
      return actualFs.link(existingPath, newPath)
    })

    await expect(renameSpec()).rejects.toThrow(
      new Error(
        'move incomplete: another program created "Notes/spec.md" during the rename, and it was left as it is. The note is in the vault as ".trash/Notes/Spec.md"; ask the vault\'s owner to move it back.',
      ),
    )
    expect(await readVaultFiles()).toEqual({
      ".trash/Notes/Spec.md": "spec text\n",
      "Notes/spec.md": "from another device\n",
    })
  })

  it("leaves a file alone that appears after the check on a disk without hard links", async () => {
    const { vault, renameSpec, readVaultFiles } = await setupVault()
    stubRenameWait()
    // The parked entry is read after the folder's listing and before the rename
    const parkedFullPath = join(vault, ".trash/Notes/Spec.md")
    vi.mocked(lstat).mockImplementation(async (path, options) => {
      if (String(path) === parkedFullPath) {
        await writeFile(join(vault, "Notes/spec.md"), "from another device\n", "utf8")
      }
      return actualFs.lstat(path, options)
    })
    onTestFinished(() => vi.mocked(lstat).mockRestore())

    await expect(renameSpec({ hardLinksSupported: false })).rejects.toThrow(
      new Error(
        'move incomplete: another program created "Notes/spec.md" during the rename, and it was left as it is. The note is in the vault as ".trash/Notes/Spec.md"; ask the vault\'s owner to move it back.',
      ),
    )
    expect(await readVaultFiles()).toEqual({
      ".trash/Notes/Spec.md": "spec text\n",
      "Notes/spec.md": "from another device\n",
    })
  })
})

describe("renameLetterCase with the container's own Sync client", () => {
  it("creates the new name as soon as the client's list drops the old one", async () => {
    const { renameSpec, readVaultFiles } = await setupVault()
    const { syncClient, dropPath } = createSyncList(["Notes/Spec.md"])
    const filesDuringWait: Record<string, string>[] = []
    stubRenameWait(async () => {
      filesDuringWait.push(await readVaultFiles())

      if (filesDuringWait.length === 3) dropPath("Notes/Spec.md")
    })

    await renameSpec({ syncClient })

    // Three waits with the entry parked, and none after the row left
    expect(filesDuringWait).toEqual([
      { ".trash/Notes/Spec.md": "spec text\n" },
      { ".trash/Notes/Spec.md": "spec text\n" },
      { ".trash/Notes/Spec.md": "spec text\n" },
    ])
    expect(vi.mocked(sleep).mock.calls).toEqual([[50], [50], [50]])
    expect(await readVaultFiles()).toEqual({ "Notes/spec.md": "spec text\n" })
  })

  it("puts the entry back when the client never drops the old name", async () => {
    const { renameSpec, readVaultFiles } = await setupVault()
    const { syncClient } = createSyncList(["Notes/Spec.md"])
    stubRenameWait()

    await expect(renameSpec({ syncClient })).rejects.toThrow(
      new Error(
        'move aborted: Obsidian Sync has not noticed that "Notes/Spec.md" left, so the note is back under that name. Retry in a minute.',
      ),
    )
    expect(await readVaultFiles()).toEqual({ "Notes/Spec.md": "spec text\n" })
    // 120 polls of 50 ms: 6 seconds
    expect(sleep).toHaveBeenCalledTimes(120)
  })

  it("pauses when the client does not list the entry yet, then waits for a row it adds", async () => {
    const { renameSpec, readVaultFiles } = await setupVault()
    const { syncClient, addPath, dropPath } = createSyncList([])
    const waits: number[] = []
    stubRenameWait(async () => {
      waits.push(waits.length)

      if (waits.length === 1) addPath("Notes/Spec.md")
      if (waits.length === 2) dropPath("Notes/Spec.md")
    })

    await renameSpec({ syncClient })

    expect(vi.mocked(sleep).mock.calls).toEqual([[5_000], [50]])
    expect(await readVaultFiles()).toEqual({ "Notes/spec.md": "spec text\n" })
  })

  it("gives a row the client adds during the pause one more second to leave", async () => {
    const { renameSpec, readVaultFiles } = await setupVault()
    const { syncClient, addPath } = createSyncList([])
    const waits: number[] = []
    stubRenameWait(async () => {
      waits.push(waits.length)

      if (waits.length === 1) addPath("Notes/Spec.md")
    })

    await expect(renameSpec({ syncClient })).rejects.toThrow(
      new Error(
        'move aborted: Obsidian Sync has not noticed that "Notes/Spec.md" left, so the note is back under that name. Retry in a minute.',
      ),
    )
    // The pause, then 20 polls of 50 ms
    expect(vi.mocked(sleep).mock.calls).toEqual([
      [5_000],
      ...Array.from({ length: 20 }, () => [50]),
    ])
    expect(await readVaultFiles()).toEqual({ "Notes/Spec.md": "spec text\n" })
  })

  it("puts the entry back as soon as the list stops being readable", async () => {
    const { renameSpec, readVaultFiles } = await setupVault()
    const { syncClient, clientDb } = createSyncList(["Notes/Spec.md"])
    stubRenameWait(async () => {
      clientDb.exec("DROP TABLE local_files")
    })

    await expect(renameSpec({ syncClient })).rejects.toThrow(
      new Error(
        'move aborted: Obsidian Sync has not noticed that "Notes/Spec.md" left, so the note is back under that name. Retry in a minute.',
      ),
    )
    // One wait, so the failed read ended the polling and not its time limit
    expect(sleep).toHaveBeenCalledTimes(1)
    expect(await readVaultFiles()).toEqual({ "Notes/Spec.md": "spec text\n" })
  })

  it("leaves both alone when the client never drops the old name and another program creates a spelling of it", async () => {
    const { vault, renameSpec, readVaultFiles } = await setupVault()
    const { syncClient } = createSyncList(["Notes/Spec.md"])
    stubRenameWait(() => writeFile(join(vault, "Notes/SPEC.md"), "from another device\n", "utf8"))

    await expect(renameSpec({ syncClient })).rejects.toThrow(
      new Error(
        'move incomplete: another program created "Notes/SPEC.md" during the rename, and it was left as it is. Ask the vault\'s owner to restore "Notes/Spec.md" from Obsidian Sync\'s deleted files; the server also holds it as ".trash/Notes/Spec.md".',
      ),
    )
    expect(await readVaultFiles()).toEqual({
      ".trash/Notes/Spec.md": "spec text\n",
      "Notes/SPEC.md": "from another device\n",
    })
  })

  it("closes the client's list when the rename fails", async () => {
    const { renameSpec } = await setupVault()
    const { syncClient, clientDb } = createSyncList(["Notes/Spec.md"])
    stubRenameWait()

    await expect(renameSpec({ syncClient })).rejects.toThrow(
      new Error(
        'move aborted: Obsidian Sync has not noticed that "Notes/Spec.md" left, so the note is back under that name. Retry in a minute.',
      ),
    )

    // SQLite leaves WAL mode only when no other connection has the file open
    clientDb.pragma("busy_timeout = 0")
    expect(clientDb.pragma("journal_mode = DELETE", { simple: true })).toBe("delete")
  })

  it.each([
    { label: "has no path", stateDbPath: undefined },
    { label: "is missing", stateDbPath: "/nonexistent/state.db" },
  ])("changes nothing when the list $label", async ({ stateDbPath }) => {
    const { vault, renameSpec, readVaultFiles } = await setupVault()

    await expect(renameSpec({ syncClient: { kind: "in-container", stateDbPath } })).rejects.toThrow(
      new Error(
        "move aborted: cannot read Obsidian Sync's record of the vault, which shows when a letter-case rename of \"Notes/Spec.md\" is safe. Nothing was written. Ask the server's operator to restart the server.",
      ),
    )
    expect(await readdir(vault)).toEqual(["Notes"])
    expect(await readVaultFiles()).toEqual({ "Notes/Spec.md": "spec text\n" })
  })

  it("points to Sync's deleted files when the entry stays parked", async () => {
    const { vault, renameSpec, readVaultFiles } = await setupVault()
    const { syncClient, dropPath } = createSyncList(["Notes/Spec.md"])
    stubRenameWait(async () => {
      dropPath("Notes/Spec.md")
      await writeFile(join(vault, "Notes/Spec.md"), "from another device\n", "utf8")
    })

    await expect(renameSpec({ syncClient })).rejects.toThrow(
      new Error(
        'move incomplete: another program created "Notes/Spec.md" during the rename, and it was left as it is. Ask the vault\'s owner to restore "Notes/Spec.md" from Obsidian Sync\'s deleted files; the server also holds it as ".trash/Notes/Spec.md".',
      ),
    )
    expect(await readVaultFiles()).toEqual({
      ".trash/Notes/Spec.md": "spec text\n",
      "Notes/Spec.md": "from another device\n",
    })
  })
})
