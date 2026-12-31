/** The steps of an undo that move and delete files, made as the move and the delete
 *  tools make them: with the same link updates, protected folders and trash setting. */

import type { VaultConfig } from "../../config.js"
import { isNotePath } from "../../obsidian-markdown/file-kinds.js"
import type { SearchIndex } from "../../search/search-index.js"
import { resolveDeleteOptions } from "../delete-options.js"
import { indexedMover } from "../indexed-mover.js"
import { vaultFs } from "../vault-filesystem.js"
import type { ChangeRecording } from "./change-recorder.js"
import type { UndoContext } from "./operation-undoer.js"

export const createUndoSteps = (
  params: ChangeRecording &
    Readonly<{
      vaultPath: string
      config: VaultConfig
      search: Pick<
        SearchIndex,
        "getBacklinks" | "getLinksNaming" | "recordTrashEntry" | "deleteTrashEntry"
      >
      pruneEmptyFolders: boolean
      /** The limit that indexedMover.moveFile takes. */
      maxTextBytes: number | undefined
    }>,
): Pick<UndoContext, "moveFile" | "deleteFile"> => {
  const { maxTextBytes, ...vaultParams } = params
  return {
    moveFile: ({ fromPath, toPath }, logger) => {
      const moveParams = {
        ...vaultParams,
        oldPath: fromPath,
        newPath: toPath,
        formerPath: toPath,
      }

      if (isNotePath(fromPath)) return indexedMover.moveNote(moveParams, logger)
      return indexedMover.moveFile({ ...moveParams, maxTextBytes }, logger)
    },
    deleteFile: async ({ path, checkBeforeDelete }, logger) => {
      const { vaultPath, pruneEmptyFolders, changeRecorder } = vaultParams
      const deleteOptions = await resolveDeleteOptions(vaultParams, logger)
      const deleteParams = {
        vaultPath,
        path,
        pruneEmptyFolders,
        ...deleteOptions,
        checkBeforeDelete,
        changeRecorder,
      }

      if (isNotePath(path)) return vaultFs.deleteNote(deleteParams, logger)
      return vaultFs.deleteAsset(deleteParams, logger)
    },
  }
}
