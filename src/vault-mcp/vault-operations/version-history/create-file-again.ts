import type { Logger } from "../../../logger.js"
import {
  atomicCreateFile,
  carriedMode,
  checkNewNamesAndCreateParents,
} from "../vault-filesystem.js"
import type { ChangeRecording } from "./change-recorder.js"

/** Creates a deleted file again from its kept text, and returns the advisories for
 *  its names. It gets the permission bits it had, less those carriedMode never
 *  gives a new file. Fails with `EEXIST` when a file is at the path. The caller
 *  holds the path's lock. */
export const createFileAgain = async (
  params: {
    vaultPath: string
    fullPath: string
    text: Buffer
    modeBefore: number | null
    windowsBindMount: boolean
  } & ChangeRecording,
  logger: Logger,
): Promise<string[]> => {
  const { vaultPath, fullPath, text, modeBefore, windowsBindMount, changeRecorder } = params
  const advisories = await checkNewNamesAndCreateParents({ vaultPath, fullPath })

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
  return advisories
}
