/** Builds the recorder a tool call gets. It keeps a file's text just before the
 *  call changes the file, and refuses the change when the text cannot be kept. */

import { randomUUID } from "node:crypto"
import { relative } from "node:path"
import { DateTime } from "luxon"
import { describeError } from "../../../utils/describe-error.js"
import { isErrnoException } from "../../../utils/is-errno-exception.js"
import { truncateToCodePointLimit } from "../../../utils/truncate-to-code-point-limit.js"
import type { Logger } from "../../../logger.js"
import { readStoredPath } from "../stored-path.js"
import { EarlierTextNotKeptError } from "./change-recorder.js"
import type { ChangeRecorder, VaultChange } from "./change-recorder.js"
import type { Operation, VersionsStore } from "./db/versions-store.js"
import { contentFingerprint, readFileState } from "./file-state.js"
import type { FileState } from "./file-state.js"
import { removeOperationsOverLimit } from "./history-expiry.js"
import { isDamagedFileError } from "./history-file.js"
import type { HistoryFile } from "./history-file.js"
import { keptTexts } from "./kept-texts.js"
import type { OperationsInUse } from "./operations-in-use.js"

/** An app chooses its own name, so its length is cut. */
const MAX_APP_NAME_CODE_POINTS = 100

/** Who makes the changes a recorder keeps. */
export type OperationSource = Readonly<{
  tool: string
  /** The member who approved the app's sign-in; undefined for MCP_AUTH_TOKEN. */
  member: string | undefined
  /** What the app calls itself. */
  app: string | undefined
}>

/** A change with what was at its path before it and what it leaves. */
type PlannedChange = Readonly<{
  change: VaultChange
  stateBefore: FileState
  /** The vault-relative path the change starts at. */
  path: string
  pathBefore: string | null
  pathAfter: string | null
  resultFingerprint: string | null
}>

export const createOperation = ({ tool, member, app }: OperationSource): Operation => {
  return {
    operationId: randomUUID(),
    startedAt: DateTime.now().toMillis(),
    tool,
    member: member ?? null,
    app: app ? truncateToCodePointLimit(app, MAX_APP_NAME_CODE_POINTS) : null,
  }
}

/** An operation of the same caller, for a change that is no part of its call. */
const copyAsNewOperation = (operation: Operation): Operation => {
  return { ...operation, operationId: randomUUID(), startedAt: DateTime.now().toMillis() }
}

/** A path that a call has changed. Fingerprints are null where no file is. */
type TouchedPath = Readonly<{
  /** What was there before the call's first change. */
  firstFingerprint: string | null
  /** What the call's last change left there. */
  leftFingerprint: string | null
}>

const getStateFingerprint = (state: FileState): string | null => {
  return state.kind === "absent" ? null : state.fingerprint
}

/** Works out the two paths of a change and the fingerprint of what it leaves.
 *  - `path` is the one the vault stores, so a second spelling of it on a disk
 *    that ignores letter case lands in the same history. A file that does not
 *    exist yet keeps the spelling the caller sent.
 *  - A move's new path is taken as asked. On such a disk a new spelling still
 *    opens the old entry, so looking it up would return the old name. */
const planChange = async (params: {
  vaultRoot: string
  change: VaultChange
}): Promise<PlannedChange> => {
  const { vaultRoot, change } = params
  const [stateBefore, storedPath] = await Promise.all([
    readFileState(change.fullPath),
    readStoredPath({ rootPath: vaultRoot, fullPath: change.fullPath }),
  ])
  const path = storedPath.names.join("/")
  const planned = { change, stateBefore, path }

  switch (change.kind) {
    case "saved":
      return {
        ...planned,
        pathBefore: stateBefore.kind === "absent" ? null : path,
        pathAfter: path,
        resultFingerprint: contentFingerprint(change.content),
      }
    case "moved":
      return {
        ...planned,
        pathBefore: path,
        pathAfter: relative(vaultRoot, change.newFullPath),
        resultFingerprint:
          change.newContent === undefined
            ? getStateFingerprint(stateBefore)
            : contentFingerprint(change.newContent),
      }
    case "deleted":
      return { ...planned, pathBefore: path, pathAfter: null, resultFingerprint: null }
  }
}

/** Whether a change that threw was made all the same. A network disk can report a
 *  failure for a rename it carried out, and the record then holds the only copy
 *  of the earlier text. A new image or PDF always reads as not made: its record
 *  holds a hash of the bytes, while the file on disk is known by its size and time
 *  (file-state.ts). No text is lost with it. */
const wasMadeAnyway = async ({
  change,
  stateBefore,
  resultFingerprint,
}: PlannedChange): Promise<boolean> => {
  const resultPath = change.kind === "moved" ? change.newFullPath : change.fullPath
  const stateAtResult = await readFileState(resultPath)

  if (getStateFingerprint(stateAtResult) === resultFingerprint) return true

  // No text can be lost where no file was
  if (stateBefore.kind === "absent") return false
  const stateNow = await readFileState(change.fullPath)
  return getStateFingerprint(stateNow) !== stateBefore.fingerprint
}

export const createHistoryRecorder = (params: {
  vaultRoot: string
  historyFile: HistoryFile
  maxBytes: number
  /** The operations no limit may remove now (operations-in-use.ts). */
  operationsInUse: Pick<OperationsInUse, "list">
  /** Called when a change could not bring the file within its limit. */
  startExpiry: (logger: Logger) => Promise<void>
  /** The operation the call's changes belong to. */
  callOperation: Operation
}): ChangeRecorder => {
  const { vaultRoot, historyFile, maxBytes, operationsInUse, startExpiry, callOperation } = params

  const touchedPaths = new Map<string, TouchedPath>()

  // Set once a change of the call is on record
  let hasRecordedChange = false

  /** Removes the oldest operations past the size limit, never the change's own, and
   *  returns whether an expiry has to remove more. The change's text is kept by
   *  then, so a failure here never refuses the change, and the next change tries
   *  again. Damage is thrown on, because HistoryFile.run then starts a new file and writes the
   *  change's record there. */
  const makeRoom = (store: VersionsStore, logger: Logger): boolean => {
    try {
      return removeOperationsOverLimit(store, {
        maxBytes,
        operationsInUse: operationsInUse.list(),
      })
    } catch (error) {
      if (isDamagedFileError(error)) throw error
      logger.warn(
        "version history is over its size limit, and its oldest versions could not be removed",
        { error: describeError(error) },
      )
      return false
    }
  }

  /** Writes the change's row and the file's text together, and returns the row's
   *  ID. */
  const writeRecord = (
    params: { store: VersionsStore; operation: Operation; plannedChange: PlannedChange },
    logger: Logger,
  ): number => {
    const { store, operation, plannedChange } = params
    const { stateBefore, path, pathBefore, pathAfter, resultFingerprint } = plannedChange

    return store.inTransaction(() => {
      const now = DateTime.now().toMillis()
      const textId =
        stateBefore.kind === "text"
          ? keptTexts.keepText({ store, path, bytes: stateBefore.bytes, now }, logger)
          : null
      const modeBefore = stateBefore.kind === "absent" ? null : stateBefore.mode
      store.addOperation(operation)
      return store.addChange({
        operationId: operation.operationId,
        pathBefore,
        pathAfter,
        textId,
        modeBefore,
        resultFingerprint,
      })
    })
  }

  /** Keeps the record of a change, then removes old operations over the size limit,
   *  and starts an expiry when more have to go. Returns the ID of the change's row.
   *  When the record cannot be written, only a file with a text to lose stops the
   *  change. For any other file, such as a new one, null is returned and the change
   *  has no record. */
  const keepChange = (
    params: { operation: Operation; plannedChange: PlannedChange },
    logger: Logger,
  ): number | null => {
    const { operation, plannedChange } = params
    const { stateBefore, path } = plannedChange
    try {
      const { changeId, needsExpiry } = historyFile.run((store) => {
        const changeId = writeRecord({ store, operation, plannedChange }, logger)
        const needsExpiry = makeRoom(store, logger)
        return { changeId, needsExpiry }
      }, logger)

      if (needsExpiry) void startExpiry(logger)
      return changeId
    } catch (error) {
      const losesText = stateBefore.kind === "text"
      logger.error("version history could not record a change", {
        path,
        changeRefused: losesText,
        error: describeError(error),
      })

      if (!losesText) return null
      const isDiskFull = isErrnoException(error, "SQLITE_FULL")
      throw new EarlierTextNotKeptError({ path, isDiskFull, cause: error })
    }
  }

  /** Takes back the record of a change that threw, unless it was made anyway.
   *  Returns whether the record stays. The caller gets the change's own error, so a
   *  failure here is only logged. */
  const dropRecordIfNotMade = async (
    params: { changeId: number; operationId: string; plannedChange: PlannedChange },
    logger: Logger,
  ): Promise<{ isRecordKept: boolean }> => {
    const { changeId, operationId, plannedChange } = params
    try {
      if (await wasMadeAnyway(plannedChange)) return { isRecordKept: true }
      historyFile.run((store) => store.removeChange({ changeId, operationId }), logger)
      return { isRecordKept: false }
    } catch (error) {
      logger.warn("the record of a change that failed could not be removed", {
        path: plannedChange.path,
        error: describeError(error),
      })
      return { isRecordKept: true }
    }
  }

  /** Remembers what a change leaves at its path, and for a move at both paths. */
  const rememberChange = (plannedChange: PlannedChange): void => {
    const { path, stateBefore, pathAfter, resultFingerprint } = plannedChange
    const touchedPath = touchedPaths.get(path)
    touchedPaths.set(path, {
      firstFingerprint: touchedPath
        ? touchedPath.firstFingerprint
        : getStateFingerprint(stateBefore),
      leftFingerprint: pathAfter === path ? resultFingerprint : null,
    })

    if (pathAfter && pathAfter !== path) {
      touchedPaths.set(pathAfter, { firstFingerprint: null, leftFingerprint: resultFingerprint })
    }
  }

  return {
    recordChange: async ({ change, applyChange }, logger) => {
      const plannedChange = await planChange({ vaultRoot, change })
      const { path, stateBefore, resultFingerprint } = plannedChange
      const fingerprintBefore = getStateFingerprint(stateBefore)

      // Also true for a delete of a file that another program has removed already
      const leavesFileAsItIs = change.kind !== "moved" && resultFingerprint === fingerprintBefore

      if (leavesFileAsItIs) return applyChange()

      const touchedPath = touchedPaths.get(path)

      // The call's first record of this path holds this text already. A move gets
      // here, because it deletes the old file as its last step.
      const isSameFileAgain =
        fingerprintBefore !== null && touchedPath?.firstFingerprint === fingerprintBefore

      if (isSameFileAgain) return applyChange()

      // Somebody else saved another text at a path this call has changed. An
      // operation names one text per path, so this one gets its own operation.
      const isAnothersText = touchedPath && touchedPath.leftFingerprint !== fingerprintBefore
      const operation = isAnothersText ? copyAsNewOperation(callOperation) : callOperation
      const { operationId } = operation
      const isCallOperation = operation === callOperation
      const changeId = keepChange({ operation, plannedChange }, logger)
      try {
        const result = await applyChange()

        // Only now, because the record of a change that failed is taken back
        rememberChange(plannedChange)
        hasRecordedChange ||= changeId !== null && isCallOperation
        return result
      } catch (error) {
        if (changeId !== null) {
          const droppedRecord = { changeId, operationId, plannedChange }
          const { isRecordKept } = await dropRecordIfNotMade(droppedRecord, logger)
          hasRecordedChange ||= isRecordKept && isCallOperation
        }
        throw error
      }
    },
    getOperationId: () => (hasRecordedChange ? callOperation.operationId : null),
  }
}
