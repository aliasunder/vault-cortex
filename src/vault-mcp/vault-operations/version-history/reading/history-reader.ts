/** Reads version history: the versions of a file, the files of an operation, the
 *  newest operations, an earlier text, and whether a file is unchanged since its
 *  newest record. */

import { describeError } from "../../../../utils/describe-error.js"
import type { Logger } from "../../../../logger.js"
import type {
  FileChange,
  FileVersion,
  VersionHistory,
} from "../contract/version-history-contract.js"
import type { RecordedChange, VersionsStore } from "../db/versions-store.js"
import { earlierTextStorage } from "../earlier-texts/earlier-text-storage.js"
import type { HistoryDatabase } from "../db/history-database.js"
import { contentFingerprint } from "../versioned-files/file-state.js"

export type HistoryReader = Pick<
  VersionHistory,
  | "listFileVersions"
  | "listOperationFiles"
  | "listRecentOperations"
  | "readEarlierText"
  | "isUnchangedSinceLastRecord"
>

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
    const earliestChangeAtPath = changesOfOperation.findLast(isAtPath)
    const earliestChange = changesOfOperation.at(-1)
    const pickedChange = earliestChangeAtPath ?? earliestChange
    return pickedChange ? [pickedChange] : []
  })
}

export const createHistoryReader = ({
  historyDatabase,
}: {
  historyDatabase: HistoryDatabase
}): HistoryReader => {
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

    const fingerprintBeforeChange = contentFingerprint(readEarlierText(textId, readLogger))
    return fingerprintBeforeChange === fingerprint
  }

  return {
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
        const { notesOnly } = listParams
        const operations = store.listOperations(listParams).map((operation) => {
          const { operationId } = operation
          const changes = store.listFirstChangePerFile({ operationId, notesOnly })
          return { ...operation, changedPaths: changes.map(getLatestPath) }
        })
        return { operations, total: store.countOperations(listParams) }
      }, readLogger)
    },
    readEarlierText,
    isUnchangedSinceLastRecord,
  }
}
