/** Puts an earlier text of a file back in the vault. The text it replaces is
 *  recorded like that of any other change, so a restore can be taken back. */

import { lstatOrNull } from "../../../utils/fs.js"
import { isErrnoException } from "../../../utils/is-errno-exception.js"
import { withExclusiveFileLock } from "../../../utils/file-write-lock.js"
import type { Logger } from "../../../logger.js"
import { atomicWriteFile, resolveSafePath } from "../vault-filesystem.js"
import type { ChangeRecording } from "./change-recorder.js"
import { createFileAgain } from "./create-file-again.js"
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

/** Creates the file, or refuses when Obsidian Sync or another program put one there
 *  since the check. */
const createMissingFile = async (
  params: Parameters<typeof createFileAgain>[0] & { path: string },
  logger: Logger,
): Promise<string[]> => {
  try {
    return await createFileAgain(params, logger)
  } catch (error) {
    if (isErrnoException(error, "EEXIST")) {
      throw new Error(changedSinceMessage(params.path), { cause: error })
    }
    throw error
  }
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
  const fullPath = resolveSafePath(vaultPath, params.path)

  return withExclusiveFileLock(fullPath, async () => {
    const path = await resolveVersionedPath(params)
    const version = findVersion({ versionHistory, path, operationId }, logger)
    const text = readEarlierText({ versionHistory, version }, logger)
    const currentState = await readFileState(fullPath)
    const originAdvisories = describeOriginAdvisories(path, version)
    const restored = { path, outcome: "restored" as const, bytes: text.length }

    if (currentState.kind === "absent") {
      // A link that leads nowhere reads as no file, and `overwrite` would not help
      if (await lstatOrNull(fullPath)) {
        throw new Error(`not a file: "${path}" is a link that leads nowhere`)
      }

      const { modeBefore } = version
      const nameAdvisories = await createMissingFile(
        { vaultPath, fullPath, path, text, modeBefore, windowsBindMount, changeRecorder },
        logger,
      )
      logger.info("restored version", { path, operationId, created: true })
      return { ...restored, advisories: [...originAdvisories, ...nameAdvisories] }
    }

    if (currentState.kind === "other") {
      throw new Error(
        `cannot restore "${path}": what is there now is a folder, is not UTF-8 text or is larger than ${MAX_KEPT_FILE_MIB} MiB, so no version of it could be kept`,
      )
    }
    if (currentState.bytes.equals(text)) {
      return { path, outcome: "unchanged", bytes: text.length, advisories: [] }
    }

    const isReplaceable =
      overwrite ||
      versionHistory.isAsLastRecorded({ path, fingerprint: currentState.fingerprint }, logger)

    if (!isReplaceable) throw new Error(changedSinceMessage(path))
    await atomicWriteFile({ filePath: fullPath, content: text, changeRecorder }, logger)
    logger.info("restored version", { path, operationId, created: false })
    return { ...restored, advisories: originAdvisories }
  })
}

export const versionRestorer = { restoreVersion }
