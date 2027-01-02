/** Opens history.db and joins what records version history (recording/), what reads
 *  it (reading/) and what expires it (retention/).
 *  - Version history is the earlier text of each note and text file the server
 *    changes, stored in history.db outside the vault.
 *  - Each tool call gets a recorder, which stores a file's text just before the
 *    call changes it (history-change-recorder.ts).
 *  - A version is named by a path and an operation. It is the text the file at
 *    that path had before that operation.
 *  - restore-version.ts puts a version back. */

import { resolve } from "node:path"
import type { Logger } from "../../../../logger.js"
import type { VersionHistory } from "../contract/version-history-contract.js"
import { openHistoryDatabase } from "../db/history-database.js"
import { createHistoryReader } from "../reading/history-reader.js"
import { createHistoryChangeRecorder } from "../recording/history-change-recorder.js"
import { historyRetention } from "../retention/history-retention.js"

/** Builds version history over the vault at `vaultPath`.
 *  createDisabledVersionHistory stands in for it while the setting is off. */
export const createVersionHistory = (
  params: { vaultPath: string; dbPath: string; retentionDays: number; maxBytes: number },
  logger: Logger,
): VersionHistory => {
  const { dbPath, retentionDays, maxBytes } = params
  const vaultRoot = resolve(params.vaultPath)
  const historyDatabase = openHistoryDatabase(dbPath, logger)
  const runRetention = historyRetention.createRetentionRunner(async (retentionLogger) => {
    await historyRetention.runRetentionPass(
      { historyDatabase, retentionDays, maxBytes },
      retentionLogger,
    )
    return { needsNextRun: true }
  })

  return {
    startRecorder: (source) => {
      return createHistoryChangeRecorder({
        vaultRoot,
        historyDatabase,
        maxBytes,
        runRetention,
        source,
      })
    },
    ...createHistoryReader({ historyDatabase }),
    startRetentionSchedule: (retentionLogger) => {
      historyRetention.scheduleDailyRetention(runRetention, retentionLogger)
    },
  }
}
