/** Guards the vault folder that the `:latest` image (the Dockerfile's `local`
 *  target) creates.
 *  - The image creates it because Docker gives a new, empty volume the owner of
 *    the image's folder. Without that folder, the volume belongs to root and the
 *    server can't write there.
 *  - What a container writes to that folder outside a mount is lost when the
 *    container is replaced, as every upgrade does. */

import { constants } from "node:fs"
import { access, chmod, readdir, realpath, stat } from "node:fs/promises"
import { join } from "node:path"
import type { Logger } from "../../logger.js"
import { isErrnoException } from "../../utils/is-errno-exception.js"
import { readMountPoints } from "../../utils/read-mount-points.js"

/** Every permission bit except the three that allow writing. */
const PERMISSIONS_WITHOUT_WRITE = 0o7555

const isAtOrBelow = (params: { path: string; folderPath: string }): boolean => {
  const { path, folderPath } = params
  const folderPrefix = folderPath.endsWith("/") ? folderPath : `${folderPath}/`
  return path === folderPath || path.startsWith(folderPrefix)
}

/** False when the folder's mode shuts this process out (EACCES) or its disk is
 *  read-only (EROFS). */
const isWritable = async (folderPath: string): Promise<boolean> => {
  try {
    await access(folderPath, constants.W_OK)
    return true
  } catch (error) {
    if (isErrnoException(error, "EACCES") || isErrnoException(error, "EROFS")) return false
    throw error
  }
}

/** The real path, or undefined when nothing is at the path, as when an image
 *  built from this one removed its folder. */
const findRealPath = async (path: string): Promise<string | undefined> => {
  try {
    return await realpath(path)
  } catch (error) {
    if (isErrnoException(error, "ENOENT")) return undefined
    throw error
  }
}

/** Takes the write permission away. Throws when that fails, because a note in the
 *  folder would be lost. */
const makeFolderReadOnly = async (folderPath: string): Promise<void> => {
  const { mode } = await stat(folderPath)

  try {
    await chmod(folderPath, mode & PERMISSIONS_WITHOUT_WRITE)
  } catch (error) {
    throw new Error(
      `${folderPath} is not mounted, so a note in it would be lost with the container, and the server can't make it read-only. In Docker, mount a folder or a volume at that path.`,
      { cause: error },
    )
  }
}

/** Makes the folder and the folders below it read-only, and leaves out what is
 *  mounted, because that is the user's own. With only folders below the vault
 *  mounted, the stock image holds nothing else in that part but the folders that
 *  Docker creates on the way to each mount. So any other entry refuses the start:
 *  a file, a symlink, or a folder with no mount below it, a LOG_DIR included.
 *  What the server writes in it, or through it, would be lost with the container.
 *  Throws too when a folder can't be listed, or a writable one can't be changed. */
const makeUnmountedFoldersReadOnly = async (params: {
  folderPath: string
  mountPoints: ReadonlyArray<string>
  vaultPath: string
}): Promise<void> => {
  const { folderPath, mountPoints, vaultPath } = params

  if (mountPoints.includes(folderPath)) return

  const dirents = await readdir(folderPath, { withFileTypes: true })
  const entries = dirents.map((dirent) => {
    return { entryPath: join(folderPath, dirent.name), isFolder: dirent.isDirectory() }
  })
  const unexpectedEntry = entries.find(({ entryPath, isFolder }) => {
    // A file mounted below the vault is the user's own too, so it passes like a
    // mounted folder.
    if (mountPoints.includes(entryPath)) return false

    const leadsToMount = mountPoints.some((mountPoint) => {
      return isAtOrBelow({ path: mountPoint, folderPath: entryPath })
    })
    return !isFolder || !leadsToMount
  })

  if (unexpectedEntry) {
    throw new Error(
      `Only folders below ${vaultPath} are mounted, but ${unexpectedEntry.entryPath} is outside them, so what the server writes there would be lost with the container. In Docker, mount your vault folder or a volume at ${vaultPath}.`,
    )
  }

  // A folder that the server can't write to needs no change. Changing its mode
  // would fail when another user owns it or its disk is read-only.
  if (await isWritable(folderPath)) await makeFolderReadOnly(folderPath)

  for (const { entryPath } of entries) {
    await makeUnmountedFoldersReadOnly({ folderPath: entryPath, mountPoints, vaultPath })
  }
}

/** Refuses the start when the vault is the image's own folder, or a folder in it,
 *  and no mount holds the vault or a folder below it. It refuses a folder that
 *  holds files too, because the logger creates a LOG_DIR, and with it the vault
 *  folder, before this check runs. It lets these starts go on:
 *  - The vault is outside the image's folder, or is mounted, itself or as part of
 *    a mounted folder.
 *  - Only folders below the vault are mounted, and the rest holds nothing but the
 *    folders on the way to them. That rest becomes read-only, so that a note
 *    there is refused instead of lost, and with memory on and no memory folder
 *    yet, the start stops later, when the server creates that folder. Root can
 *    write to a read-only folder, so a server that runs as root is refused in
 *    this case. */
export const guardImageVaultFolder = async (
  params: {
    vaultPath: string
    /** The folder the image creates. Undefined outside that image, and empty in
     *  an image built from it that turns this check off. */
    imageVaultFolder: string | undefined
  },
  logger: Logger,
): Promise<void> => {
  const { vaultPath, imageVaultFolder } = params

  if (!imageVaultFolder) return

  // Compared by their real paths, so that a symlink at either end can't turn the
  // check off. An image folder that is gone can hold no vault.
  const imageFolderPath = await findRealPath(imageVaultFolder)

  if (!imageFolderPath) return

  const realVaultPath = await realpath(vaultPath)

  if (!isAtOrBelow({ path: realVaultPath, folderPath: imageFolderPath })) return

  // Every mount counts, one above the image's folder included, except the
  // container's root `/`, which is the container's own disk.
  const allMountPoints = await readMountPoints()
  const mountPoints = allMountPoints.filter((mountPoint) => mountPoint !== "/")
  const isVaultMounted = mountPoints.some((mountPoint) => {
    return isAtOrBelow({ path: realVaultPath, folderPath: mountPoint })
  })

  // Checked first, because a mounted folder is the user's own and its mode must never change.
  if (isVaultMounted) return

  const hasMountBelow = mountPoints.some((mountPoint) => {
    return isAtOrBelow({ path: mountPoint, folderPath: realVaultPath })
  })

  if (!hasMountBelow) {
    throw new Error(
      `VAULT_PATH must name a mounted folder, but nothing is mounted at ${vaultPath}. In Docker, mount your vault folder or a volume at that path.`,
    )
  }

  logger.warn(
    "only folders below the vault folder are mounted, so the server makes the rest of it read-only, because a note there would be lost with the container",
    { vaultPath },
  )
  await makeUnmountedFoldersReadOnly({ folderPath: realVaultPath, mountPoints, vaultPath })

  // Root ignores the modes just set, so the guard can't keep its notes out of
  // the container's own disk.
  if (await isWritable(realVaultPath)) {
    throw new Error(
      `Only folders below ${vaultPath} are mounted, and the server can still write outside them, as root can, so a note there would be lost with the container. Run the container as another user, or mount your vault folder or a volume at ${vaultPath}.`,
    )
  }
}
