/** Moves a note or another file with what the mover needs from the search index,
 *  the vault's file list and the settings. Both move tools and the undo of a move
 *  run a move through here. */

import type { Logger } from "../../logger.js"
import type { VaultConfig } from "../config.js"
import type { SearchIndex } from "../search/search-index.js"
import { mover } from "./mover.js"
import type { MoveParams } from "./mover.js"
import { resolveVaultRelativePath, vaultFs } from "./vault-filesystem.js"
import { resolveEffectiveProtectedPaths } from "./vault-folder-config.js"
import type { ChangeRecording } from "./version-history/change-recorder.js"

type IndexedMoveParams = ChangeRecording &
  Readonly<{
    vaultPath: string
    config: VaultConfig
    search: Pick<SearchIndex, "getBacklinks" | "getLinksNaming">
    oldPath: string
    newPath: string
    formerPath?: MoveParams["formerPath"]
    pruneEmptyFolders: boolean
  }>

type MoveResult = Awaited<ReturnType<typeof mover.moveNote>>

/** Reads the vault-wide inputs of one move. Both paths are canonical. */
const readMoveInputs = async (
  params: IndexedMoveParams,
  logger: Logger,
): Promise<Omit<MoveParams, "oldPath" | "newPath">> => {
  const { vaultPath, config, search, oldPath, newPath, pruneEmptyFolders } = params

  // The index stores links under the listed spelling, so a path in another
  // letter case finds no backlinks here; the mover's filesystem scan finds
  // them after it switches to that spelling.
  const backlinks = search.getBacklinks({ path: oldPath }, logger)
  const [allNotePaths, allAssetPaths, protectedPaths] = await Promise.all([
    vaultFs.listNotes({ vaultPath }, logger),
    vaultFs.listAssets({ vaultPath }, logger),
    resolveEffectiveProtectedPaths({ config, vaultPath }, logger),
  ])
  return {
    vaultPath,
    protectedPaths,
    backlinkSources: backlinks.map((backlink) => backlink.path),
    linksNamingDestination: search.getLinksNaming({ path: newPath }, logger),
    allNotePaths,
    allAssetPaths,
    pruneEmptyFolders,
    formerPath: params.formerPath,
    windowsBindMount: config.windowsBindMount,
    syncClient: config.obsidianSyncEnabled
      ? { kind: "in-container", stateDbPath: config.syncStateDbPath }
      : { kind: "unknown" },
    changeRecorder: params.changeRecorder,
  }
}

/** The paths as the index and the mover's overlap check need them, so an aliased
 *  one (e.g. "A/../Note.md") still finds its backlinks. Throws for an absolute or
 *  escaping path, before the vault is listed. */
const toCanonicalParams = (params: IndexedMoveParams): IndexedMoveParams => {
  const { vaultPath } = params
  return {
    ...params,
    oldPath: resolveVaultRelativePath({ vaultPath, notePath: params.oldPath }),
    newPath: resolveVaultRelativePath({ vaultPath, notePath: params.newPath }),
  }
}

const moveNote = async (params: IndexedMoveParams, logger: Logger): Promise<MoveResult> => {
  const canonicalParams = toCanonicalParams(params)
  const { oldPath, newPath } = canonicalParams

  return mover.runUnlessLetterCaseRenameOverlaps(canonicalParams, async () => {
    const moveInputs = await readMoveInputs(canonicalParams, logger)
    return mover.moveNote({ ...moveInputs, oldPath, newPath }, logger)
  })
}

/** `maxTextBytes` is the limit that `mover.moveFile` checks. Set it while a client
 *  can write a larger image or PDF than it can write text. */
const moveFile = async (
  params: IndexedMoveParams & { maxTextBytes: number | undefined },
  logger: Logger,
): Promise<MoveResult> => {
  // The mover canonicalizes the paths as sent itself, so its refusals quote them
  // as the caller wrote them
  const { oldPath, newPath, maxTextBytes } = params
  const canonicalParams = toCanonicalParams(params)

  return mover.runUnlessLetterCaseRenameOverlaps(canonicalParams, async () => {
    const moveInputs = await readMoveInputs(canonicalParams, logger)
    return mover.moveFile(
      { ...moveInputs, oldPath, newPath, ...(maxTextBytes && { maxTextBytes }) },
      logger,
    )
  })
}

export const indexedMover = { moveNote, moveFile }
