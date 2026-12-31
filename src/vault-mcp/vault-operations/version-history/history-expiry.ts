/** Removes old operations from version history, by age and by the room the file
 *  takes. An operation leaves with everything it changed, because part of one
 *  could not be undone. */

import { setImmediate as waitForNextTurn } from "node:timers/promises"
import { DateTime, Duration } from "luxon"
import { describeError } from "../../../utils/describe-error.js"
import type { Logger } from "../../../logger.js"
import type { VersionsStore } from "./db/versions-store.js"
import type { HistoryFile } from "./history-file.js"

/** How often expired operations are removed, so one can outlive the retention
 *  time by up to a day. */
const EXPIRY_INTERVAL_MS = Duration.fromObject({ days: 1 }).toMillis()

/** How many operations an expiry removes before it gives their room back to the
 *  disk. SQLite gives back all freed room in one step, and for most of a 500 MB
 *  file that step holds up every request for more than four seconds. */
const OPERATIONS_PER_RELEASE = 100

/** How many operations one change removes at most. After the limit was lowered a
 *  lot, the first change would otherwise remove the whole backlog by itself and
 *  hold up every request for seconds. The expiry removes the rest. */
const MAX_OPERATIONS_REMOVED_PER_CHANGE = 100

/** Removes the oldest operations until the file is within its limit or a change
 *  has removed its share. It stops at the excepted one, which stays even when it
 *  is larger than the limit by itself or newer ones are left. */
export const removeOldestOverLimit = (params: {
  store: VersionsStore
  maxBytes: number
  exceptOperationId: string
}): void => {
  const { store, maxBytes, exceptOperationId } = params

  for (let removed = 0; removed < MAX_OPERATIONS_REMOVED_PER_CHANGE; removed++) {
    if (store.getUsedBytes() <= maxBytes) return
    const oldestOperation = store.findOldestOperation()

    if (!oldestOperation || oldestOperation.operationId === exceptOperationId) return
    store.removeOperation(oldestOperation.operationId)
  }
}

/** Removes the oldest operation when it started before the cutoff or the file is
 *  over its limit. Returns false when there was nothing to remove. */
const removeOldestIfPastLimits = (
  store: VersionsStore,
  limits: { cutoff: number; maxBytes: number },
): boolean => {
  const oldestOperation = store.findOldestOperation()

  if (!oldestOperation) return false
  const isExpired = oldestOperation.startedAt < limits.cutoff
  const isOverLimit = store.getUsedBytes() > limits.maxBytes

  if (!isExpired && !isOverLimit) return false
  store.removeOperation(oldestOperation.operationId)
  return true
}

/** Removes the operations past the retention time or over the size limit, then
 *  gives the room back to the disk. Returns whether operations are left.
 *  Operations go one by one with a turn of the event loop in between, so a long
 *  expiry never holds up a request. */
export const removeExpiredOperations = async (
  params: { historyFile: HistoryFile; retentionDays: number; maxBytes: number },
  logger: Logger,
): Promise<{ hasOperationsLeft: boolean }> => {
  const { historyFile, retentionDays, maxBytes } = params
  const cutoff = DateTime.now().minus({ days: retentionDays }).toMillis()
  const removeNext = (): boolean => {
    return historyFile.run((store) => removeOldestIfPastLimits(store, { cutoff, maxBytes }), logger)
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

  const oldestOperation = historyFile.run((store) => store.findOldestOperation(), logger)
  return { hasOperationsLeft: Boolean(oldestOperation) }
}

/** Runs an expiry now, and again each day while it answers that it is needed. One
 *  that fails is logged and tried again. */
export const startDailyExpiry = (runExpiry: () => Promise<boolean>, logger: Logger): void => {
  const runAndReportNeed = async (): Promise<boolean> => {
    try {
      return await runExpiry()
    } catch (error) {
      logger.error("version history expiry failed", { error: describeError(error) })
      return true
    }
  }

  // A timeout chain and not setInterval, so a slow run never overlaps the next.
  // The timer never keeps the process alive.
  const runAndReschedule = async (): Promise<void> => {
    const isNeededAgain = await runAndReportNeed()

    if (isNeededAgain) setTimeout(() => void runAndReschedule(), EXPIRY_INTERVAL_MS).unref()
  }

  void runAndReschedule()
}
