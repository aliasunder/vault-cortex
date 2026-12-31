/** Guards the vault folder that the `:latest` image (the Dockerfile's `local`
 *  target) creates.
 *  - The image creates it because Docker gives a new, empty volume the owner of
 *    the image's folder. Without that folder, the volume belongs to root and the
 *    server can't write there.
 *  - What a container writes to that folder outside a mount is lost when the
 *    container is replaced, as every upgrade does. */

import { constants } from "node:fs"
import { access, chmod, readdir, realpath } from "node:fs/promises"
import { join } from "node:path"
import type { Logger } from "../../logger.js"
import { isErrnoException } from "../../utils/is-errno-exception.js"
import { readMountPoints } from "../../utils/read-mount-points.js"

/** Lets everyone list and open the folder, and nobody but root add to it. */
const READ_ONLY_FOLDER_MODE = 0o555

/** False when the folder's mode shuts this process out (EACCES) or its disk is
 *  read-only (EROFS). */
const isWritable = async (path: string): Promise<boolean> => {
  try {
    await access(path, constants.W_OK)
    return true
  } catch (error) {
    if (isErrnoException(error, "EACCES") || isErrnoException(error, "EROFS")) return false
    throw error
  }
}

/** Takes away the write permission of the folder and of every folder below it,
 *  and leaves out what is mounted, because that is the user's own. Throws when a
 *  writable folder can't be changed, because a note there would be lost. */
const makeUnmountedFoldersReadOnly = async (params: {
  folderPath: string
  mountPoints: ReadonlyArray<string>
}): Promise<void> => {
  const { folderPath, mountPoints } = params

  if (mountPoints.includes(folderPath)) return

  const entries = await readdir(folderPath, { withFileTypes: true })
  const subfolders = entries.filter((entry) => entry.isDirectory())

  for (const subfolder of subfolders) {
    await makeUnmountedFoldersReadOnly({
      folderPath: join(folderPath, subfolder.name),
      mountPoints,
    })
  }

  // A server that runs as another user than the folder's owner, or on a
  // read-only disk, can't change the mode and doesn't need to.
  if (!(await isWritable(folderPath))) return

  try {
    await chmod(folderPath, READ_ONLY_FOLDER_MODE)
  } catch (error) {
    throw new Error(
      `${folderPath} is not mounted, so a note in it would be lost with the container, and the server can't make it read-only. In Docker, mount a folder or a volume at that path.`,
      { cause: error },
    )
  }
}

/** Refuses the start when the vault is the image's own folder and nothing is
 *  mounted at or below it. It refuses a folder that holds files too, because the
 *  logger creates a LOG_DIR inside the folder before this check runs. These
 *  starts go on:
 *  - The vault is another folder, or something is mounted at it.
 *  - Only folders below it are mounted. Every folder that isn't mounted becomes
 *    read-only, LOG_DIR included, so that a note there is refused instead of lost. */
export const guardImageVaultFolder = async (
  params: {
    vaultPath: string
    /** The real path of the folder the image creates. Undefined outside that
     *  image, and empty in an image built from it that turns this check off. */
    imageVaultFolder: string | undefined
  },
  logger: Logger,
): Promise<void> => {
  const { vaultPath, imageVaultFolder } = params

  if (!imageVaultFolder) return

  const realVaultPath = await realpath(vaultPath)

  if (realVaultPath !== imageVaultFolder) return

  const mountPoints = await readMountPoints()

  // Checked first, because a mounted folder is the user's own and its mode must never change.
  if (mountPoints.includes(imageVaultFolder)) return

  const hasMountBelow = mountPoints.some((mountPoint) => {
    return mountPoint.startsWith(`${imageVaultFolder}/`)
  })

  if (hasMountBelow) {
    logger.warn(
      "only folders below the vault folder are mounted, so a note outside them would be lost with the container",
      { vaultPath },
    )
    await makeUnmountedFoldersReadOnly({ folderPath: imageVaultFolder, mountPoints })
    return
  }

  throw new Error(
    `VAULT_PATH must name a mounted folder, but nothing is mounted at ${vaultPath}. In Docker, mount your vault folder or a volume at that path.`,
  )
}
