/** Version history: the earlier text of each note and text file the server
 *  changes, kept in history.db outside the vault.
 *  - Each tool call runs as an operation with a recorder, which keeps a file's
 *    text just before the call changes it (history-recorder.ts).
 *  - A version is named by a path and an operation. It is the text the file at
 *    that path had before that operation.
 *  - version-restorer.ts puts a version back, and operation-undoer.ts puts back
 *    everything an operation changed. */

import { resolve } from "node:path"
import { describeError } from "../../../utils/describe-error.js"
import type { Logger } from "../../../logger.js"
import type { ChangeRecorder } from "./change-recorder.js"
import type {
  OccupantChange,
  Operation,
  RecordedChange,
  VersionsStore,
} from "./db/versions-store.js"
import { contentFingerprint } from "./file-state.js"
import { createExpiryStarter, removeExpiredOperations, startDailyExpiry } from "./history-expiry.js"
import { openHistoryFile } from "./history-file.js"
import { createHistoryRecorder, createOperation } from "./history-recorder.js"
import type { OperationSource } from "./history-recorder.js"
import { keptTexts } from "./kept-texts.js"
import { describeFileChange, groupChangesByFile, sumUpChanges } from "./net-changes.js"
import type { FileChange, NetChange } from "./net-changes.js"
import { createOperationsInUse } from "./operations-in-use.js"

/** One entry of a file's history: the operation, what it did to the file, and
 *  the text the file had before. `path` is the one from before the operation, or
 *  a created file's own path. */
export type FileVersion = FileChange &
  Readonly<{
    operation: Operation
    /** Null when no earlier text is kept: the operation created the file, or the
     *  file is an image, a PDF, another file that is no text, or too large. */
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

/** An operation with everything it did to each file. */
export type OperationChanges = Readonly<{ operation: Operation; files: NetChange[] }>

/** Where the recorded changes leave a file. A move or a delete made outside the
 *  server is not on record. */
export type PlaceNow =
  | Readonly<{ kind: "at a path"; path: string }>
  | Readonly<{ kind: "deleted" }>
  /** Another file came to its path, so it had left that path outside the server. */
  | Readonly<{ kind: "unknown" }>

export type VersionHistory = {
  /** Runs one tool call with a recorder. The changes it records form one
   *  operation, which is stored with the first of them, so a call that changes
   *  nothing leaves none. No limit removes the operation while the call runs. */
  runOperation: <T>(
    source: OperationSource,
    runCall: (changeRecorder: ChangeRecorder) => Promise<T>,
  ) => Promise<T>
  /** The history of a vault-relative path, newest first: the changes made at the
   *  path, and for a file that was moved there, its changes from before. */
  listVersions: (path: string, logger: Logger) => FileVersion[]
  /** What one operation did to each file, with what it left; null for an
   *  operation the history does not hold. */
  readOperation: (operationId: string, logger: Logger) => OperationChanges | null
  /** Keeps an operation from every limit until `work` ends. Rejects when the call
   *  that made it still runs, or another undo holds it. */
  holdOperation: <T>(operationId: string, work: () => Promise<T>) => Promise<T>
  /** Throws what holdOperation rejects with, for a caller that only looks. */
  assertOperationNotInUse: (operationId: string) => void
  /** Follows a file that a given change left at `path` through the later recorded
   *  changes. Throws when the given change is no longer on record. */
  findPlaceNow: (params: { path: string; afterChangeId: number }, logger: Logger) => PlaceNow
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
  /** Reads the text a file had before an operation, by the ID that FileVersion or
   *  NetChange gives. Throws when the operation does not hold it any more. */
  readText: (text: Readonly<{ operationId: string; textId: number }>, logger: Logger) => Buffer
  /** True when nobody has changed the file at a path in Obsidian or elsewhere
   *  since the server's newest recorded change. Its fingerprint is then the one
   *  that change left, or the one from before a change that was recorded and
   *  never made. */
  isAsLastRecorded: (params: { path: string; fingerprint: string }, logger: Logger) => boolean
  /** Removes expired operations now and once a day. */
  startExpirySchedule: (logger: Logger) => void
}

const pickOperation = (recorded: RecordedChange): Operation => {
  const { operationId, startedAt, tool, member, app } = recorded
  return { operationId, startedAt, tool, member, app }
}

/** An operation can expire while something reads it, and a damaged history is
 *  replaced by an empty one. */
const OPERATION_IS_GONE = "the operation is no longer on record"

const toFileVersion = (recorded: RecordedChange): FileVersion => {
  const { textId, earlierBytes, modeBefore } = recorded
  const hasEarlierText = textId !== null && earlierBytes !== null
  return {
    ...describeFileChange(recorded),
    operation: pickOperation(recorded),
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
  const operationsInUse = createOperationsInUse()
  const runExpiry = async (expiryLogger: Logger): Promise<void> => {
    await removeExpiredOperations(
      { historyFile, retentionDays, maxBytes, operationsInUse },
      expiryLogger,
    )
  }

  const startExpiry = createExpiryStarter(runExpiry)

  /** Runs a read. Every error in it leaves as an error of the server's disk. An error
   *  of SQLite cannot leave as it is, because remedyForCodedError
   *  (mcp-core/utils/coded-error-remedy.ts) explains every SQLITE_ error as one of the
   *  search index. */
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

  const readText: VersionHistory["readText"] = ({ operationId, textId }, readLogger) => {
    const text = readHistory((store) => {
      const isKept = store.isTextOfOperation({ textId, operationId })
      return isKept ? keptTexts.readText(store, textId) : null
    }, readLogger)

    if (!text) throw new Error(OPERATION_IS_GONE)
    return text
  }

  const isAsLastRecorded: VersionHistory["isAsLastRecorded"] = (
    { path, fingerprint },
    readLogger,
  ) => {
    const newestChange = readHistory((store) => store.findNewestChangeAt(path), readLogger)

    if (!newestChange) return false

    const { operationId, pathBefore, pathAfter, resultFingerprint, textId } = newestChange

    if (pathAfter === path && resultFingerprint === fingerprint) return true

    // The newest change can have a record without having been made: the server
    // stopped in between, or a move failed halfway and left the old file. The
    // file then still has the text from before that change.
    if (pathBefore !== path || textId === null) return false
    return contentFingerprint(readText({ operationId, textId }, readLogger)) === fingerprint
  }

  /** Whether the change after a delete created the file again with its text, as the
   *  undo of the delete and a restore do. */
  const isCreatedAgain = (
    store: VersionsStore,
    { textId }: OccupantChange,
    changeAfter: OccupantChange | undefined,
  ): changeAfter is OccupantChange => {
    if (textId === null || changeAfter?.pathBefore !== null) return false
    const deletedText = keptTexts.readText(store, textId)
    return changeAfter.resultFingerprint === contentFingerprint(deletedText)
  }

  /** Each step looks only at later changes, so the search also ends for a file that
   *  was moved in a circle. */
  const findPlaceNow: VersionHistory["findPlaceNow"] = ({ path, afterChangeId }, readLogger) => {
    const placeNow = readHistory((store): PlaceNow | null => {
      // A history started in place of a damaged one holds none of the moves. The file
      // would then seem to be at its old path, where another note can be.
      if (!store.hasChangeThatLeftFileAt({ changeId: afterChangeId, path })) return null

      // A loop holds where the file is, because one call per move would overflow the
      // stack for a note that was moved some thousand times.
      let pathNow = path
      let nextChange = store.findNextOccupantChange({ path, afterChangeId })

      while (nextChange) {
        const { pathBefore, pathAfter, changeId } = nextChange

        if (pathBefore !== pathNow) return { kind: "unknown" }
        pathNow = pathAfter ?? pathNow
        const changeAfter = store.findNextOccupantChange({ path: pathNow, afterChangeId: changeId })

        if (pathAfter !== null) {
          nextChange = changeAfter
          continue
        }
        if (!isCreatedAgain(store, nextChange, changeAfter)) return { kind: "deleted" }
        nextChange = store.findNextOccupantChange({
          path: pathNow,
          afterChangeId: changeAfter.changeId,
        })
      }
      return { kind: "at a path", path: pathNow }
    }, readLogger)

    if (!placeNow) throw new Error(OPERATION_IS_GONE)
    return placeNow
  }

  return {
    runOperation: (source, runCall) => {
      const callOperation = createOperation(source)
      const recorder = createHistoryRecorder({
        vaultRoot,
        historyFile,
        maxBytes,
        operationsInUse,
        startExpiry,
        callOperation,
      })
      return operationsInUse.holdWhile(callOperation.operationId, () => runCall(recorder))
    },
    readOperation: (operationId, readLogger) => {
      const changes = readHistory(
        (store) => store.listChangesOfOperation({ operationId, notesOnly: false }),
        readLogger,
      )
      const firstChange = changes.at(0)

      if (!firstChange) return null
      return { operation: pickOperation(firstChange), files: sumUpChanges(changes) }
    },
    holdOperation: operationsInUse.holdWhile,
    assertOperationNotInUse: operationsInUse.assertNotInUse,
    findPlaceNow,
    listVersions: (path, readLogger) => {
      const changes = readHistory((store) => store.listChangesOfPath(path), readLogger)
      return pickOneChangePerOperation(changes, path).map(toFileVersion)
    },
    listOperationFiles: (listParams, readLogger) => {
      const changes = readHistory((store) => store.listChangesOfOperation(listParams), readLogger)
      // The first change holds the text from before the operation, and the last one
      // the path at which the operation left the file
      return groupChangesByFile(changes).map(({ first, last }) => {
        return toFileVersion({ ...first, pathAfter: last.pathAfter })
      })
    },
    listOperations: (listParams, readLogger) => {
      return readHistory((store) => {
        const { notesOnly } = listParams
        const operations = store.listOperations(listParams).map((operation) => {
          const { operationId } = operation
          const files = groupChangesByFile(store.listChangesOfOperation({ operationId, notesOnly }))
          const firstPaths = files
            .slice(0, MAX_LISTED_PATHS)
            .flatMap(({ first, last }) => last.pathAfter ?? first.pathBefore ?? [])
          return { ...operation, fileCount: files.length, firstPaths }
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
