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

/** Makes the folder and every folder below it read-only, and leaves out what is
 *  mounted, because that is the user's own. Throws when a folder can't be listed,
 *  or when a writable one can't be changed. */
const makeUnmountedFoldersReadOnly = async (params: {
  folderPath: string
  mountPoints: ReadonlyArray<string>
}): Promise<void> => {
  const { folderPath, mountPoints } = params

  if (mountPoints.includes(folderPath)) return

  // A folder that the server can't write to needs no change. Changing its mode
  // would fail when another user owns it or its disk is read-only.
  if (await isWritable(folderPath)) await makeFolderReadOnly(folderPath)

  const entries = await readdir(folderPath, { withFileTypes: true })
  const subfolders = entries.filter((entry) => entry.isDirectory())

  for (const subfolder of subfolders) {
    await makeUnmountedFoldersReadOnly({
      folderPath: join(folderPath, subfolder.name),
      mountPoints,
    })
  }
}

/** The real path of the image's folder, compared with the vault's real path so
 *  that a symlink at either end can't turn the check off. Undefined when an image
 *  built from this one removed the folder, because no vault can then be in it. */
const findRealImageFolderPath = async (imageVaultFolder: string): Promise<string | undefined> => {
  try {
    return await realpath(imageVaultFolder)
  } catch (error) {
    if (isErrnoException(error, "ENOENT")) return undefined
    throw error
  }
}

/** Refuses the start when the vault is the image's own folder, or a folder in it,
 *  and no mount holds the vault or a folder below it. It refuses a folder that
 *  holds files too, because the logger creates a LOG_DIR, and with it the vault
 *  folder, before this check runs. It lets these starts go on:
 *  - The vault is outside the image's folder, or is mounted, itself or as part of
 *    a mounted folder.
 *  - Only folders below the vault are mounted. Every folder that isn't mounted
 *    becomes read-only, so that a note there is refused instead of lost. The
 *    server can't add to such a folder either:
 *    - With memory on and no memory folder yet, the start stops later, when the
 *      server creates that folder.
 *    - A LOG_DIR there gets no new log file, so file logging stops the next day.
 *    Root can write to a read-only folder, so a server that runs as root is
 *    refused in this case. */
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

  const imageFolderPath = await findRealImageFolderPath(imageVaultFolder)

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
  await makeUnmountedFoldersReadOnly({ folderPath: realVaultPath, mountPoints })

  // Root ignores the modes just set, so the guard can't keep its notes out of
  // the container's own disk.
  if (await isWritable(realVaultPath)) {
    throw new Error(
      `Only folders below ${vaultPath} are mounted, and the server can still write outside them, as root can, so a note there would be lost with the container. Run the container as another user, or mount your vault folder or a volume at ${vaultPath}.`,
    )
  }
}
