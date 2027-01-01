import { describe, it, expect, onTestFinished, vi } from "vitest"
import { existsSync, mkdtempSync } from "node:fs"
import type { PathLike, Stats } from "node:fs"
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
import { dirname, join, relative } from "node:path"
import { setTimeout as sleep } from "node:timers/promises"
import { letterCaseRenamer } from "../letter-case-renamer.js"
import type { SyncClient } from "../letter-case-renamer.js"
import { logger } from "../../../logger.js"
import { stubRenameWait } from "./helpers/stub-rename-wait.js"
import { createSyncClientDb } from "../../../__tests__/helpers/sync-client-db.js"

// Pass-through spies, so a test can make one call fail as a disk would
vi.mock("node:fs/promises", { spy: true })
// helpers/stub-rename-wait.ts stubs the timer
vi.mock("node:timers/promises", { spy: true })

const actualFs = await vi.importActual<typeof import("node:fs/promises")>("node:fs/promises")

/** A rename's own folder in .vault-cortex-tmp/: "rename-" and a random suffix. */
const PARKING_FOLDER_PATTERN = /\.vault-cortex-tmp\/rename-[^/"]+\//g

/** Replaces the random name of a rename's folder in .vault-cortex-tmp/ with
 *  "<rename>", so a test can state a parked path in full. A parked entry
 *  anywhere else stays unmasked and fails the comparison. */
const maskParkingFolder = (text: string): string => {
  return text.replaceAll(PARKING_FOLDER_PATTERN, ".vault-cortex-tmp/<rename>/")
}

/** The message a rename failed with, its parking folder masked. */
const readFailureMessage = async (rename: Promise<void>): Promise<string> => {
  try {
    await rename
  } catch (error) {
    if (error instanceof Error) return maskParkingFolder(error.message)
    throw error
  }
  throw new Error("the rename succeeded")
}

/** Whether a full path is where a rename parks "Notes/Spec.md". */
const isParkedSpecPath = (fullPath: string): boolean => {
  return maskParkingFolder(fullPath).endsWith("/.vault-cortex-tmp/<rename>/Spec.md")
}

/** A temp vault holding "Notes/Spec.md", and a rename of it to "Notes/spec.md".
 *  The vault is removed when the test ends. */
const setupVault = async () => {
  const vault = mkdtempSync(join(tmpdir(), "letter-case-"))
  onTestFinished(() => rm(vault, { recursive: true, force: true }))
  await mkdir(join(vault, "Notes"))
  await writeFile(join(vault, "Notes/Spec.md"), "spec text\n", "utf8")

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
      },
      logger,
    )
  }

  /** Every file in the vault with its text, by its stored name with the parking
   *  folder masked. */
  const readVaultFiles = async (): Promise<Record<string, string>> => {
    const entries = await readdir(vault, { recursive: true, withFileTypes: true })
    const filePaths = entries
      .filter((entry) => entry.isFile())
      .map((entry) => join(entry.parentPath, entry.name))
    const textsByPath = await Promise.all(
      filePaths.map(async (filePath) => {
        const storedName = maskParkingFolder(relative(vault, filePath))
        return [storedName, await readFile(filePath, "utf8")] as const
      }),
    )
    return Object.fromEntries(textsByPath)
  }

  /** The full path a rename parked "Notes/Spec.md" at, or null before it has. */
  const findParkedSpecPath = async (): Promise<string | null> => {
    const parkingRoot = join(vault, ".vault-cortex-tmp")
    const [parkingFolder] = existsSync(parkingRoot) ? await actualFs.readdir(parkingRoot) : []
    return parkingFolder ? join(parkingRoot, parkingFolder, "Spec.md") : null
  }

  /** The folders .vault-cortex-tmp/ still holds. */
  const readParkingFolders = (): Promise<string[]> => {
    return readdir(join(vault, ".vault-cortex-tmp"))
  }

  return { vault, renameSpec, readVaultFiles, findParkedSpecPath, readParkingFolders }
}

/** Renames as asked and then fails, as a network disk can. */
const renameAndReportFailure = async (source: PathLike, destination: PathLike): Promise<void> => {
  await actualFs.rename(source, destination)
  throw Object.assign(new Error("EIO: i/o error, rename"), {
    errno: -5,
    code: "EIO",
    syscall: "rename",
  })
}

/** A Sync client's list holding the given paths, and the renamer's handle on it. */
const createSyncList = (listedPaths: readonly string[]) => {
  const syncClientDb = createSyncClientDb(listedPaths)
  const syncClient: SyncClient = { kind: "in-container", stateDbPath: syncClientDb.stateDbPath }
  return { ...syncClientDb, syncClient }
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

/** Makes a rename to a refused destination fail, as a full or failing disk
 *  would. */
const refuseRenamesTo = (isRefused: (destinationFullPath: string) => boolean): void => {
  vi.mocked(rename).mockImplementation(async (source, destination) => {
    if (isRefused(String(destination))) {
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
    const { renameSpec, readVaultFiles, readParkingFolders } = await setupVault()
    const filesDuringWait: Record<string, string>[] = []
    stubRenameWait(async () => {
      filesDuringWait.push(await readVaultFiles())
    })

    await renameSpec()

    expect(filesDuringWait).toEqual([{ ".vault-cortex-tmp/<rename>/Spec.md": "spec text\n" }])
    expect(await readVaultFiles()).toEqual({ "Notes/spec.md": "spec text\n" })
    expect(await readParkingFolders()).toEqual([])
  })

  it("keeps the entry when .trash/ is emptied during the wait", async () => {
    const { vault, renameSpec, readVaultFiles } = await setupVault()
    await mkdir(join(vault, ".trash/Notes"), { recursive: true })
    await writeFile(join(vault, ".trash/Notes/Spec.md"), "deleted earlier\n", "utf8")
    stubRenameWait(() => rm(join(vault, ".trash"), { recursive: true, force: true }))

    await renameSpec()

    expect(await readVaultFiles()).toEqual({ "Notes/spec.md": "spec text\n" })
  })

  it("leaves another rename's parked entry in .vault-cortex-tmp/", async () => {
    const { vault, renameSpec, readVaultFiles, readParkingFolders } = await setupVault()
    await mkdir(join(vault, ".vault-cortex-tmp/rename-other"), { recursive: true })
    await writeFile(join(vault, ".vault-cortex-tmp/rename-other/Other.md"), "other\n", "utf8")
    stubRenameWait()

    await renameSpec()

    expect(await readVaultFiles()).toEqual({
      ".vault-cortex-tmp/<rename>/Other.md": "other\n",
      "Notes/spec.md": "spec text\n",
    })
    expect(await readParkingFolders()).toEqual(["rename-other"])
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
    const { vault, renameSpec, readVaultFiles, findParkedSpecPath } = await setupVault()
    stubRenameWait()
    vi.mocked(lstat).mockImplementation(async (path, options) => {
      const parkedSpecPath = await findParkedSpecPath()
      const opensParkedEntry = parkedSpecPath && String(path) === join(vault, "Notes/spec.md")
      return actualFs.lstat(opensParkedEntry ? parkedSpecPath : path, options)
    })
    onTestFinished(() => vi.mocked(lstat).mockRestore())

    await renameSpec()

    expect(await readVaultFiles()).toEqual({ "Notes/spec.md": "spec text\n" })
  })

  it("finishes on a disk that refuses hard links", async () => {
    const { renameSpec, readVaultFiles, readParkingFolders } = await setupVault()
    stubRenameWait()
    refuseHardLinks()

    await renameSpec()

    expect(await readVaultFiles()).toEqual({ "Notes/spec.md": "spec text\n" })
    expect(await readParkingFolders()).toEqual([])
  })

  it("finishes without trying a hard link on a Windows drive", async () => {
    const { renameSpec, readVaultFiles, readParkingFolders } = await setupVault()
    stubRenameWait()
    vi.mocked(link).mockClear()

    await renameSpec({ hardLinksSupported: false })

    expect(link).not.toHaveBeenCalled()
    expect(await readVaultFiles()).toEqual({ "Notes/spec.md": "spec text\n" })
    expect(await readParkingFolders()).toEqual([])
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

  it("succeeds when the parked name cannot be removed afterwards", async () => {
    const { renameSpec, readVaultFiles } = await setupVault()
    stubRenameWait()
    vi.mocked(unlink).mockImplementation(async (path) => {
      if (isParkedSpecPath(String(path))) throw new Error("EACCES: permission denied, unlink")
      return actualFs.unlink(path)
    })
    onTestFinished(() => vi.mocked(unlink).mockRestore())

    await expect(renameSpec()).resolves.toBeUndefined()

    expect(await readVaultFiles()).toEqual({
      ".vault-cortex-tmp/<rename>/Spec.md": "spec text\n",
      "Notes/spec.md": "spec text\n",
    })
  })
})

describe("renameLetterCase when a step fails", () => {
  it("changes nothing when the old name cannot be taken away", async () => {
    const { renameSpec, readVaultFiles, readParkingFolders } = await setupVault()
    refuseRenamesTo(isParkedSpecPath)

    await expect(renameSpec()).rejects.toThrow(
      new Error(
        'move aborted: could not rename to "Notes/spec.md", because the note could not be moved into .vault-cortex-tmp/ first. Nothing was written.',
      ),
    )
    expect(await readVaultFiles()).toEqual({ "Notes/Spec.md": "spec text\n" })
    expect(await readParkingFolders()).toEqual([])
  })

  it("goes on when the disk reports a failure for the park it carried out", async () => {
    const { renameSpec, readVaultFiles, readParkingFolders } = await setupVault()
    stubRenameWait()
    vi.mocked(rename).mockImplementationOnce(renameAndReportFailure)

    await renameSpec()

    expect(await readVaultFiles()).toEqual({ "Notes/spec.md": "spec text\n" })
    expect(await readParkingFolders()).toEqual([])
  })

  it("goes on when the disk reports a failure for the new name it gave", async () => {
    const { renameSpec, readVaultFiles, readParkingFolders } = await setupVault()
    stubRenameWait()
    // The first rename parks the entry, and without hard links the second one
    // gives it the new name
    vi.mocked(rename)
      .mockImplementationOnce(actualFs.rename)
      .mockImplementationOnce(renameAndReportFailure)

    await renameSpec({ hardLinksSupported: false })

    expect(await readVaultFiles()).toEqual({ "Notes/spec.md": "spec text\n" })
    expect(await readParkingFolders()).toEqual([])
  })

  it("goes on when the disk reports a failure for the new name it gave and the parked name still opens", async () => {
    const { vault, renameSpec, readVaultFiles, readParkingFolders } = await setupVault()
    stubRenameWait()
    vi.mocked(rename)
      .mockImplementationOnce(actualFs.rename)
      .mockImplementationOnce(renameAndReportFailure)
    // A Docker Desktop mount keeps opening the parked name, looked up before the
    // rename, while its listing already shows the name gone
    const newFullPath = join(vault, "Notes/spec.md")
    vi.mocked(lstat).mockImplementation(async (path, options) => {
      const opensMovedEntry = isParkedSpecPath(String(path)) && existsSync(newFullPath)
      return actualFs.lstat(opensMovedEntry ? newFullPath : path, options)
    })
    onTestFinished(() => vi.mocked(lstat).mockRestore())

    await renameSpec({ hardLinksSupported: false })

    expect(await readVaultFiles()).toEqual({ "Notes/spec.md": "spec text\n" })
    expect(await readParkingFolders()).toEqual([])
  })

  it("leaves the empty reservation when the parked entry is gone and the new name was not made", async () => {
    const { renameSpec, readVaultFiles } = await setupVault()
    stubRenameWait()
    // The second rename gives the new name, and here another program removes the
    // parked entry just before it. The source is then not listed, so the server
    // cannot tell this from a rename that was made, and keeps what it reserved
    vi.mocked(rename)
      .mockImplementationOnce(actualFs.rename)
      .mockImplementationOnce(async (source, destination) => {
        await actualFs.rm(source)
        return actualFs.rename(source, destination)
      })

    expect(await readFailureMessage(renameSpec({ hardLinksSupported: false }))).toBe(
      'move incomplete: the note is no longer in .vault-cortex-tmp/ and may already be "Notes/spec.md" or "Notes/Spec.md". Check both names before removing anything.',
    )
    expect(await readVaultFiles()).toEqual({ "Notes/spec.md": "" })
  })

  it("keeps an empty note that the disk gave its new name but reported as failed", async () => {
    const { vault, renameSpec, readVaultFiles } = await setupVault()
    await writeFile(join(vault, "Notes/Spec.md"), "", "utf8")
    stubRenameWait()
    vi.mocked(rename)
      .mockImplementationOnce(actualFs.rename)
      .mockImplementationOnce(renameAndReportFailure)

    await renameSpec({ hardLinksSupported: false })

    expect(await readVaultFiles()).toEqual({ "Notes/spec.md": "" })
  })

  it("asks to check both names when another program's file took it before the reservation", async () => {
    const { vault, renameSpec, readVaultFiles, findParkedSpecPath } = await setupVault()
    stubRenameWait()
    // The other program's file has the note's size and modified time, so only
    // the refused reservation shows that nothing was renamed
    const modifiedAt = new Date("2026-06-01T12:00:00Z")
    await actualFs.utimes(join(vault, "Notes/Spec.md"), modifiedAt, modifiedAt)
    // Another program empties the parking folder and creates the new name just
    // before the server reserves it
    vi.mocked(writeFile).mockImplementationOnce(async (file, data, options) => {
      const parkedPath = await findParkedSpecPath()
      const otherFullPath = join(vault, "Notes/spec.md")

      if (parkedPath) await actualFs.rm(parkedPath)
      await actualFs.writeFile(otherFullPath, "SPEC TEXT\n", "utf8")
      await actualFs.utimes(otherFullPath, modifiedAt, modifiedAt)
      return actualFs.writeFile(file, data, options)
    })

    expect(await readFailureMessage(renameSpec({ hardLinksSupported: false }))).toBe(
      'move incomplete: the note is no longer in .vault-cortex-tmp/ and may already be "Notes/spec.md" or "Notes/Spec.md". Check both names before removing anything.',
    )
    expect(await readVaultFiles()).toEqual({ "Notes/spec.md": "SPEC TEXT\n" })
  })

  it("keeps an empty renamed note when its old folder cannot be listed after a false failure", async () => {
    const { vault, renameSpec, readVaultFiles } = await setupVault()
    await writeFile(join(vault, "Notes/Spec.md"), "", "utf8")
    stubRenameWait()
    // The rename that gives the new name is made and reported as failed, and the
    // next listing, the one that would show whether it was made, fails
    vi.mocked(rename)
      .mockImplementationOnce(actualFs.rename)
      .mockImplementationOnce(async (source, destination) => {
        vi.mocked(readdir).mockRejectedValueOnce(
          Object.assign(new Error("EIO: i/o error, scandir"), { errno: -5, code: "EIO" }),
        )
        return renameAndReportFailure(source, destination)
      })

    await renameSpec({ hardLinksSupported: false })

    expect(await readVaultFiles()).toEqual({ "Notes/spec.md": "" })
  })

  it("keeps the renamed note when a lookup reports the reservation's size after a false failure", async () => {
    const { vault, renameSpec, readVaultFiles } = await setupVault()
    stubRenameWait()
    const targetFullPath = join(vault, "Notes/spec.md")
    const reservationStats: Stats[] = []
    // The rename that gives the new name is made and reported as failed, and a
    // network client's cache keeps answering a lookup of the new name with the
    // empty reservation it created there
    vi.mocked(rename)
      .mockImplementationOnce(actualFs.rename)
      .mockImplementationOnce(async (source, destination) => {
        reservationStats.push(await actualFs.lstat(destination))
        return renameAndReportFailure(source, destination)
      })
    vi.mocked(lstat).mockImplementation(async (path, options) => {
      const [cachedStats] = reservationStats
      const answersCached = String(path) === targetFullPath && cachedStats
      return answersCached ? cachedStats : actualFs.lstat(path, options)
    })
    onTestFinished(() => vi.mocked(lstat).mockRestore())

    expect(await readFailureMessage(renameSpec({ hardLinksSupported: false }))).toBe(
      'move incomplete: the note is no longer in .vault-cortex-tmp/ and may already be "Notes/spec.md" or "Notes/Spec.md". Check both names before removing anything.',
    )

    expect(await readVaultFiles()).toEqual({ "Notes/spec.md": "spec text\n" })
  })

  it("asks to check both names when another program's file replaced the reservation", async () => {
    const { renameSpec, readVaultFiles } = await setupVault()
    stubRenameWait()
    // The second rename gives the new name; before it, another program removes
    // the parked entry and writes over the empty reservation
    vi.mocked(rename)
      .mockImplementationOnce(actualFs.rename)
      .mockImplementationOnce(async (source, destination) => {
        await actualFs.rm(source)
        await actualFs.writeFile(destination, "from another device\n", "utf8")
        return actualFs.rename(source, destination)
      })

    expect(await readFailureMessage(renameSpec({ hardLinksSupported: false }))).toBe(
      'move incomplete: the note is no longer in .vault-cortex-tmp/ and may already be "Notes/spec.md" or "Notes/Spec.md". Check both names before removing anything.',
    )
    expect(await readVaultFiles()).toEqual({ "Notes/spec.md": "from another device\n" })
  })

  it.each([
    { label: "an i/o error", code: "EIO", errno: -5 },
    // A network disk that sends the request again answers the retry with EEXIST,
    // because the first request made the link
    { label: "EEXIST", code: "EEXIST", errno: -17 },
  ])("goes on when the disk reports $label for a hard link it made", async ({ code, errno }) => {
    const { renameSpec, readVaultFiles, readParkingFolders } = await setupVault()
    stubRenameWait()
    vi.mocked(link).mockImplementationOnce(async (existingPath, newPath) => {
      await actualFs.link(existingPath, newPath)
      throw Object.assign(new Error(`${code}: reported failure, link`), {
        errno,
        code,
        syscall: "link",
      })
    })

    await renameSpec()

    expect(await readVaultFiles()).toEqual({ "Notes/spec.md": "spec text\n" })
    expect(await readParkingFolders()).toEqual([])
  })

  it("puts the entry back when the new name cannot be created", async () => {
    const { vault, renameSpec, readVaultFiles } = await setupVault()
    stubRenameWait()
    refuseHardLinks()
    refuseRenamesTo((destination) => destination === join(vault, "Notes/spec.md"))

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
    const spellings = [join(vault, "Notes/spec.md"), join(vault, "Notes/Spec.md")]
    refuseRenamesTo((destination) => spellings.includes(destination))

    expect(await readFailureMessage(renameSpec())).toBe(
      'move incomplete: could not put "Notes/Spec.md" back. The note is in the vault as ".vault-cortex-tmp/<rename>/Spec.md"; ask the vault\'s owner to move it back.',
    )
    expect(await readVaultFiles()).toEqual({ ".vault-cortex-tmp/<rename>/Spec.md": "spec text\n" })
  })

  it("asks to check both names when the rename's folder in .vault-cortex-tmp/ is removed during the wait", async () => {
    const { renameSpec, readVaultFiles, readParkingFolders, findParkedSpecPath } =
      await setupVault()
    stubRenameWait(async () => {
      const parkedPath = await findParkedSpecPath()

      if (parkedPath) await actualFs.rm(dirname(parkedPath), { recursive: true })
    })

    expect(await readFailureMessage(renameSpec())).toBe(
      'move incomplete: the note is no longer in .vault-cortex-tmp/ and may already be "Notes/spec.md" or "Notes/Spec.md". Check both names before removing anything.',
    )
    expect(await readParkingFolders()).toEqual([])
    expect(await readVaultFiles()).toEqual({})
  })

  it("names the parked entry when its folder cannot be listed after the put-back fails", async () => {
    const { vault, renameSpec, readVaultFiles, readParkingFolders, findParkedSpecPath } =
      await setupVault()
    const warnSpy = vi.spyOn(logger, "warn")
    onTestFinished(() => warnSpy.mockRestore())
    // Another program creates a third spelling, so neither name can be given,
    // and the listing that would show whether the entry is still parked fails
    stubRenameWait(async () => {
      await writeFile(join(vault, "Notes/SPEC.md"), "from another device\n", "utf8")
      const parkedPath = await findParkedSpecPath()

      if (!parkedPath) throw new Error("the entry was not parked")
      vi.mocked(readdir).mockImplementation(async (path, options) => {
        if (String(path) === dirname(parkedPath)) {
          throw Object.assign(new Error("EIO: i/o error, scandir"), { errno: -5, code: "EIO" })
        }
        return actualFs.readdir(path, options)
      })
    })
    onTestFinished(() => vi.mocked(readdir).mockRestore())

    expect(await readFailureMessage(renameSpec())).toBe(
      'move incomplete: another program created "Notes/SPEC.md" during the rename, and it was left as it is. The note is in the vault as ".vault-cortex-tmp/<rename>/Spec.md"; ask the vault\'s owner to move it back.',
    )
    const [parkingFolder] = await readParkingFolders()
    expect(warnSpy).toHaveBeenCalledExactlyOnceWith(
      "could not list a letter-case rename's folder in .vault-cortex-tmp/",
      {
        path: `.vault-cortex-tmp/${parkingFolder}/Spec.md`,
        error: "[Error]: EIO: i/o error, scandir",
      },
    )
    expect(await readVaultFiles()).toEqual({
      ".vault-cortex-tmp/<rename>/Spec.md": "spec text\n",
      "Notes/SPEC.md": "from another device\n",
    })
  })

  it.each([
    { label: "the old spelling", createdPath: "Notes/Spec.md" },
    { label: "the new spelling", createdPath: "Notes/spec.md" },
    { label: "a third spelling", createdPath: "Notes/SPEC.md" },
  ])(
    "leaves both alone when another program creates $label during the wait",
    async ({ createdPath }) => {
      const { vault, renameSpec, readVaultFiles } = await setupVault()
      stubRenameWait(() => writeFile(join(vault, createdPath), "from another device\n", "utf8"))

      expect(await readFailureMessage(renameSpec())).toBe(
        `move incomplete: another program created "${createdPath}" during the rename, and it was left as it is. The note is in the vault as ".vault-cortex-tmp/<rename>/Spec.md"; ask the vault's owner to move it back.`,
      )
      expect(await readVaultFiles()).toEqual({
        ".vault-cortex-tmp/<rename>/Spec.md": "spec text\n",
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

    expect(await readFailureMessage(renameSpec())).toBe(
      'move incomplete: another program created "Notes/spec.md" during the rename, and it was left as it is. The note is in the vault as ".vault-cortex-tmp/<rename>/Spec.md"; ask the vault\'s owner to move it back.',
    )
    expect(await readVaultFiles()).toEqual({
      ".vault-cortex-tmp/<rename>/Spec.md": "spec text\n",
      "Notes/spec.md": "from another device\n",
    })
  })

  it("leaves a file alone that appears after the check on a disk without hard links", async () => {
    const { vault, renameSpec, readVaultFiles } = await setupVault()
    stubRenameWait()
    // The parked entry is read after the folder's listing and before the rename
    vi.mocked(lstat).mockImplementation(async (path, options) => {
      if (isParkedSpecPath(String(path))) {
        await writeFile(join(vault, "Notes/spec.md"), "from another device\n", "utf8")
      }
      return actualFs.lstat(path, options)
    })
    onTestFinished(() => vi.mocked(lstat).mockRestore())

    expect(await readFailureMessage(renameSpec({ hardLinksSupported: false }))).toBe(
      'move incomplete: another program created "Notes/spec.md" during the rename, and it was left as it is. The note is in the vault as ".vault-cortex-tmp/<rename>/Spec.md"; ask the vault\'s owner to move it back.',
    )
    expect(await readVaultFiles()).toEqual({
      ".vault-cortex-tmp/<rename>/Spec.md": "spec text\n",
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
      { ".vault-cortex-tmp/<rename>/Spec.md": "spec text\n" },
      { ".vault-cortex-tmp/<rename>/Spec.md": "spec text\n" },
      { ".vault-cortex-tmp/<rename>/Spec.md": "spec text\n" },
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

  it("names the old name too when the disk reports a failure for the put-back it made", async () => {
    const { vault, renameSpec, readVaultFiles } = await setupVault()
    const { syncClient } = createSyncList(["Notes/Spec.md"])
    stubRenameWait()
    const oldFullPath = join(vault, "Notes/Spec.md")
    const reservationStats: Stats[] = []
    // The rename that puts the entry back is made and reported as failed, and a
    // network client's cache keeps answering a lookup of the old name with the
    // empty reservation it created there
    vi.mocked(rename)
      .mockImplementationOnce(actualFs.rename)
      .mockImplementationOnce(async (source, destination) => {
        reservationStats.push(await actualFs.lstat(destination))
        return renameAndReportFailure(source, destination)
      })
    vi.mocked(lstat).mockImplementation(async (path, options) => {
      const [cachedStats] = reservationStats
      const answersCached = String(path) === oldFullPath && cachedStats
      return answersCached ? cachedStats : actualFs.lstat(path, options)
    })
    onTestFinished(() => vi.mocked(lstat).mockRestore())

    expect(await readFailureMessage(renameSpec({ syncClient, hardLinksSupported: false }))).toBe(
      'move incomplete: the note is no longer in .vault-cortex-tmp/ and may already be "Notes/spec.md" or "Notes/Spec.md". Check both names before removing anything.',
    )
    expect(await readVaultFiles()).toEqual({ "Notes/Spec.md": "spec text\n" })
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

    expect(await readFailureMessage(renameSpec({ syncClient }))).toBe(
      'move incomplete: another program created "Notes/SPEC.md" during the rename, and it was left as it is. Ask the vault\'s owner to restore "Notes/Spec.md" from Obsidian Sync\'s deleted files; the server also holds it as ".vault-cortex-tmp/<rename>/Spec.md".',
    )
    expect(await readVaultFiles()).toEqual({
      ".vault-cortex-tmp/<rename>/Spec.md": "spec text\n",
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

    expect(await readFailureMessage(renameSpec({ syncClient }))).toBe(
      'move incomplete: another program created "Notes/Spec.md" during the rename, and it was left as it is. Ask the vault\'s owner to restore "Notes/Spec.md" from Obsidian Sync\'s deleted files; the server also holds it as ".vault-cortex-tmp/<rename>/Spec.md".',
    )
    expect(await readVaultFiles()).toEqual({
      ".vault-cortex-tmp/<rename>/Spec.md": "spec text\n",
      "Notes/Spec.md": "from another device\n",
    })
  })
})
