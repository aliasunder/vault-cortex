/** Guards the vault folder that the `:latest` image (the Dockerfile's `local`
 *  target) creates.
 *  - The image creates it because Docker gives a new, empty volume the owner of
 *    the image's folder. Without that folder, the volume belongs to root and the
 *    server can't write there.
 *  - What a container writes to that folder with nothing mounted at it is lost
 *    when the container is replaced, as every upgrade does. */

import { chmod, readdir, realpath } from "node:fs/promises"
import type { Logger } from "../../logger.js"
import { describeErrorForLog } from "../../utils/describe-error.js"
import { readMountPoints } from "../../utils/read-mount-points.js"

/** Lets everyone list and open the folder, and nobody but root add to it. */
const READ_ONLY_FOLDER_MODE = 0o555

/** The image's server user owns the folder, so it can change the mode. A server
 *  that can't runs as another user or on a read-only disk, and can't write to the
 *  folder either. So a failure is logged and the start goes on. */
const makeFolderReadOnly = async (folderPath: string, logger: Logger): Promise<void> => {
  try {
    await chmod(folderPath, READ_ONLY_FOLDER_MODE)
  } catch (error) {
    logger.warn("could not make the vault folder read-only", {
      folderPath,
      ...describeErrorForLog(error),
    })
  }
}

/** Refuses the start when the vault is the image's own folder, it is empty and
 *  nothing is mounted at it. Runs before anything writes to the vault. These
 *  starts go on:
 *  - The vault is another folder, or something is mounted at it.
 *  - Only folders below it are mounted. The folder becomes read-only, so that a
 *    note at its top level is refused instead of lost.
 *  - Nothing is mounted and it holds files. An image built from this one can
 *    carry its own vault. */
export const guardImageVaultFolder = async (
  params: {
    vaultPath: string
    /** The real path of the folder the image creates, without a space, which the
     *  mount list would spell `\040`. Undefined outside that image. */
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
      "only folders below the vault folder are mounted, so its top level is made read-only",
      {
        vaultPath,
      },
    )
    await makeFolderReadOnly(imageVaultFolder, logger)
    return
  }

  const folderEntries = await readdir(imageVaultFolder)

  if (folderEntries.length === 0) {
    throw new Error(
      `VAULT_PATH must name a mounted folder, but nothing is mounted at ${vaultPath}. In Docker, mount your vault folder or a volume at that path.`,
    )
  }
}
