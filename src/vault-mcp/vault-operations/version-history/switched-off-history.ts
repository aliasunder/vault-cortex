/** The history of a server with VERSION_HISTORY_ENABLED=false. It records nothing,
 *  no tool reads it, and what an earlier start kept still expires. */

import { describeError } from "../../../utils/describe-error.js"
import type { Logger } from "../../../logger.js"
import { unrecordedChanges } from "./change-recorder.js"
import { createExpiryStarter, removeExpiredOperations, startDailyExpiry } from "./history-expiry.js"
import { hasHistoryFiles, openHistoryFile } from "./history-file.js"
import type { HistoryFile } from "./history-file.js"
import type { VersionHistory } from "./version-history.js"

/** Opens what an earlier start kept, so that it expires. A file that cannot be
 *  opened is left alone, because switching the history off is the way out when it
 *  fails, and must not stop the server's start. */
const openForExpiryOnly = (dbPath: string, logger: Logger): HistoryFile | null => {
  if (!hasHistoryFiles(dbPath)) return null

  try {
    return openHistoryFile(dbPath, logger)
  } catch (error) {
    logger.error("version history is off, and its old versions cannot be removed", {
      error: describeError(error),
    })
    return null
  }
}

const failWhileOff = (): never => {
  throw new Error("version history is off")
}

export const createSwitchedOffHistory = (
  params: { dbPath: string; retentionDays: number; maxBytes: number },
  logger: Logger,
): VersionHistory => {
  const { dbPath, retentionDays, maxBytes } = params
  const historyFile = openForExpiryOnly(dbPath, logger)

  return {
    runOperation: (_source, runCall) => runCall(unrecordedChanges),
    readOperation: failWhileOff,
    holdOperation: async () => failWhileOff(),
    assertOperationNotInUse: failWhileOff,
    findPlaceNow: failWhileOff,
    listVersions: failWhileOff,
    listOperationFiles: failWhileOff,
    listOperations: failWhileOff,
    readText: failWhileOff,
    isAsLastRecorded: failWhileOff,
    startExpirySchedule: (expiryLogger) => {
      if (!historyFile) return
      // Stays true after an expiry that failed, so that the next day tries again
      let isNeededAgain = true
      const startExpiry = createExpiryStarter(async () => {
        const { hasOperationsLeft } = await removeExpiredOperations(
          // Nothing is recorded and nothing is undone, so no operation is in use
          { historyFile, retentionDays, maxBytes, operationsInUse: { list: () => [] } },
          expiryLogger,
        )

        if (!hasOperationsLeft) historyFile.remove()
        isNeededAgain = hasOperationsLeft
      })
      startDailyExpiry({
        startExpiry: () => startExpiry(expiryLogger),
        isNeededAgain: () => isNeededAgain,
      })
    },
  }
}
