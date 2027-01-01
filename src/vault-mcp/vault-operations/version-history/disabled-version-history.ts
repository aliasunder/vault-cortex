/** Stands in for version history while VERSION_HISTORY_ENABLED=false.
 *  - It records nothing, and no tool reads it.
 *  - What an earlier start stored still expires. */

import { describeError } from "../../../utils/describe-error.js"
import type { Logger } from "../../../logger.js"
import { unrecordedChanges } from "./change-recorder.js"
import { hasHistoryDatabaseFiles, openHistoryDatabase } from "./db/history-database.js"
import type { HistoryDatabase } from "./db/history-database.js"
import { historyRetention } from "./retention/history-retention.js"
import type { VersionHistory } from "./version-history.js"

/** Opens what an earlier start stored, so that it expires. Null when there is
 *  nothing to open.
 *  - A file that cannot be opened is left alone.
 *  - Switching the history off is the way out when it fails, so it must not stop
 *    the server's start. */
const openForRetentionOrNull = (dbPath: string, logger: Logger): HistoryDatabase | null => {
  if (!hasHistoryDatabaseFiles(dbPath)) return null

  try {
    return openHistoryDatabase(dbPath, logger)
  } catch (error) {
    logger.error("version history is off, and its old versions cannot be removed", {
      error: describeError(error),
    })
    return null
  }
}

const throwHistoryIsOff = (): never => {
  throw new Error("version history is off")
}

export const createDisabledVersionHistory = (
  params: { dbPath: string; retentionDays: number; maxBytes: number },
  logger: Logger,
): VersionHistory => {
  const { dbPath, retentionDays, maxBytes } = params
  const historyDatabase = openForRetentionOrNull(dbPath, logger)

  return {
    startRecorder: () => unrecordedChanges,
    listFileVersions: throwHistoryIsOff,
    listOperationFiles: throwHistoryIsOff,
    listRecentOperations: throwHistoryIsOff,
    readEarlierText: throwHistoryIsOff,
    isUnchangedSinceLastRecord: throwHistoryIsOff,
    startRetentionSchedule: (retentionLogger) => {
      if (!historyDatabase) return

      // Set once nothing is left to expire. A pass that failed leaves it as it is,
      // so that the next day tries again
      let isHistoryDeleted = false
      const runRetention = historyRetention.createRetentionRunner(async () => {
        const { hasOperationsLeft } = await historyRetention.runRetentionPass(
          { historyDatabase, retentionDays, maxBytes },
          retentionLogger,
        )

        if (hasOperationsLeft) return
        historyDatabase.closeAndDeleteFiles()
        isHistoryDeleted = true
      })
      historyRetention.scheduleDailyRetention({
        runRetention: () => runRetention(retentionLogger),
        shouldScheduleNextRun: () => !isHistoryDeleted,
      })
    },
  }
}
