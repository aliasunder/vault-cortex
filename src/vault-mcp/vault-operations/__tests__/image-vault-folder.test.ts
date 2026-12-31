import { chmod, mkdir, mkdtemp, readdir, realpath, rm, stat, symlink } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { describe, expect, it, onTestFinished, vi } from "vitest"
import { logger } from "../../../logger.js"
import { readMountPoints } from "../../../utils/read-mount-points.js"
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

const TOP_LEVEL_READ_ONLY =
  "only folders below the vault folder are mounted, so its top level is made read-only"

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
  ])("accepts $label, and keeps the folder's mode", async ({ mountPointsFor }) => {
    const imageVaultFolder = await createImageVaultFolder(mountPointsFor)
    const warnSpy = spyOnWarnings()

    await guardImageVaultFolder({ vaultPath: imageVaultFolder, imageVaultFolder }, logger)

    expect(readMountPoints).toHaveBeenCalledTimes(1)
    expect(await readMode(imageVaultFolder)).toBe(0o755)
    expect(warnSpy).not.toHaveBeenCalled()
  })

  it("makes the folder read-only when only a folder below it is mounted", async () => {
    const imageVaultFolder = await createImageVaultFolder((folder) => [join(folder, "Work")])
    // Docker creates the folder that a mount below needs.
    await mkdir(join(imageVaultFolder, "Work"), { mode: 0o755 })
    const warnSpy = spyOnWarnings()

    await guardImageVaultFolder({ vaultPath: imageVaultFolder, imageVaultFolder }, logger)

    expect(await readMode(imageVaultFolder)).toBe(0o555)
    expect(await readMode(join(imageVaultFolder, "Work"))).toBe(0o755)
    expect(warnSpy).toHaveBeenCalledExactlyOnceWith(TOP_LEVEL_READ_ONLY, {
      vaultPath: imageVaultFolder,
    })
  })

  it("goes on when the folder's mode can't be changed, and logs why", async () => {
    const imageVaultFolder = await createImageVaultFolder((folder) => [join(folder, "Work")])
    await mkdir(join(imageVaultFolder, "Work"))
    // What the kernel answers a server that runs as another user than the folder's owner.
    vi.mocked(chmod).mockRejectedValueOnce(new Error("EPERM: operation not permitted, chmod"))
    const warnSpy = spyOnWarnings()

    await guardImageVaultFolder({ vaultPath: imageVaultFolder, imageVaultFolder }, logger)

    expect(warnSpy).toHaveBeenCalledTimes(2)
    expect(warnSpy).toHaveBeenNthCalledWith(1, TOP_LEVEL_READ_ONLY, {
      vaultPath: imageVaultFolder,
    })
    expect(warnSpy).toHaveBeenNthCalledWith(2, "could not make the vault folder read-only", {
      folderPath: imageVaultFolder,
      error: "[Error]: EPERM: operation not permitted, chmod",
    })
  })

  it("refuses the image's folder with nothing mounted at it when it already holds a log folder", async () => {
    const imageVaultFolder = await createImageVaultFolder(() => [])
    await mkdir(join(imageVaultFolder, "logs"))

    await expect(
      guardImageVaultFolder({ vaultPath: imageVaultFolder, imageVaultFolder }, logger),
    ).rejects.toThrow(expectedRefusal(imageVaultFolder))
  })

  it.each([
    {
      label: "outside the image, where no folder is named",
      imageFolderFor: () => undefined,
    },
    {
      label: "in an image built from this one that empties IMAGE_VAULT_FOLDER",
      imageFolderFor: () => "",
    },
    {
      label: "when VAULT_PATH names another folder than the image's",
      imageFolderFor: (folder: string) => join(folder, "..", "other"),
    },
  ])("accepts an empty, unmounted folder $label", async ({ imageFolderFor }) => {
    const vaultPath = await createImageVaultFolder(() => [])

    await guardImageVaultFolder({ vaultPath, imageVaultFolder: imageFolderFor(vaultPath) }, logger)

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
