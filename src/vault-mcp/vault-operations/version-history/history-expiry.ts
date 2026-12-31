/** Removes old operations from version history, by age and by the room the file
 *  takes. An operation leaves with everything it changed, because part of one
 *  could not be undone. */

import { setImmediate as waitForNextTurn } from "node:timers/promises"
import { DateTime, Duration } from "luxon"
import { describeError } from "../../../utils/describe-error.js"
import type { Logger } from "../../../logger.js"
import type { VersionsStore } from "./db/versions-store.js"
import type { HistoryFile } from "./history-file.js"
import type { OperationsInUse } from "./operations-in-use.js"

/** How often expired operations are removed, so one can outlive the retention
 *  time by up to a day. */
const EXPIRY_INTERVAL_MS = Duration.fromObject({ days: 1 }).toMillis()

/** How many operations an expiry removes before it gives their room back to the
 *  disk. SQLite gives back all freed room in one step, and for most of a 500 MB
 *  file that step holds up every request for more than four seconds. */
const OPERATIONS_PER_RELEASE = 100

/** How many operations one change removes at most. After the limit was lowered a
 *  lot, or for a large text after many small ones, a change would otherwise remove
 *  a long backlog by itself and hold up every request for seconds. */
const MAX_OPERATIONS_REMOVED_PER_CHANGE = 100

/** Removes the oldest operation when it started before the cutoff, if one is given,
 *  or the file is over its limit. Returns false when there was nothing to remove.
 *  - The one that made the newest change leaves only by its age, so the last change
 *    can be taken back even when its texts are larger than the limit.
 *  - An operation in use is passed over (operations-in-use.ts). */
const removeOldestOperationIfPastLimits = (
  store: VersionsStore,
  limits: { cutoff?: number; maxBytes: number; operationsInUse: readonly string[] },
): boolean => {
  const oldestOperation = store.findOldestOperation({ exceptIds: limits.operationsInUse })

  if (!oldestOperation) return false
  const { operationId, startedAt } = oldestOperation
  const isExpired = limits.cutoff !== undefined && startedAt < limits.cutoff
  const isOverLimit =
    store.getUsedBytes() > limits.maxBytes && store.findNewestChangeOperationId() !== operationId

  if (!isExpired && !isOverLimit) return false
  store.removeOperation(operationId)
  return true
}

/** Removes the oldest operations until the file is within its limit, at most
 *  MAX_OPERATIONS_REMOVED_PER_CHANGE of them. Returns whether an expiry has to
 *  remove more. */
export const removeOperationsOverLimit = (
  store: VersionsStore,
  limits: { maxBytes: number; operationsInUse: readonly string[] },
): boolean => {
  for (let removed = 0; removed < MAX_OPERATIONS_REMOVED_PER_CHANGE; removed++) {
    if (!removeOldestOperationIfPastLimits(store, limits)) return false
  }
  return store.getUsedBytes() > limits.maxBytes
}

/** Removes the operations past the retention time or over the size limit, then
 *  gives the room back to the disk. Returns whether operations are left.
 *  Operations go one by one with a turn of the event loop in between, so a long
 *  expiry never holds up a request. */
export const removeExpiredOperations = async (
  params: {
    historyFile: HistoryFile
    retentionDays: number
    maxBytes: number
    operationsInUse: Pick<OperationsInUse, "list">
  },
  logger: Logger,
): Promise<{ hasOperationsLeft: boolean }> => {
  const { historyFile, retentionDays, maxBytes, operationsInUse } = params
  const cutoff = DateTime.now().minus({ days: retentionDays }).toMillis()
  const removeNext = (): boolean => {
    // Read each time, because calls start and end between two removals
    const limits = { cutoff, maxBytes, operationsInUse: operationsInUse.list() }
    return historyFile.run((store) => removeOldestOperationIfPastLimits(store, limits), logger)
  }

  const releaseFreedSpace = (): void => {
    historyFile.run((store) => store.releaseFreedSpace(), logger)
  }

  // A counter across awaited steps
  let removedOperations = 0

  while (removeNext()) {
    removedOperations += 1

    if (removedOperations % OPERATIONS_PER_RELEASE === 0) releaseFreedSpace()
    await waitForNextTurn()
  }

  releaseFreedSpace()
  historyFile.removeDamagedCopyBefore(cutoff)
  logger.info("version history expiry complete", { retentionDays, removedOperations })

  const oldestOperation = historyFile.run(
    (store) => store.findOldestOperation({ exceptIds: [] }),
    logger,
  )
  return { hasOperationsLeft: Boolean(oldestOperation) }
}

/** Returns a function that starts an expiry, unless one that it started still
 *  runs. An expiry that fails is logged. A change calls it when it could not make
 *  enough room by itself, and startDailyExpiry calls it each day. */
export const createExpiryStarter = (
  runExpiry: (logger: Logger) => Promise<void>,
): ((logger: Logger) => Promise<void>) => {
  // Set while an expiry runs, so that many large changes in a row start only one
  let isRunning = false

  return async (logger) => {
    if (isRunning) return
    isRunning = true
    try {
      await runExpiry(logger)
    } catch (error) {
      logger.error("version history expiry failed", { error: describeError(error) })
    } finally {
      isRunning = false
    }
  }
}

/** Starts an expiry now, and again each day while one is needed. */
export const startDailyExpiry = (params: {
  startExpiry: () => Promise<void>
  isNeededAgain: () => boolean
}): void => {
  const { startExpiry, isNeededAgain } = params

  // A timeout chain and not setInterval, so a slow run never overlaps the next.
  // The timer never keeps the process alive.
  const runAndReschedule = async (): Promise<void> => {
    await startExpiry()

    if (isNeededAgain()) setTimeout(() => void runAndReschedule(), EXPIRY_INTERVAL_MS).unref()
  }

  void runAndReschedule()
}
