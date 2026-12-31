/** Puts an earlier text of a file back in the vault. The text it replaces is
 *  recorded like that of any other change, so a restore can be taken back. */

import { lstatOrNull, statOrNull } from "../../../utils/fs.js"
import { isErrnoException } from "../../../utils/is-errno-exception.js"
import { withExclusiveFileLock } from "../../../utils/file-write-lock.js"
import type { Logger } from "../../../logger.js"
import {
  atomicWriteFile,
  atomicWriteFileExclusive,
  carriedMode,
  checkNewNamesAndCreateParents,
} from "../vault-filesystem.js"
import type { ChangeRecording } from "./change-recorder.js"
import { MAX_KEPT_FILE_MIB, readFileState } from "./file-state.js"
import type { FileVersion } from "./version-history.js"
import { findVersion, readEarlierText, resolveVersionedPath } from "./version-reader.js"
import type { HistoryScope } from "./version-reader.js"

export type RestoreResult = Readonly<{
  /** The path as the vault stores it. */
  path: string
  /** "unchanged" when the file has the text already. */
  outcome: "restored" | "unchanged"
  bytes: number
  advisories: string[]
}>

const changedSinceMessage = (path: string): string => {
  return `changed since the last recorded change: "${path}" is not as this server left it, so somebody changed it in Obsidian or another program`
}

const assertPathHoldsFileOrNothing = async (params: {
  fullPath: string
  path: string
}): Promise<void> => {
  const { fullPath, path } = params
  const stats = await statOrNull(fullPath)

  // stat follows a symlink, so one that leads nowhere reads as no file
  const unfollowedStats = stats ? null : await lstatOrNull(fullPath)

  if (stats && !stats.isFile()) throw new Error(`not a file: "${path}" is a folder`)
  if (unfollowedStats) throw new Error(`not a file: "${path}" is a link that leads nowhere`)
}

/** Creates the file of a deleted path again. It gets the permission bits it had,
 *  less those carriedMode never gives a new file. */
const createRestoredFile = async (
  params: {
    vaultPath: string
    fullPath: string
    path: string
    text: Buffer
    modeBefore: number | null
    windowsBindMount: boolean
  } & ChangeRecording,
  logger: Logger,
): Promise<string[]> => {
  const { vaultPath, fullPath, path, text, modeBefore, windowsBindMount, changeRecorder } = params
  const advisories = await checkNewNamesAndCreateParents({ vaultPath, fullPath })

  // A Windows-drive bind mount ignores Unix modes
  const restoresMode = modeBefore !== null && !windowsBindMount

  const createFile = (): Promise<void> => {
    return atomicWriteFileExclusive(
      {
        filePath: fullPath,
        content: text,
        hardLinksSupported: !windowsBindMount,
        ...(restoresMode && { mode: carriedMode(modeBefore) }),
      },
      logger,
    )
  }

  try {
    await changeRecorder.recordChange(
      { change: { kind: "saved", fullPath, content: text }, applyChange: createFile },
      logger,
    )
  } catch (error) {
    // Obsidian Sync or another program put a file there since the check
    if (isErrnoException(error, "EEXIST")) {
      throw new Error(changedSinceMessage(path), { cause: error })
    }
    throw error
  }
  return advisories
}

/** What the caller should know about a text that comes from another path. */
const describeOriginAdvisories = (path: string, version: FileVersion): string[] => {
  if (version.path === path) return []
  return [
    `The text is from when the file was at "${version.path}", so a relative link in it can lead elsewhere now.`,
  ]
}

/** Puts back the text a file had before an operation, at the path the caller
 *  names. It checks in this order:
 *  1. A missing file is created again.
 *  2. A file whose current text could not be kept is never replaced.
 *  3. A file that has the text already is left as it is.
 *  4. A file that somebody changed outside the server is replaced only with
 *     `overwrite`. */
const restoreVersion = async (
  params: HistoryScope &
    ChangeRecording & {
      path: string
      operationId: string
      overwrite: boolean
      windowsBindMount: boolean
    },
  logger: Logger,
): Promise<RestoreResult> => {
  const { versionHistory, vaultPath, operationId, overwrite, windowsBindMount } = params
  const { changeRecorder } = params
  const { fullPath, path } = await resolveVersionedPath(params)

  return withExclusiveFileLock(fullPath, async () => {
    const version = findVersion({ versionHistory, path, operationId }, logger)
    const text = readEarlierText({ versionHistory, version }, logger)
    await assertPathHoldsFileOrNothing({ fullPath, path })
    const currentState = await readFileState(fullPath)
    const originAdvisories = describeOriginAdvisories(path, version)
    const restored = { path, outcome: "restored" as const, bytes: text.length }

    if (currentState.kind === "absent") {
      const nameAdvisories = await createRestoredFile(
        {
          vaultPath,
          fullPath,
          path,
          text,
          modeBefore: version.modeBefore,
          windowsBindMount,
          changeRecorder,
        },
        logger,
      )
      logger.info("restored version", { path, operationId, created: true })
      return { ...restored, advisories: [...originAdvisories, ...nameAdvisories] }
    }

    if (currentState.kind === "other") {
      throw new Error(
        `cannot restore "${path}": its current content is not UTF-8 text or is larger than ${MAX_KEPT_FILE_MIB} MiB, so no version of it could be kept`,
      )
    }
    if (currentState.bytes.equals(text)) {
      return { path, outcome: "unchanged", bytes: text.length, advisories: [] }
    }

    const isReplaceable =
      overwrite || (await versionHistory.isAsLastRecorded({ path, fullPath }, logger))

    if (!isReplaceable) throw new Error(changedSinceMessage(path))
    await atomicWriteFile({ filePath: fullPath, content: text, changeRecorder }, logger)
    logger.info("restored version", { path, operationId, created: false })
    return { ...restored, advisories: originAdvisories }
  })
}

export const versionRestorer = { restoreVersion }
