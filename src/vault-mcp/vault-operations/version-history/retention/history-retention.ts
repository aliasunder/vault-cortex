/** Removes old operations from version history.
 *  - An operation expires by its age, or is pruned when history.db is over its
 *    size limit.
 *  - It leaves with everything it changed, because part of one could not be
 *    undone. */

import { setImmediate as waitForNextTurn } from "node:timers/promises"
import { DateTime, Duration } from "luxon"
import { describeError } from "../../../../utils/describe-error.js"
import type { Logger } from "../../../../logger.js"
import type { VersionsStore } from "../db/versions-store.js"
import type { HistoryDatabase } from "../db/history-database.js"

/** How often a retention pass runs, so an operation can outlive the retention
 *  time by up to a day. */
const RETENTION_INTERVAL_MS = Duration.fromObject({ days: 1 }).toMillis()

/** How many operations a pass removes before it gives their room back to the disk.
 *  - SQLite gives back all freed room in one step.
 *  - For most of a 500 MB file, that step holds up every request for more than
 *    four seconds. */
const OPERATIONS_PER_SPACE_RELEASE = 100

/** How many operations one change prunes at most.
 *  - A large text after many small ones, or a limit that was lowered a lot,
 *    leaves a long backlog.
 *  - Removing all of it in one change would hold up every request for seconds. */
const MAX_OPERATIONS_PRUNED_PER_CHANGE = 100

/** Removes the oldest operation when it started before the cutoff, if one is given,
 *  or the file is over its size limit.
 *  - The operation of the newest change leaves only by its age, so the last change
 *    can be taken back even when its texts are larger than the limit. */
const removeOldestOperationIfPastLimits = (
  store: VersionsStore,
  limits: { cutoff?: number; maxBytes: number },
): { wasRemoved: boolean } => {
  const oldestOperation = store.findOldestOperation()

  if (!oldestOperation) return { wasRemoved: false }
  const { operationId, startedAt } = oldestOperation
  const isExpired = limits.cutoff !== undefined && startedAt < limits.cutoff
  const isOverLimit =
    store.getUsedBytes() > limits.maxBytes && store.findNewestChangeOperationId() !== operationId

  if (!isExpired && !isOverLimit) return { wasRemoved: false }
  store.removeOperation(operationId)
  return { wasRemoved: true }
}

/** Removes the oldest operations until the file is within its limit, at most
 *  MAX_OPERATIONS_PRUNED_PER_CHANGE of them. */
const pruneOperationsOverSizeLimit = (
  store: VersionsStore,
  maxBytes: number,
): { needsRetentionPass: boolean } => {
  for (let prunedCount = 0; prunedCount < MAX_OPERATIONS_PRUNED_PER_CHANGE; prunedCount++) {
    const { wasRemoved } = removeOldestOperationIfPastLimits(store, { maxBytes })

    if (!wasRemoved) return { needsRetentionPass: false }
  }
  return { needsRetentionPass: store.getUsedBytes() > maxBytes }
}

/** Removes the operations past the retention time or over the size limit, then
 *  gives the room back to the disk.
 *  - Operations go one by one with a turn of the event loop in between, so a long
 *    pass never holds up a request. */
const runRetentionPass = async (
  params: { historyDatabase: HistoryDatabase; retentionDays: number; maxBytes: number },
  logger: Logger,
): Promise<{ hasOperationsLeft: boolean }> => {
  const { historyDatabase, retentionDays, maxBytes } = params
  const cutoff = DateTime.now().minus({ days: retentionDays }).toMillis()
  const removeNextOperation = (): { wasRemoved: boolean } => {
    return historyDatabase.runOnStore(
      (store) => removeOldestOperationIfPastLimits(store, { cutoff, maxBytes }),
      logger,
    )
  }

  const releaseFreedSpace = (): void => {
    historyDatabase.runOnStore((store) => store.releaseFreedSpace(), logger)
  }

  // A counter across awaited steps
  let removedOperationCount = 0

  while (removeNextOperation().wasRemoved) {
    removedOperationCount += 1

    if (removedOperationCount % OPERATIONS_PER_SPACE_RELEASE === 0) releaseFreedSpace()
    await waitForNextTurn()
  }

  releaseFreedSpace()
  historyDatabase.removeDamagedCopyWrittenBefore(cutoff)
  logger.info("version history expiry complete", {
    retentionDays,
    removedOperations: removedOperationCount,
  })

  const oldestOperation = historyDatabase.runOnStore((store) => store.findOldestOperation(), logger)
  return { hasOperationsLeft: Boolean(oldestOperation) }
}

/** Runs a retention pass, and says whether the daily schedule has to go on. */
type RetentionRun = (logger: Logger) => Promise<{ needsNextRun: boolean }>

/** Returns a function that runs a retention pass, unless one that it started
 *  still runs.
 *  - A pass that fails is logged. It needs a next run, and so does a call that was
 *    skipped.
 *  - A change calls the function when it could not prune enough by itself, and
 *    scheduleDailyRetention calls it each day. */
const createRetentionRunner = (runPass: RetentionRun): RetentionRun => {
  // Set while a pass runs, so that many large changes in a row start only one
  let isRunning = false

  return async (logger) => {
    if (isRunning) return { needsNextRun: true }
    isRunning = true
    try {
      return await runPass(logger)
    } catch (error) {
      logger.error("version history expiry failed", { error: describeError(error) })
      return { needsNextRun: true }
    } finally {
      isRunning = false
    }
  }
}

/** Starts a retention pass now, and again each day while one is needed. */
const scheduleDailyRetention = (runRetention: RetentionRun, logger: Logger): void => {
  // A timeout chain and not setInterval, so a slow run never overlaps the next.
  // The timer never keeps the process alive.
  const runAndReschedule = async (): Promise<void> => {
    const { needsNextRun } = await runRetention(logger)

    if (needsNextRun) {
      setTimeout(() => void runAndReschedule(), RETENTION_INTERVAL_MS).unref()
    }
  }

  void runAndReschedule()
}

export const historyRetention = {
  pruneOperationsOverSizeLimit,
  runRetentionPass,
  createRetentionRunner,
  scheduleDailyRetention,
}
