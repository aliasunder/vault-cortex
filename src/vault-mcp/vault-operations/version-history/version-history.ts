/** Builds version history: the earlier text of each note and text file the server
 *  changes, stored in history.db outside the vault.
 *  - Each tool call gets a recorder, which stores a file's text just before the
 *    call changes it (history-change-recorder.ts).
 *  - A version is named by a path and an operation. It is the text the file at
 *    that path had before that operation.
 *  - restore-version.ts puts a version back. */

import { resolve } from "node:path"
import { describeError } from "../../../utils/describe-error.js"
import type { Logger } from "../../../logger.js"
import type { ChangeRecorder } from "./change-recorder.js"
import type { Operation, RecordedChange, VersionsStore } from "./db/versions-store.js"
import { earlierTextStorage } from "./db/earlier-text-storage.js"
import { openHistoryDatabase } from "./db/history-database.js"
import { contentFingerprint } from "./file-state.js"
import { createHistoryChangeRecorder } from "./recording/history-change-recorder.js"
import type { OperationSource } from "./recording/history-change-recorder.js"
import { historyRetention } from "./retention/history-retention.js"

/** What an operation did to one file. */
type FileChange =
  | Readonly<{ changeKind: "created" | "edited" | "deleted"; path: string }>
  | Readonly<{ changeKind: "moved"; path: string; newPath: string }>

/** One entry of a file's history: the operation, what it did to the file, and
 *  the text the file had before.
 *  - `path` is the one from before the operation, or a created file's own path. */
export type FileVersion = FileChange &
  Readonly<{
    operation: Operation
    /** Null when no earlier text is stored: the operation created the file, or the
     *  file is an image, a PDF, another file that is no text, too large, or one the
     *  server may not read. */
    earlierText: Readonly<{ textId: number; byteLength: number }> | null
    /** The file's permission bits before the operation. */
    modeBefore: number | null
  }>

/** An operation in the list of the vault's newest ones. */
export type OperationSummary = Operation &
  Readonly<{
    fileCount: number
    /** The first files it changed, up to the number the caller asked for. */
    firstPaths: readonly string[]
  }>

export type VersionHistory = {
  /** A recorder for one tool call.
   *  - The changes it records form one operation. A text that somebody saves at a
   *    file's old path while a move runs gets an operation of its own.
   *  - The operation is stored with the first of them, so a call that changes
   *    nothing leaves none. */
  startRecorder: (source: OperationSource) => ChangeRecorder
  /** The history of a vault-relative path, newest first: the changes made at the
   *  path, and for a file that was moved there, its changes from before. */
  listFileVersions: (path: string, logger: Logger) => FileVersion[]
  /** What one operation did to each file, in the order it was done. */
  listOperationFiles: (
    params: { operationId: string; notesOnly: boolean },
    logger: Logger,
  ) => FileVersion[]
  /** The newest operations in the vault, and how many there are in all. */
  listRecentOperations: (
    params: { limit: number; maxPathsPerOperation: number; notesOnly: boolean },
    logger: Logger,
  ) => Readonly<{ operations: OperationSummary[]; total: number }>
  readEarlierText: (textId: number, logger: Logger) => Buffer
  /** True when nobody has changed the file at a path in Obsidian or elsewhere
   *  since the server's newest recorded change. Its fingerprint is then one of:
   *  - the one that change left;
   *  - the one from before a change that was recorded and never applied. */
  isUnchangedSinceLastRecord: (
    params: { path: string; fingerprint: string },
    logger: Logger,
  ) => boolean
  /** Removes expired operations now and once a day. */
  startRetentionSchedule: (logger: Logger) => void
}

const toFileChange = ({ changeId, pathBefore, pathAfter }: RecordedChange): FileChange => {
  if (pathBefore && pathAfter) {
    return pathBefore === pathAfter
      ? { changeKind: "edited", path: pathBefore }
      : { changeKind: "moved", path: pathBefore, newPath: pathAfter }
  }
  if (pathBefore) return { changeKind: "deleted", path: pathBefore }
  if (pathAfter) return { changeKind: "created", path: pathAfter }
  throw new Error(`version history: change ${changeId} names no path`)
}

/** A moved file is named by its new path, because its whole history is found
 *  there. */
const getLatestPath = (recordedChange: RecordedChange): string => {
  const fileChange = toFileChange(recordedChange)
  return fileChange.changeKind === "moved" ? fileChange.newPath : fileChange.path
}

const toFileVersion = (recordedChange: RecordedChange): FileVersion => {
  const { operationId, startedAt, tool, member, app, textId, earlierByteLength, modeBefore } =
    recordedChange
  const hasEarlierText = textId !== null && earlierByteLength !== null
  return {
    ...toFileChange(recordedChange),
    operation: { operationId, startedAt, tool, member, app },
    earlierText: hasEarlierText ? { textId, byteLength: earlierByteLength } : null,
    modeBefore,
  }
}

/** Leaves one change of each operation, in the order given, which is newest
 *  first.
 *  - An operation can change one file twice: a letter-case rename changes the
 *    note's name and then its links. The earlier change holds the text from
 *    before the operation, so that one stays.
 *  - A change made at the path itself wins over one made to a file that was
 *    moved there later. One operation holds both when a tag rename edits `A.md`
 *    and `B.md`, and `B.md` later takes the place of a deleted `A.md`. */
const pickOneChangePerOperation = (
  changes: readonly RecordedChange[],
  path: string,
): RecordedChange[] => {
  const isAtPath = ({ pathBefore, pathAfter }: RecordedChange): boolean => {
    return pathBefore === path || pathAfter === path
  }
  const changesByOperation = Map.groupBy(changes, ({ operationId }) => operationId)
  return [...changesByOperation.values()].flatMap((changesOfOperation) => {
    const pickedChange = changesOfOperation.findLast(isAtPath) ?? changesOfOperation.at(-1)
    return pickedChange ? [pickedChange] : []
  })
}

/** Builds version history over the vault at `vaultPath`.
 *  createDisabledVersionHistory stands in for it while the setting is off. */
export const createVersionHistory = (
  params: { vaultPath: string; dbPath: string; retentionDays: number; maxBytes: number },
  logger: Logger,
): VersionHistory => {
  const { dbPath, retentionDays, maxBytes } = params
  const vaultRoot = resolve(params.vaultPath)
  const historyDatabase = openHistoryDatabase(dbPath, logger)
  const runRetention = historyRetention.createRetentionRunner(async (retentionLogger) => {
    await historyRetention.runRetentionPass(
      { historyDatabase, retentionDays, maxBytes },
      retentionLogger,
    )
    return { needsNextRun: true }
  })

  /** Runs a read, and throws its error again as an EIO error. remedyForCodedError
   *  (mcp-core/utils/coded-error-remedy.ts) would give a SQLITE_ error the search
   *  index's remedy. */
  const readHistory = <T>(work: (store: VersionsStore) => T, readLogger: Logger): T => {
    try {
      return historyDatabase.runOnStore(work, readLogger)
    } catch (error) {
      readLogger.error("version history could not be read", { error: describeError(error) })
      throw new Error(
        "EIO: the server could not read its version history; ask the server's operator to read the server log",
        { cause: error },
      )
    }
  }

  const readEarlierText: VersionHistory["readEarlierText"] = (textId, readLogger) => {
    return readHistory((store) => earlierTextStorage.readEarlierText(store, textId), readLogger)
  }

  const isUnchangedSinceLastRecord: VersionHistory["isUnchangedSinceLastRecord"] = (
    { path, fingerprint },
    readLogger,
  ) => {
    const newestChange = readHistory((store) => store.findNewestChangeAtPath(path), readLogger)

    if (!newestChange) return false

    const { pathBefore, pathAfter, resultFingerprint, textId } = newestChange

    const isAsChangeLeftIt = pathAfter === path && resultFingerprint === fingerprint

    if (isAsChangeLeftIt) return true

    // The newest change can have a record without having been applied: the server
    // stopped in between, or a move failed halfway and left the old file. The
    // file then still has the text from before that change.
    const hasEarlierTextAtPath = pathBefore === path && textId !== null

    if (!hasEarlierTextAtPath) return false
    return contentFingerprint(readEarlierText(textId, readLogger)) === fingerprint
  }

  return {
    startRecorder: (source) => {
      return createHistoryChangeRecorder({
        vaultRoot,
        historyDatabase,
        maxBytes,
        runRetention,
        source,
      })
    },
    listFileVersions: (path, readLogger) => {
      const changes = readHistory((store) => store.listChangesOfPath(path), readLogger)
      return pickOneChangePerOperation(changes, path).map(toFileVersion)
    },
    listOperationFiles: (listParams, readLogger) => {
      const changes = readHistory((store) => store.listFirstChangePerFile(listParams), readLogger)
      return changes.map(toFileVersion)
    },
    listRecentOperations: (listParams, readLogger) => {
      return readHistory((store) => {
        const { maxPathsPerOperation, notesOnly } = listParams
        const operations = store.listOperations(listParams).map((operation) => {
          const { operationId } = operation
          const changes = store.listFirstChangePerFile({ operationId, notesOnly })
          const firstPaths = changes.slice(0, maxPathsPerOperation).map(getLatestPath)
          return { ...operation, fileCount: changes.length, firstPaths }
        })
        return { operations, total: store.countOperations(listParams) }
      }, readLogger)
    },
    readEarlierText,
    isUnchangedSinceLastRecord,
    startRetentionSchedule: (retentionLogger) => {
      historyRetention.scheduleDailyRetention(runRetention, retentionLogger)
    },
  }
}
