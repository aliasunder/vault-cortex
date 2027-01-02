/** Puts an earlier text of a file back in the vault, as a recorded change that can
 *  itself be taken back. */

import { lstatOrNull } from "../../../utils/fs.js"
import { isErrnoException } from "../../../utils/is-errno-exception.js"
import { withExclusiveFileLock } from "../../../utils/file-write-lock.js"
import type { Logger } from "../../../logger.js"
import {
  atomicWriteFile,
  atomicCreateFile,
  carriedMode,
  checkNewNamesAndCreateParents,
  resolveSafePath,
} from "../vault-filesystem.js"
import type { ChangeRecording } from "./contract/change-recorder-contract.js"
import { MAX_VERSIONED_FILE_MIB } from "./contract/version-history-contract.js"
import type { FileVersion, VersionHistory } from "./contract/version-history-contract.js"
import { versionLookup } from "./requested-version/version-lookup.js"
import type { VersionLookupScope } from "./requested-version/version-lookup.js"
import { isNotePath, readFileState } from "./versioned-files/file-state.js"

export type RestoreResult = Readonly<{
  /** The path as the vault stores it. */
  path: string
  /** "unchanged" when the file has the text already. */
  outcome: "restored" | "unchanged"
  byteLength: number
  advisories: string[]
}>

const changedSinceMessage = (path: string): string => {
  return `changed since the last recorded change: "${path}" is not as this server left it, so somebody changed it in Obsidian or another program`
}

/** Whether the history shows that the vault had a file at this path. */
const didVaultHavePath = (
  params: { versionHistory: VersionHistory; path: string },
  logger: Logger,
): boolean => {
  const { versionHistory, path } = params
  // The path's newest entry, not the one to restore, says why no file is there.
  // Only a change other than a move shows that the vault had the name:
  // - a file moved away keeps its new name, so a copy here is a second file;
  // - a move to this path may have failed, so the name may never have existed.
  const newestVersion = versionHistory.listFileVersions(path, logger).at(0)

  if (!newestVersion) return false
  return newestVersion.changeKind !== "moved"
}

/** Creates the file with the earlier text. It gets the permission bits it had,
 *  except write access for the group and others (carriedMode). */
const createRestoredFile = async (
  params: {
    versionHistory: VersionHistory
    vaultPath: string
    fullPath: string
    path: string
    text: Buffer
    modeBefore: number | null
    windowsBindMount: boolean
  } & ChangeRecording,
  logger: Logger,
): Promise<{ nameAdvisories: string[] }> => {
  const { versionHistory, vaultPath, fullPath, path, text, modeBefore } = params
  const { windowsBindMount, changeRecorder } = params
  const hadThisName = didVaultHavePath({ versionHistory, path }, logger)

  // A name the vault had may keep characters that a new name may not hold
  const { nameAdvisories } = await checkNewNamesAndCreateParents({
    vaultPath,
    fullPath,
    sourcePath: hadThisName ? path : undefined,
  })

  // A Windows-drive bind mount ignores Unix modes
  const restoresMode = modeBefore !== null && !windowsBindMount

  try {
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
  } catch (error) {
    // Obsidian Sync or another program put a file there since the check
    if (isErrnoException(error, "EEXIST")) {
      throw new Error(changedSinceMessage(path), { cause: error })
    }
    throw error
  }

  // A name the vault had gets no advice, not even on a folder it creates again
  return { nameAdvisories: hadThisName ? [] : nameAdvisories }
}

/** What the caller should know about a text that comes from another path. */
const buildOriginAdvisories = (path: string, version: FileVersion): string[] => {
  if (version.path === path) return []
  return [
    `The text is from when the file was at "${version.path}", so a relative link in it can lead elsewhere now.`,
  ]
}

/** Puts back the text a file had before an operation, at the path the caller
 *  names. It first refuses a version that does not exist or has no text. Then it
 *  checks what is at the path, in this order:
 *  1. A missing file is created again, unless a broken link has its name.
 *  2. A folder, or a file whose current text could not be stored, is never
 *     replaced.
 *  3. A file that has the text already is left as it is.
 *  4. A file that somebody changed outside the server is replaced only with
 *     `overwrite`. */
export const restoreVersion = async (
  params: VersionLookupScope &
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

  return withExclusiveFileLock(resolveSafePath(vaultPath, params.path), async () => {
    const { fullPath, path } = await versionLookup.resolveVersionedPath(params)
    const version = versionLookup.getVersionOrThrow({ versionHistory, path, operationId }, logger)
    const text = versionLookup.readVersionText({ versionHistory, version }, logger)
    const currentState = await readFileState(fullPath)
    const originAdvisories = buildOriginAdvisories(path, version)
    const restoredResult = { path, outcome: "restored" as const, byteLength: text.length }

    if (currentState.kind === "absent") {
      // A link that leads nowhere reads as no file, and `overwrite` would not help
      if (await lstatOrNull(fullPath)) {
        throw new Error(`not a file: "${path}" is a link that leads nowhere`)
      }

      const { nameAdvisories } = await createRestoredFile(
        {
          versionHistory,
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
      return { ...restoredResult, advisories: [...originAdvisories, ...nameAdvisories] }
    }

    if (currentState.kind === "unversioned") {
      // The text of a note is always stored, whatever its size or encoding, so only a
      // folder can be in its way.
      const obstacle = isNotePath(fullPath)
        ? "a folder has this name now"
        : `what is there now is a folder, is not UTF-8 text or is larger than ${MAX_VERSIONED_FILE_MIB} MiB`
      throw new Error(`cannot restore "${path}": ${obstacle}, so no version of it could be kept`)
    }

    if (currentState.bytes.equals(text)) {
      return { path, outcome: "unchanged", byteLength: text.length, advisories: [] }
    }

    const isReplaceable =
      overwrite ||
      versionHistory.isUnchangedSinceLastRecord(
        { path, fingerprint: currentState.fingerprint },
        logger,
      )

    if (!isReplaceable) throw new Error(changedSinceMessage(path))

    // The file keeps the permission bits it has now. Only a file that is created
    // again gets the ones it had.
    await atomicWriteFile({ filePath: fullPath, content: text, changeRecorder }, logger)
    logger.info("restored version", { path, operationId, created: false })
    return { ...restoredResult, advisories: originAdvisories }
  })
}
