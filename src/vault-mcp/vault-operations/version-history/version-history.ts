/** Version history: the earlier text of each note and text file the server
 *  changes, kept in history.db outside the vault.
 *  - Each tool call gets a recorder, which keeps a file's text just before the
 *    call changes it (history-recorder.ts).
 *  - A version is named by a path and an operation. It is the text the file at
 *    that path had before that operation.
 *  - version-restorer.ts puts a version back. */

import { existsSync } from "node:fs"
import { resolve } from "node:path"
import { describeError } from "../../../utils/describe-error.js"
import type { Logger } from "../../../logger.js"
import { unrecordedChanges } from "./change-recorder.js"
import type { ChangeRecorder } from "./change-recorder.js"
import type {
  Operation,
  RecordedChange,
  RecordedOperation,
  VersionsStore,
} from "./db/versions-store.js"
import { contentFingerprint, matchesFingerprint } from "./file-state.js"
import { EXPIRY_INTERVAL_MS, removeExpiredOperations } from "./history-expiry.js"
import { openHistoryFile } from "./history-file.js"
import type { HistoryFile } from "./history-file.js"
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
    /** Null when no earlier text is kept: the operation created the file, or the
     *  file is an image, a PDF, another file that is no text, or too large. */
    earlierText: Readonly<{ textId: number; bytes: number }> | null
    /** The file's permission bits before the operation. */
    modeBefore: number | null
  }>

/** How many of its files an operation in a list names. */
const MAX_LISTED_PATHS = 5

/** An operation in the list of the vault's newest ones. */
export type OperationSummary = RecordedOperation &
  Readonly<{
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
  listOperationFiles: (operationId: string, logger: Logger) => FileVersion[]
  /** The newest operations in the vault, and how many there are in all. */
  listOperations: (
    params: { limit: number; notesOnly: boolean },
    logger: Logger,
  ) => Readonly<{ operations: OperationSummary[]; total: number }>
  readText: (textId: number, logger: Logger) => Buffer
  /** True when nobody has changed the file at a path in Obsidian or elsewhere
   *  since the server's newest recorded change. It is then as that change left
   *  it, or as it was before a change that was recorded and never made. */
  isAsLastRecorded: (params: { path: string; fullPath: string }, logger: Logger) => Promise<boolean>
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

/** Leaves the first change of each file an operation changed. Only a letter-case
 *  rename changes a file twice: it renames the note, then edits its links at the
 *  new name. */
const pickFirstChangePerFile = (changesInOrder: readonly RecordedChange[]): RecordedChange[] => {
  const firstChanges: RecordedChange[] = []
  const pathsLeftByEarlierChanges = new Set<string>()

  for (const change of changesInOrder) {
    const { pathBefore, pathAfter } = change
    const startsFromEarlierChange = pathBefore !== null && pathsLeftByEarlierChanges.has(pathBefore)

    if (!startsFromEarlierChange) firstChanges.push(change)
    if (pathAfter !== null) pathsLeftByEarlierChanges.add(pathAfter)
  }
  return firstChanges
}

/** Opens the file of a history that is switched off, so its versions expire. A
 *  file that cannot be opened is left alone, because switching the history off is
 *  the way out when it fails, and must not stop the server's start. */
const openForExpiryOnly = (dbPath: string, logger: Logger): HistoryFile | null => {
  if (!existsSync(dbPath)) return null

  try {
    return openHistoryFile(dbPath, logger)
  } catch (error) {
    logger.error("version history is off, and its old versions cannot be removed", {
      error: describeError(error),
    })
    return null
  }
}

/** Builds version history over the vault at `vaultPath`. With `enabled` false it
 *  records and serves nothing, and only lets a history.db from before expire. */
export const createVersionHistory = (
  params: {
    vaultPath: string
    dbPath: string
    enabled: boolean
    retentionDays: number
    maxBytes: number
  },
  logger: Logger,
): VersionHistory => {
  const { dbPath, enabled, retentionDays, maxBytes } = params
  const vaultRoot = resolve(params.vaultPath)
  const historyFile = enabled ? openHistoryFile(dbPath, logger) : openForExpiryOnly(dbPath, logger)

  const requireHistoryFile = (): HistoryFile => {
    if (!enabled || !historyFile) throw new Error("version history is off")
    return historyFile
  }

  /** Runs a read. An error of SQLite leaves as an error of the server's disk,
   *  because remedyForCodedError (mcp-core/utils/coded-error-remedy.ts) explains
   *  every SQLITE_ error as one of the search index. */
  const readHistory = <T>(work: (store: VersionsStore) => T, readLogger: Logger): T => {
    const file = requireHistoryFile()
    try {
      return file.run(work, readLogger)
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

  const isAsLastRecorded: VersionHistory["isAsLastRecorded"] = async (
    { path, fullPath },
    readLogger,
  ) => {
    const newestChange = readHistory((store) => store.findNewestChangeAt(path), readLogger)

    if (!newestChange) return false

    const { pathBefore, pathAfter, resultFingerprint, textId } = newestChange
    const fingerprintLeft = pathAfter === path ? resultFingerprint : null

    if (await matchesFingerprint({ fullPath, fingerprint: fingerprintLeft })) return true

    // The newest change can have a record without having been made: the server
    // stopped in between, or a move failed halfway and left the old file. The
    // file then still has the text from before that change.
    if (pathBefore !== path || textId === null) return false
    const earlierText = readText(textId, readLogger)
    return matchesFingerprint({ fullPath, fingerprint: contentFingerprint(earlierText) })
  }

  /** Expires the operations, and returns whether another run is needed. A history
   *  that is switched off is removed once its last operation has expired. */
  const runExpiry = async (file: HistoryFile, expiryLogger: Logger): Promise<boolean> => {
    try {
      const { hasOperationsLeft } = await removeExpiredOperations(
        { historyFile: file, retentionDays, maxBytes },
        expiryLogger,
      )

      if (enabled || hasOperationsLeft) return true
      file.remove()
      return false
    } catch (error) {
      expiryLogger.error("version history expiry failed", { error: describeError(error) })
      return true
    }
  }

  return {
    startRecorder: (source) => {
      if (!enabled) return unrecordedChanges
      return createHistoryRecorder({
        vaultRoot,
        historyFile: requireHistoryFile(),
        maxBytes,
        source,
      })
    },
    listVersions: (path, readLogger) => {
      const changes = readHistory((store) => store.listChangesOfPath(path), readLogger)
      return pickOneChangePerOperation(changes, path).map(toFileVersion)
    },
    listOperationFiles: (operationId, readLogger) => {
      const changes = readHistory((store) => store.listChangesOfOperation(operationId), readLogger)
      return pickFirstChangePerFile(changes).map(toFileVersion)
    },
    listOperations: (listParams, readLogger) => {
      return readHistory((store) => {
        const { notesOnly } = listParams
        const operations = store.listOperations(listParams).map((operation) => {
          const { operationId } = operation
          const firstPaths = store.listPathsOfOperation({
            operationId,
            limit: MAX_LISTED_PATHS,
            notesOnly,
          })
          return { ...operation, firstPaths }
        })
        return { operations, total: store.countOperations(listParams) }
      }, readLogger)
    },
    readText,
    isAsLastRecorded,
    startExpirySchedule: (expiryLogger) => {
      // A timeout chain and not setInterval, so a slow run never overlaps the
      // next. The timer never keeps the process alive.
      const runAndReschedule = async (file: HistoryFile): Promise<void> => {
        const needsNextRun = await runExpiry(file, expiryLogger)

        if (needsNextRun) setTimeout(() => void runAndReschedule(file), EXPIRY_INTERVAL_MS).unref()
      }

      if (historyFile) void runAndReschedule(historyFile)
    },
  }
}
