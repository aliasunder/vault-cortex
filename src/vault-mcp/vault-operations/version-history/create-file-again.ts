import type { Logger } from "../../../logger.js"
import {
  atomicCreateFile,
  carriedMode,
  checkNewNamesAndCreateParents,
} from "../vault-filesystem.js"
import type { ChangeRecording } from "./change-recorder.js"

/** Creates a deleted file again from its kept text. It gets the permission bits it
 *  had, less those carriedMode never gives a new file. Fails with `EEXIST` when a
 *  file is at the path. The caller holds the path's lock. */
export const createFileAgain = async (
  params: {
    vaultPath: string
    fullPath: string
    path: string
    text: Buffer
    modeBefore: number | null
    windowsBindMount: boolean
  } & ChangeRecording,
  logger: Logger,
): Promise<void> => {
  const { vaultPath, fullPath, path, text, modeBefore, windowsBindMount, changeRecorder } = params

  // The vault had this name before, so a character that no new name may hold is
  // allowed in it, and no advice on the name is due
  await checkNewNamesAndCreateParents({ vaultPath, fullPath, sourcePath: path })

  // A Windows-drive bind mount ignores Unix modes
  const restoresMode = modeBefore !== null && !windowsBindMount

  await atomicCreateFile(
    {
      filePath: fullPath,
      content: text,
      hardLinksSupported: !windowsBindMount,
      ...(restoresMode && { mode: carriedMode(modeBefore) }),
      changeRecorder,
    },
    logger,
  )
}
