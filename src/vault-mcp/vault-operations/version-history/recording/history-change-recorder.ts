/** Builds the recorder that stores a file's text just before a tool call changes
 *  the file, and refuses the change when the text cannot be stored. */

import { randomUUID } from "node:crypto"
import { relative } from "node:path"
import { DateTime } from "luxon"
import { describeError } from "../../../../utils/describe-error.js"
import { isErrnoException } from "../../../../utils/is-errno-exception.js"
import { truncateToCodePointLimit } from "../../../../utils/truncate-to-code-point-limit.js"
import type { Logger } from "../../../../logger.js"
import { readStoredPath } from "../../stored-path.js"
import { EarlierTextNotKeptError } from "../change-recorder.js"
import type { ChangeRecorder, VaultChange } from "../change-recorder.js"
import type { Operation, VersionsStore } from "../db/versions-store.js"
import { contentFingerprint, readFileState } from "../file-state.js"
import type { FileState } from "../file-state.js"
import { historyRetention } from "../retention/history-retention.js"
import { isUnusableHistoryDatabaseError } from "../db/history-database.js"
import type { HistoryDatabase } from "../db/history-database.js"
import { earlierTextStorage } from "../db/earlier-text-storage.js"

/** An app chooses its own name, so its length is cut. */
const MAX_APP_NAME_CODE_POINTS = 100

/** Who makes the changes a recorder records. */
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

const createOperation = ({ tool, member, app }: OperationSource): Operation => {
  return {
    operationId: randomUUID(),
    startedAt: DateTime.now().toMillis(),
    tool,
    member: member ?? null,
    app: app ? truncateToCodePointLimit(app, MAX_APP_NAME_CODE_POINTS) : null,
  }
}

const getStateFingerprint = (state: FileState): string | null => {
  return state.kind === "absent" ? null : state.fingerprint
}

/** Works out the two paths of a change and the fingerprint of what it leaves.
 *  - `path` is the one the vault stores, so a second spelling of it on a disk
 *    that ignores letter case lands in the same history. A file that does not
 *    exist yet has the spelling the caller sent.
 *  - A move's new path is taken as asked. On such a disk a new spelling still
 *    opens the old entry, so looking it up would return the old name. */
const readPlannedChange = async (params: {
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

const hasFingerprint = async (fullPath: string, fingerprint: string | null): Promise<boolean> => {
  return getStateFingerprint(await readFileState(fullPath)) === fingerprint
}

/** Whether a change that threw was applied all the same: a network disk can report
 *  a failure for a rename it carried out. */
const wasFailedChangeApplied = async (params: {
  vaultRoot: string
  plannedChange: PlannedChange
}): Promise<boolean> => {
  const { vaultRoot, plannedChange } = params
  const { change, stateBefore, pathBefore, resultFingerprint } = plannedChange

  if (change.kind !== "moved") return hasFingerprint(change.fullPath, resultFingerprint)

  const isResultAtNewPath = await hasFingerprint(change.newFullPath, resultFingerprint)

  if (!isResultAtNewPath || stateBefore.kind === "absent") return false

  // On a disk that ignores letter case, a file that kept its old name opens
  // under the new spelling too, so finding it there does not show that the
  // rename was applied
  const storedPath = await readStoredPath({ rootPath: vaultRoot, fullPath: change.newFullPath })
  return storedPath.names.join("/") !== pathBefore
}

/** Whether the record of a change that threw has to stay, because it may hold the
 *  only copy of the earlier text.
 *  - True when the change was applied all the same.
 *  - Also true when the old path no longer holds the earlier text, whoever
 *    changed it.
 *  - Always false for a new file whose text is not stored, such as an image,
 *    because its record holds another kind of fingerprint. No text is lost with
 *    it. */
const mustKeepRecordOfFailedChange = async (params: {
  vaultRoot: string
  plannedChange: PlannedChange
}): Promise<boolean> => {
  const { change, stateBefore } = params.plannedChange

  if (await wasFailedChangeApplied(params)) return true

  // No text can be lost where no file was
  if (stateBefore.kind === "absent") return false

  const holdsEarlierText = await hasFingerprint(change.fullPath, stateBefore.fingerprint)
  return !holdsEarlierText
}

export const createHistoryChangeRecorder = ({
  vaultRoot,
  historyDatabase,
  maxBytes,
  runRetention,
  source,
}: {
  vaultRoot: string
  historyDatabase: HistoryDatabase
  maxBytes: number
  /** Called when a change could not prune the history to its limit by itself. */
  runRetention: (logger: Logger) => Promise<unknown>
  source: OperationSource
}): ChangeRecorder => {
  const toolCallOperation = createOperation(source)

  // Each path this call has changed, with the fingerprint of what was there before
  const fingerprintsBeforeChange = new Map<string, string | null>()

  /** Removes the oldest operations past the size limit, never the change's own.
   *  - The change's text is stored by then, so a failure here never refuses the
   *    change, and the next change tries again. */
  const pruneWithoutRefusingChange = (
    store: VersionsStore,
    logger: Logger,
  ): { needsRetentionPass: boolean } => {
    try {
      return historyRetention.pruneOperationsOverSizeLimit(store, maxBytes)
    } catch (error) {
      // runOnStore then starts a new file and runs its whole callback again, which
      // writes the change's record there
      if (isUnusableHistoryDatabaseError(error)) throw error
      logger.warn(
        "version history is over its size limit, and its oldest versions could not be removed",
        { error: describeError(error) },
      )
      return { needsRetentionPass: false }
    }
  }

  /** Writes the change's row and the file's text together. */
  const insertChangeRecord = (
    params: { store: VersionsStore; operation: Operation; plannedChange: PlannedChange },
    logger: Logger,
  ): { changeId: number } => {
    const { store, operation, plannedChange } = params
    const { stateBefore, path, pathBefore, pathAfter, resultFingerprint } = plannedChange

    return store.runInTransaction(() => {
      const now = DateTime.now().toMillis()
      const storedText =
        stateBefore.kind === "text"
          ? earlierTextStorage.storeEarlierText(
              { store, path, bytes: stateBefore.bytes, now },
              logger,
            )
          : null
      const modeBefore = stateBefore.kind === "absent" ? null : stateBefore.mode
      store.addOperationIfMissing(operation)
      return store.addChange({
        operationId: operation.operationId,
        pathBefore,
        pathAfter,
        textId: storedText?.textId ?? null,
        modeBefore,
        resultFingerprint,
      })
    })
  }

  /** Stores the record of a change, then prunes old operations over the size
   *  limit, and starts a retention pass when more have to go.
   *  - When the record cannot be written, a file with a text to lose stops the
   *    change.
   *  - For any other file, such as a new one, `changeId` is null and the change
   *    has no record. */
  const storeChangeRecord = (
    params: { operation: Operation; plannedChange: PlannedChange },
    logger: Logger,
  ): { changeId: number | null } => {
    const { operation, plannedChange } = params
    const { stateBefore, path } = plannedChange
    try {
      const { changeId, needsRetentionPass } = historyDatabase.runOnStore((store) => {
        const insertedRecord = insertChangeRecord({ store, operation, plannedChange }, logger)
        const pruning = pruneWithoutRefusingChange(store, logger)
        return { ...insertedRecord, ...pruning }
      }, logger)

      if (needsRetentionPass) void runRetention(logger)
      return { changeId }
    } catch (error) {
      const losesText = stateBefore.kind === "text"
      logger.error("version history could not record a change", {
        path,
        changeRefused: losesText,
        error: describeError(error),
      })

      if (!losesText) return { changeId: null }
      const isDiskFull = isErrnoException(error, "SQLITE_FULL")
      throw new EarlierTextNotKeptError({ path, isDiskFull, cause: error })
    }
  }

  /** Removes the record of a change that threw, unless it has to stay
   *  (mustKeepRecordOfFailedChange).
   *  - The caller gets the change's own error, so a failure here is only logged.
   *  - When the file cannot be read to see what the change left, the record
   *    stays. */
  const removeRecordUnlessChangeApplied = async (
    params: { changeId: number; operationId: string; plannedChange: PlannedChange },
    logger: Logger,
  ): Promise<void> => {
    const { changeId, operationId, plannedChange } = params
    const warnRecordNotRemoved = (error: unknown): void => {
      logger.warn("the record of a change that failed could not be removed", {
        path: plannedChange.path,
        error: describeError(error),
      })
    }

    const canRemoveRecord = async (): Promise<boolean> => {
      try {
        return !(await mustKeepRecordOfFailedChange({ vaultRoot, plannedChange }))
      } catch (error) {
        warnRecordNotRemoved(error)
        return false
      }
    }

    if (!(await canRemoveRecord())) return
    try {
      historyDatabase.runOnStore((store) => store.removeChange({ changeId, operationId }), logger)
    } catch (error) {
      warnRecordNotRemoved(error)
    }
  }

  return {
    recordChange: async ({ change, applyChange }, logger) => {
      const plannedChange = await readPlannedChange({ vaultRoot, change })
      const { path, stateBefore, resultFingerprint } = plannedChange
      const fingerprintBefore = getStateFingerprint(stateBefore)

      // Also true for a delete of a file that another program has removed already
      const leavesFileAsItIs = change.kind !== "moved" && resultFingerprint === fingerprintBefore

      if (leavesFileAsItIs) return applyChange()

      // A move reaches this twice: for the move itself, whose record holds this
      // text, and at its end for the delete of the old file, which needs no record.
      const isChangedAlready = fingerprintsBeforeChange.has(path)
      const isSameFileAgain =
        isChangedAlready && fingerprintsBeforeChange.get(path) === fingerprintBefore

      if (isSameFileAgain) return applyChange()

      // Somebody saved another text at the old path while the move ran. An
      // operation names one text per path, so this one gets its own operation.
      const operation = isChangedAlready ? createOperation(source) : toolCallOperation
      const { changeId } = storeChangeRecord({ operation, plannedChange }, logger)
      try {
        const result = await applyChange()

        // Only now, because the record of a change that failed is removed
        fingerprintsBeforeChange.set(path, fingerprintBefore)
        return result
      } catch (error) {
        const { operationId } = operation

        if (changeId !== null) {
          await removeRecordUnlessChangeApplied({ changeId, operationId, plannedChange }, logger)
        }
        throw error
      }
    },
  }
}
