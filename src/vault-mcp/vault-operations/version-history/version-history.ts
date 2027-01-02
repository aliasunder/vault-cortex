/** Version history: the earlier text of each note and text file the server
 *  changes, kept in history.db outside the vault.
 *  - Each tool call gets a recorder, which keeps a file's text just before the
 *    call changes it (history-recorder.ts).
 *  - A version is named by a path and an operation. It is the text the file at
 *    that path had before that operation.
 *  - version-restorer.ts puts a version back. */

import { resolve } from "node:path"
import { describeError } from "../../../utils/describe-error.js"
import type { Logger } from "../../../logger.js"
import type { ChangeRecorder } from "./change-recorder.js"
import type { Operation, RecordedChange, VersionsStore } from "./db/versions-store.js"
import { contentFingerprint } from "./file-state.js"
import { createExpiryStarter, removeExpiredOperations, startDailyExpiry } from "./history-expiry.js"
import { openHistoryFile } from "./history-file.js"
import { createHistoryRecorder } from "./history-recorder.js"
import type { OperationSource } from "./history-recorder.js"
import { keptTexts } from "./kept-texts.js"

/** What an operation did to one file. */
type FileChange =
  | Readonly<{ change: "created" | "edited" | "deleted"; path: string }>
  | Readonly<{ change: "moved"; path: string; newPath: string }>

/** One entry of a file's history: the operation, what it did to the file, and
 *  the text the file had before. `path` is the one from before the operation, or
 *  a created file's own path. */
export type FileVersion = FileChange &
  Readonly<{
    operation: Operation
    /** Null when no earlier text is kept, which has three causes.
     *  - The operation created the file.
     *  - The file is an image, a PDF, or another file that is not a note and is not
     *    UTF-8 text or is too large.
     *  - The operation moved or deleted a file that is not a note and that the server
     *    had no permission to read. A save over such a file is refused. */
    earlierText: Readonly<{ textId: number; bytes: number }> | null
    /** The file's permission bits before the operation. */
    modeBefore: number | null
  }>

/** How many of its files an operation in a list names. */
const MAX_LISTED_PATHS = 5

/** An operation in the list of the vault's newest ones. */
export type OperationSummary = Operation &
  Readonly<{
    fileCount: number
    /** The first files it changed, at most MAX_LISTED_PATHS. */
    firstPaths: readonly string[]
  }>

export type VersionHistory = {
  /** A recorder for one tool call. The changes it records form one operation,
   *  which is stored with the first of them, so a call that changes nothing
   *  leaves none. */
  startRecorder: (source: OperationSource) => ChangeRecorder
  /** The history of a vault-relative path, newest first: the changes made at the
   *  path, and for a file that was moved there, its changes from before. */
  listVersions: (path: string, logger: Logger) => FileVersion[]
  /** What one operation did to each file, in the order it was done. */
  listOperationFiles: (
    params: { operationId: string; notesOnly: boolean },
    logger: Logger,
  ) => FileVersion[]
  /** The newest operations in the vault, and how many there are in all. */
  listOperations: (
    params: { limit: number; notesOnly: boolean },
    logger: Logger,
  ) => Readonly<{ operations: OperationSummary[]; total: number }>
  readText: (textId: number, logger: Logger) => Buffer
  /** True when nobody has changed the file at a path in Obsidian or elsewhere
   *  since the server's newest recorded change. Its fingerprint is then the one
   *  that change left, or the one from before a change that was recorded and
   *  never made. */
  isAsLastRecorded: (params: { path: string; fingerprint: string }, logger: Logger) => boolean
  /** Removes expired operations now and once a day. */
  startExpirySchedule: (logger: Logger) => void
}

const describeFileChange = ({ changeId, pathBefore, pathAfter }: RecordedChange): FileChange => {
  if (pathBefore && pathAfter) {
    return pathBefore === pathAfter
      ? { change: "edited", path: pathBefore }
      : { change: "moved", path: pathBefore, newPath: pathAfter }
  }
  if (pathBefore) return { change: "deleted", path: pathBefore }
  if (pathAfter) return { change: "created", path: pathAfter }
  throw new Error(`version history: change ${changeId} names no path`)
}

const toFileVersion = (recorded: RecordedChange): FileVersion => {
  const { operationId, startedAt, tool, member, app, textId, earlierBytes, modeBefore } = recorded
  const hasEarlierText = textId !== null && earlierBytes !== null
  return {
    ...describeFileChange(recorded),
    operation: { operationId, startedAt, tool, member, app },
    earlierText: hasEarlierText ? { textId, bytes: earlierBytes } : null,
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
    const oldestFirst = changesOfOperation.toReversed()
    const pickedChange = oldestFirst.find(isAtPath) ?? oldestFirst.at(0)
    return pickedChange ? [pickedChange] : []
  })
}

/** Builds version history over the vault at `vaultPath`. createSwitchedOffHistory
 *  stands in for it while the setting is off. */
export const createVersionHistory = (
  params: { vaultPath: string; dbPath: string; retentionDays: number; maxBytes: number },
  logger: Logger,
): VersionHistory => {
  const { dbPath, retentionDays, maxBytes } = params
  const vaultRoot = resolve(params.vaultPath)
  const historyFile = openHistoryFile(dbPath, logger)
  const runExpiry = async (expiryLogger: Logger): Promise<void> => {
    await removeExpiredOperations({ historyFile, retentionDays, maxBytes }, expiryLogger)
  }

  const startExpiry = createExpiryStarter(runExpiry)

  /** Runs a read. An error of SQLite leaves as an error of the server's disk,
   *  because remedyForCodedError (mcp-core/utils/coded-error-remedy.ts) explains
   *  every SQLITE_ error as one of the search index. */
  const readHistory = <T>(work: (store: VersionsStore) => T, readLogger: Logger): T => {
    try {
      return historyFile.run(work, readLogger)
    } catch (error) {
      readLogger.error("version history could not be read", { error: describeError(error) })
      throw new Error(
        "EIO: the server could not read its version history; ask the server's operator to read the server log",
        { cause: error },
      )
    }
  }

  const readText: VersionHistory["readText"] = (textId, readLogger) => {
    return readHistory((store) => keptTexts.readText(store, textId), readLogger)
  }

  const isAsLastRecorded: VersionHistory["isAsLastRecorded"] = (
    { path, fingerprint },
    readLogger,
  ) => {
    const newestChange = readHistory((store) => store.findNewestChangeAt(path), readLogger)

    if (!newestChange) return false

    const { pathBefore, pathAfter, resultFingerprint, textId } = newestChange

    if (pathAfter === path && resultFingerprint === fingerprint) return true

    // The newest change can have a record without having been made: the server
    // stopped in between, or a move failed halfway and left the old file. The
    // file then still has the text from before that change.
    if (pathBefore !== path || textId === null) return false
    return contentFingerprint(readText(textId, readLogger)) === fingerprint
  }

  return {
    startRecorder: (source) => {
      return createHistoryRecorder({ vaultRoot, historyFile, maxBytes, startExpiry, source })
    },
    listVersions: (path, readLogger) => {
      const changes = readHistory((store) => store.listChangesOfPath(path), readLogger)
      return pickOneChangePerOperation(changes, path).map(toFileVersion)
    },
    listOperationFiles: (listParams, readLogger) => {
      const changes = readHistory((store) => store.listFirstChangePerFile(listParams), readLogger)
      return changes.map(toFileVersion)
    },
    listOperations: (listParams, readLogger) => {
      return readHistory((store) => {
        const { notesOnly } = listParams
        const operations = store.listOperations(listParams).map((operation) => {
          const { operationId } = operation
          const changes = store.listFirstChangePerFile({ operationId, notesOnly })
          const firstPaths = changes
            .slice(0, MAX_LISTED_PATHS)
            .flatMap(({ pathBefore, pathAfter }) => pathAfter ?? pathBefore ?? [])
          return { ...operation, fileCount: changes.length, firstPaths }
        })
        return { operations, total: store.countOperations(listParams) }
      }, readLogger)
    },
    readText,
    isAsLastRecorded,
    startExpirySchedule: (expiryLogger) => {
      startDailyExpiry({ startExpiry: () => startExpiry(expiryLogger), isNeededAgain: () => true })
    },
  }
}
