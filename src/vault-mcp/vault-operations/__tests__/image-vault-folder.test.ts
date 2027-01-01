import {
  access,
  chmod,
  mkdir,
  mkdtemp,
  readdir,
  realpath,
  rm,
  stat,
  symlink,
  writeFile,
} from "node:fs/promises"
import { constants } from "node:fs"
import { tmpdir } from "node:os"
import { dirname, join } from "node:path"
import { describe, expect, it, onTestFinished, vi } from "vitest"
import { logger } from "../../../logger.js"
import { readMountPoints } from "../../../utils/read-mount-points.js"
import { runsAsRoot } from "../../../__tests__/runs-as-root.js"
import { guardImageVaultFolder } from "../image-vault-folder.js"

vi.mock("node:fs/promises", { spy: true })
vi.mock("../../../utils/read-mount-points.js", { spy: true })

/** Records the warnings and keeps them out of the test output. */
const spyOnWarnings = () => {
  const warnSpy = vi.spyOn(logger, "warn").mockImplementation(() => {})
  onTestFinished(() => {
    warnSpy.mockRestore()
  })
  return warnSpy
}

/** The mode of the folder as `chmod` takes it, without the file type bits. */
const readMode = async (path: string): Promise<number> => {
  const { mode } = await stat(path)
  return mode & 0o777
}

/** A folder standing in for the image's vault folder, and the mounts that the
 *  container sees. Its parent folder holds nothing else. */
const createImageVaultFolder = async (
  mountPointsFor: (imageVaultFolder: string) => string[],
): Promise<string> => {
  // On a Mac the temporary folder is a symlink, and the guard compares real paths.
  const parentFolder = await realpath(await mkdtemp(join(tmpdir(), "image-vault-folder-")))
  const imageVaultFolder = join(parentFolder, "vault")
  await mkdir(imageVaultFolder, { mode: 0o755 })
  vi.mocked(readMountPoints).mockResolvedValue(["/", "/proc", ...mountPointsFor(imageVaultFolder)])
  onTestFinished(async () => {
    vi.mocked(readMountPoints).mockReset()
    // A folder the guard made read-only can't be emptied until its owner may write again.
    await chmod(imageVaultFolder, 0o755)
    await rm(parentFolder, { recursive: true, force: true })
  })
  return imageVaultFolder
}

const expectedRefusal = (vaultPath: string): Error => {
  return new Error(
    `VAULT_PATH must name a mounted folder, but nothing is mounted at ${vaultPath}. In Docker, mount your vault folder or a volume at that path.`,
  )
}

const expectedEntryRefusal = (params: { vaultPath: string; entryPath: string }): Error => {
  const { vaultPath, entryPath } = params
  return new Error(
    `Only folders below ${vaultPath} are mounted, but ${entryPath} is outside them, so what the server writes there would be lost with the container. In Docker, mount your vault folder or a volume at ${vaultPath}.`,
  )
}

const ONLY_BELOW_MOUNTED =
  "only folders below the vault folder are mounted, so the server makes the rest of it read-only, because a note there would be lost with the container"

describe("guardImageVaultFolder", () => {
  it("refuses the image's empty folder with nothing mounted at it", async () => {
    const imageVaultFolder = await createImageVaultFolder(() => [])

    await expect(
      guardImageVaultFolder({ vaultPath: imageVaultFolder, imageVaultFolder }, logger),
    ).rejects.toThrow(expectedRefusal(imageVaultFolder))
    expect(await readdir(imageVaultFolder)).toEqual([])
  })

  it("refuses the image's empty folder when the only mount is at a folder whose longer name starts the same", async () => {
    const imageVaultFolder = await createImageVaultFolder((folder) => [`${folder}-backup`])

    await expect(
      guardImageVaultFolder({ vaultPath: imageVaultFolder, imageVaultFolder }, logger),
    ).rejects.toThrow(expectedRefusal(imageVaultFolder))
  })

  it("recognises the image's folder when VAULT_PATH ends in a slash", async () => {
    const imageVaultFolder = await createImageVaultFolder(() => [])
    const vaultPath = `${imageVaultFolder}/`

    await expect(guardImageVaultFolder({ vaultPath, imageVaultFolder }, logger)).rejects.toThrow(
      expectedRefusal(vaultPath),
    )
  })

  it("recognises the image's folder when VAULT_PATH is a symlink to it", async () => {
    const imageVaultFolder = await createImageVaultFolder(() => [])
    const vaultPath = join(imageVaultFolder, "..", "notes")
    await symlink(imageVaultFolder, vaultPath)

    await expect(guardImageVaultFolder({ vaultPath, imageVaultFolder }, logger)).rejects.toThrow(
      expectedRefusal(vaultPath),
    )
  })

  it.each([
    { label: "a mount at the folder", mountPointsFor: (folder: string) => [folder] },
    {
      // The folder is then the user's own, so a changed mode would lock its owner out.
      label: "a mount at the folder and another below it",
      mountPointsFor: (folder: string) => [join(folder, "Work"), folder],
    },
    // An image built from this one can keep its vault inside a larger mounted folder.
    {
      label: "a mount at the folder above it",
      mountPointsFor: (folder: string) => [dirname(folder)],
    },
  ])("accepts $label, and keeps the folder's mode", async ({ mountPointsFor }) => {
    const imageVaultFolder = await createImageVaultFolder(mountPointsFor)
    const warnSpy = spyOnWarnings()

    await guardImageVaultFolder({ vaultPath: imageVaultFolder, imageVaultFolder }, logger)

    expect(readMountPoints).toHaveBeenCalledTimes(1)
    expect(await readMode(imageVaultFolder)).toBe(0o755)
    expect(warnSpy).not.toHaveBeenCalled()
  })

  it.skipIf(runsAsRoot)(
    "takes the write permission from the folders on the way to a mount, and keeps the modes in the mount",
    async () => {
      const imageVaultFolder = await createImageVaultFolder((folder) => [
        join(folder, "Areas", "My Work"),
      ])
      const areasFolder = join(imageVaultFolder, "Areas")
      await mkdir(join(areasFolder, "My Work", "Plans"), { recursive: true, mode: 0o755 })
      onTestFinished(async () => {
        // A read-only folder can't be emptied until its owner may write again.
        await chmod(areasFolder, 0o755)
      })
      const warnSpy = spyOnWarnings()

      await guardImageVaultFolder({ vaultPath: imageVaultFolder, imageVaultFolder }, logger)

      expect({
        vault: await readMode(imageVaultFolder),
        Areas: await readMode(areasFolder),
        "Areas/My Work": await readMode(join(areasFolder, "My Work")),
        "Areas/My Work/Plans": await readMode(join(areasFolder, "My Work", "Plans")),
      }).toEqual({
        vault: 0o555,
        Areas: 0o555,
        "Areas/My Work": 0o755,
        "Areas/My Work/Plans": 0o755,
      })
      expect(warnSpy).toHaveBeenCalledExactlyOnceWith(ONLY_BELOW_MOUNTED, {
        vaultPath: imageVaultFolder,
      })
    },
  )

  // Root writes to a read-only folder, and the guard refuses such a start.
  it.skipIf(runsAsRoot)(
    "keeps a folder's sticky bit when it takes the folder's write permission",
    async () => {
      const imageVaultFolder = await createImageVaultFolder((folder) => [
        join(folder, "shared", "Work"),
      ])
      const sharedFolder = join(imageVaultFolder, "shared")
      await mkdir(join(sharedFolder, "Work"), { recursive: true })
      await chmod(sharedFolder, 0o1777)
      onTestFinished(async () => {
        await chmod(sharedFolder, 0o755)
      })
      spyOnWarnings()

      await guardImageVaultFolder({ vaultPath: imageVaultFolder, imageVaultFolder }, logger)

      const { mode } = await stat(sharedFolder)
      expect(mode & 0o7777).toBe(0o1555)
    },
  )

  it.skipIf(runsAsRoot)(
    "keeps a folder shut to other users when it takes the folder's write permission",
    async () => {
      const imageVaultFolder = await createImageVaultFolder((folder) => [
        join(folder, "private", "Work"),
      ])
      const privateFolder = join(imageVaultFolder, "private")
      await mkdir(join(privateFolder, "Work"), { recursive: true })
      await chmod(privateFolder, 0o700)
      onTestFinished(async () => {
        await chmod(privateFolder, 0o755)
      })
      spyOnWarnings()

      await guardImageVaultFolder({ vaultPath: imageVaultFolder, imageVaultFolder }, logger)

      expect(await readMode(privateFolder)).toBe(0o500)
    },
  )

  it.each([
    {
      label: "a file, such as a note",
      createEntry: (entryPath: string) => writeFile(entryPath, "Lost with the container."),
    },
    {
      // The logger creates LOG_DIR before the guard runs, and its logs would be lost too.
      label: "a folder with no mount below it, such as a LOG_DIR",
      createEntry: (entryPath: string) => mkdir(entryPath),
    },
    {
      // An image built from this one that keeps a vault folder elsewhere in its own disk.
      label: "a symlink to a folder outside every mount",
      createEntry: async (entryPath: string) => {
        const linkedFolder = join(entryPath, "..", "..", "kept-elsewhere")
        await mkdir(linkedFolder)
        await symlink(linkedFolder, entryPath)
      },
    },
    {
      label: "a symlink to the mounted folder",
      createEntry: (entryPath: string) => symlink(join(entryPath, "..", "Work"), entryPath),
    },
  ])(
    "refuses the start, leaving the modes alone, when the part outside the mounts holds $label",
    async ({ createEntry }) => {
      const imageVaultFolder = await createImageVaultFolder((folder) => [join(folder, "Work")])
      await mkdir(join(imageVaultFolder, "Work"), { mode: 0o755 })
      const entryPath = join(imageVaultFolder, "Notes")
      await createEntry(entryPath)
      spyOnWarnings()

      await expect(
        guardImageVaultFolder({ vaultPath: imageVaultFolder, imageVaultFolder }, logger),
      ).rejects.toThrow(expectedEntryRefusal({ vaultPath: imageVaultFolder, entryPath }))
      expect({
        vault: await readMode(imageVaultFolder),
        Work: await readMode(join(imageVaultFolder, "Work")),
      }).toEqual({ vault: 0o755, Work: 0o755 })
    },
  )

  it("refuses the start when a folder on the way to a mount holds another entry", async () => {
    const imageVaultFolder = await createImageVaultFolder((folder) => [
      join(folder, "Areas", "My Work"),
    ])
    const areasFolder = join(imageVaultFolder, "Areas")
    await mkdir(join(areasFolder, "My Work"), { recursive: true })
    const entryPath = join(areasFolder, "Lost.md")
    await writeFile(entryPath, "Lost with the container.")
    onTestFinished(async () => {
      // A guard that missed the entry would leave this folder read-only.
      await chmod(areasFolder, 0o755)
    })
    spyOnWarnings()

    await expect(
      guardImageVaultFolder({ vaultPath: imageVaultFolder, imageVaultFolder }, logger),
    ).rejects.toThrow(expectedEntryRefusal({ vaultPath: imageVaultFolder, entryPath }))
  })

  it("refuses the start when a folder's name only begins the name of the mounted folder beside it", async () => {
    const imageVaultFolder = await createImageVaultFolder((folder) => [join(folder, "Work 2")])
    await mkdir(join(imageVaultFolder, "Work 2"))
    const entryPath = join(imageVaultFolder, "Work")
    await mkdir(entryPath)
    spyOnWarnings()

    await expect(
      guardImageVaultFolder({ vaultPath: imageVaultFolder, imageVaultFolder }, logger),
    ).rejects.toThrow(expectedEntryRefusal({ vaultPath: imageVaultFolder, entryPath }))
  })

  it.skipIf(runsAsRoot)(
    "accepts a file mounted beside the mounted folder, and keeps the file's mode",
    async () => {
      const imageVaultFolder = await createImageVaultFolder((folder) => [
        join(folder, "Work"),
        join(folder, "Inbox.md"),
      ])
      await mkdir(join(imageVaultFolder, "Work"), { mode: 0o755 })
      const mountedFile = join(imageVaultFolder, "Inbox.md")
      await writeFile(mountedFile, "Kept in the mount.")
      await chmod(mountedFile, 0o644)
      const warnSpy = spyOnWarnings()

      await guardImageVaultFolder({ vaultPath: imageVaultFolder, imageVaultFolder }, logger)

      expect({
        vault: await readMode(imageVaultFolder),
        "Inbox.md": await readMode(mountedFile),
      }).toEqual({ vault: 0o555, "Inbox.md": 0o644 })
      expect(warnSpy).toHaveBeenCalledExactlyOnceWith(ONLY_BELOW_MOUNTED, {
        vaultPath: imageVaultFolder,
      })
    },
  )

  it("refuses the start when the server can still write to the folder after the change, as root can", async () => {
    const imageVaultFolder = await createImageVaultFolder((folder) => [join(folder, "Work")])
    await mkdir(join(imageVaultFolder, "Work"))
    // What the kernel answers root, whatever the mode says.
    vi.mocked(access).mockResolvedValue(undefined)
    onTestFinished(() => {
      vi.mocked(access).mockReset()
    })
    const warnSpy = spyOnWarnings()

    await expect(
      guardImageVaultFolder({ vaultPath: imageVaultFolder, imageVaultFolder }, logger),
    ).rejects.toThrow(
      new Error(
        `Only folders below ${imageVaultFolder} are mounted, and the server can still write outside them, as root can, so a note there would be lost with the container. Run the container as another user, or mount your vault folder or a volume at ${imageVaultFolder}.`,
      ),
    )
    expect(await readMode(imageVaultFolder)).toBe(0o555)
    expect(warnSpy).toHaveBeenCalledExactlyOnceWith(ONLY_BELOW_MOUNTED, {
      vaultPath: imageVaultFolder,
    })
  })

  it("refuses the image's folder with nothing mounted at it when the image made that folder a symlink", async () => {
    const vaultPath = await createImageVaultFolder(() => [])
    // An image built from this one that replaced its folder with a link to a vault it carries.
    const imageVaultFolder = join(vaultPath, "..", "linked-vault")
    await symlink(vaultPath, imageVaultFolder)

    await expect(guardImageVaultFolder({ vaultPath, imageVaultFolder }, logger)).rejects.toThrow(
      expectedRefusal(vaultPath),
    )
  })

  it("stops the start when the image's folder can't be resolved for a reason other than its absence", async () => {
    const imageVaultFolder = await createImageVaultFolder(() => [])
    const vaultPath = join(imageVaultFolder, "Notes")
    await mkdir(vaultPath)
    const resolveError = Object.assign(new Error("EACCES: permission denied, realpath"), {
      code: "EACCES",
    })
    vi.mocked(realpath).mockRejectedValueOnce(resolveError)

    await expect(guardImageVaultFolder({ vaultPath, imageVaultFolder }, logger)).rejects.toBe(
      resolveError,
    )
    expect(realpath).toHaveBeenLastCalledWith(imageVaultFolder)
    expect(readMountPoints).not.toHaveBeenCalled()
  })

  it("lets the start go on when an image built from this one removed its folder", async () => {
    const vaultPath = await createImageVaultFolder(() => [])
    const imageVaultFolder = join(vaultPath, "..", "removed-vault")

    await guardImageVaultFolder({ vaultPath, imageVaultFolder }, logger)

    expect(readMountPoints).not.toHaveBeenCalled()
  })

  it("refuses a vault with nothing mounted when IMAGE_VAULT_FOLDER is the container's root", async () => {
    const vaultPath = await createImageVaultFolder(() => [])

    await expect(
      guardImageVaultFolder({ vaultPath, imageVaultFolder: "/" }, logger),
    ).rejects.toThrow(expectedRefusal(vaultPath))
  })

  it("refuses the image's folder with nothing mounted at it when IMAGE_VAULT_FOLDER ends in a slash", async () => {
    const imageVaultFolder = await createImageVaultFolder(() => [])

    await expect(
      guardImageVaultFolder(
        { vaultPath: imageVaultFolder, imageVaultFolder: `${imageVaultFolder}/` },
        logger,
      ),
    ).rejects.toThrow(expectedRefusal(imageVaultFolder))
  })

  it.each([
    { label: "belongs to another user", code: "EACCES" },
    { label: "is on a read-only disk", code: "EROFS" },
  ])("starts without a change of mode when the folder $label", async ({ code }) => {
    const imageVaultFolder = await createImageVaultFolder((folder) => [join(folder, "Work")])
    await mkdir(join(imageVaultFolder, "Work"))
    vi.mocked(access).mockRejectedValue(Object.assign(new Error(code), { code }))
    onTestFinished(() => {
      vi.mocked(access).mockReset()
    })
    const warnSpy = spyOnWarnings()

    await guardImageVaultFolder({ vaultPath: imageVaultFolder, imageVaultFolder }, logger)

    expect(access).toHaveBeenCalledWith(imageVaultFolder, constants.W_OK)
    expect(readdir).toHaveBeenCalledWith(imageVaultFolder, { withFileTypes: true })
    expect(await readMode(imageVaultFolder)).toBe(0o755)
    expect(warnSpy).toHaveBeenCalledExactlyOnceWith(ONLY_BELOW_MOUNTED, {
      vaultPath: imageVaultFolder,
    })
  })

  it("refuses the start when a writable folder that isn't mounted can't be made read-only", async () => {
    const imageVaultFolder = await createImageVaultFolder((folder) => [join(folder, "Work")])
    await mkdir(join(imageVaultFolder, "Work"))
    // What the kernel answers a server that runs as another user than the owner
    // of a folder that everyone may write to.
    vi.mocked(chmod).mockRejectedValueOnce(new Error("EPERM: operation not permitted, chmod"))
    spyOnWarnings()

    await expect(
      guardImageVaultFolder({ vaultPath: imageVaultFolder, imageVaultFolder }, logger),
    ).rejects.toThrow(
      new Error(
        `${imageVaultFolder} is not mounted, so a note in it would be lost with the container, and the server can't make it read-only. In Docker, mount a folder or a volume at that path.`,
        { cause: new Error("EPERM: operation not permitted, chmod") },
      ),
    )
  })

  it("stops the start when the server can't tell whether it may write to a folder", async () => {
    const imageVaultFolder = await createImageVaultFolder((folder) => [join(folder, "Work")])
    await mkdir(join(imageVaultFolder, "Work"))
    const accessError = Object.assign(new Error("EIO: i/o error, access"), { code: "EIO" })
    vi.mocked(access).mockRejectedValueOnce(accessError)
    spyOnWarnings()

    await expect(
      guardImageVaultFolder({ vaultPath: imageVaultFolder, imageVaultFolder }, logger),
    ).rejects.toBe(accessError)
  })

  it("stops the start when the server can't list a folder that isn't mounted", async () => {
    const imageVaultFolder = await createImageVaultFolder((folder) => [join(folder, "Work")])
    await mkdir(join(imageVaultFolder, "Work"))
    const listError = Object.assign(new Error("EACCES: permission denied, scandir"), {
      code: "EACCES",
    })
    vi.mocked(readdir).mockRejectedValueOnce(listError)
    spyOnWarnings()

    await expect(
      guardImageVaultFolder({ vaultPath: imageVaultFolder, imageVaultFolder }, logger),
    ).rejects.toBe(listError)
  })

  it("refuses a vault in a folder of the image's folder with nothing mounted there", async () => {
    const imageVaultFolder = await createImageVaultFolder((folder) => [join(folder, "notes")])
    // The logger creates this folder when LOG_DIR lies in it, here with another
    // spelling than the mount's.
    const vaultPath = join(imageVaultFolder, "Notes")
    await mkdir(join(vaultPath, "logs"), { recursive: true })

    await expect(guardImageVaultFolder({ vaultPath, imageVaultFolder }, logger)).rejects.toThrow(
      expectedRefusal(vaultPath),
    )
  })

  it.each([
    { label: "is mounted itself", mountPointsFor: (folder: string) => [join(folder, "Notes")] },
    { label: "is part of the mounted folder", mountPointsFor: (folder: string) => [folder] },
  ])(
    "accepts a vault in a folder of the image's folder that $label, and keeps its mode",
    async ({ mountPointsFor }) => {
      const imageVaultFolder = await createImageVaultFolder(mountPointsFor)
      const vaultPath = join(imageVaultFolder, "Notes")
      await mkdir(vaultPath, { mode: 0o755 })
      const warnSpy = spyOnWarnings()

      await guardImageVaultFolder({ vaultPath, imageVaultFolder }, logger)

      expect(readMountPoints).toHaveBeenCalledTimes(1)
      expect(await readMode(vaultPath)).toBe(0o755)
      expect(warnSpy).not.toHaveBeenCalled()
    },
  )

  it.skipIf(runsAsRoot)(
    "makes a vault in a folder of the image's folder read-only when only a folder below the vault is mounted",
    async () => {
      const imageVaultFolder = await createImageVaultFolder((folder) => [
        join(folder, "Notes", "Work"),
      ])
      const vaultPath = join(imageVaultFolder, "Notes")
      await mkdir(join(vaultPath, "Work"), { recursive: true, mode: 0o755 })
      onTestFinished(async () => {
        await chmod(vaultPath, 0o755)
      })
      spyOnWarnings()

      await guardImageVaultFolder({ vaultPath, imageVaultFolder }, logger)

      expect({
        Notes: await readMode(vaultPath),
        "Notes/Work": await readMode(join(vaultPath, "Work")),
      }).toEqual({ Notes: 0o555, "Notes/Work": 0o755 })
    },
  )

  it("refuses the image's folder with nothing mounted at it when it already holds a log folder", async () => {
    const imageVaultFolder = await createImageVaultFolder(() => [])
    await mkdir(join(imageVaultFolder, "logs"))

    await expect(
      guardImageVaultFolder({ vaultPath: imageVaultFolder, imageVaultFolder }, logger),
    ).rejects.toThrow(expectedRefusal(imageVaultFolder))
  })

  it.each([
    { label: "outside the image, where no folder is named", imageVaultFolder: undefined },
    {
      label: "in an image built from this one that empties IMAGE_VAULT_FOLDER",
      imageVaultFolder: "",
    },
  ])("accepts an empty, unmounted folder $label", async ({ imageVaultFolder }) => {
    const vaultPath = await createImageVaultFolder(() => [])

    await guardImageVaultFolder({ vaultPath, imageVaultFolder }, logger)

    expect(readMountPoints).not.toHaveBeenCalled()
  })

  it("accepts an empty, unmounted folder when VAULT_PATH names another folder than the image's", async () => {
    const vaultPath = await createImageVaultFolder(() => [])
    // The image's folder exists, so the guard compares the two paths instead of
    // skipping the check for a removed folder.
    const imageVaultFolder = join(vaultPath, "..", "other")
    await mkdir(imageVaultFolder)

    await guardImageVaultFolder({ vaultPath, imageVaultFolder }, logger)

    expect(readMountPoints).not.toHaveBeenCalled()
  })

  it("stops the start when the mounts can't be read", async () => {
    const imageVaultFolder = await createImageVaultFolder(() => [])
    const readError = new Error("EACCES: permission denied, open '/proc/self/mountinfo'")
    vi.mocked(readMountPoints).mockRejectedValue(readError)

    await expect(
      guardImageVaultFolder({ vaultPath: imageVaultFolder, imageVaultFolder }, logger),
    ).rejects.toBe(readError)
  })
})
