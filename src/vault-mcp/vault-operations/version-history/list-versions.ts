/** Lists the changes version history holds: those of a file, of an operation, or
 *  the whole vault's newest operations. */

import type { Logger } from "../../../logger.js"
import type { Operation } from "./db/versions-store.js"
import { resolveVersionedPath } from "./lookup/version-lookup.js"
import type { VersionOperationScope } from "./lookup/version-lookup.js"
import type { FileVersion, OperationSummary } from "./version-history.js"

/** Lists the newest changes in a file's history, or the one an operation made, and
 *  counts all that match. */
const listFileVersions = async (
  params: VersionOperationScope & {
    path: string
    operationId?: string | undefined
    limit: number
  },
  logger: Logger,
): Promise<Readonly<{ path: string; versions: FileVersion[]; total: number }>> => {
  const { versionHistory, operationId, limit } = params
  const { path } = await resolveVersionedPath(params)
  const allVersions = versionHistory.listFileVersions(path, logger)
  const versions = operationId
    ? allVersions.filter(({ operation }) => operation.operationId === operationId)
    : allVersions
  logger.info("listed versions of a file", { path, total: versions.length })
  return { path, versions: versions.slice(0, limit), total: versions.length }
}

/** Lists the files an operation changed, and counts all of them. An operation the
 *  history does not hold has none. */
const listOperationFiles = async (
  params: VersionOperationScope & { operationId: string; limit: number },
  logger: Logger,
): Promise<Readonly<{ operation: Operation | null; files: FileVersion[]; total: number }>> => {
  const { versionHistory, operationId, notesOnly, limit } = params
  const files = versionHistory.listOperationFiles({ operationId, notesOnly }, logger)
  logger.info("listed files of an operation", { operationId, total: files.length })
  return {
    operation: files.at(0)?.operation ?? null,
    files: files.slice(0, limit),
    total: files.length,
  }
}

/** Lists the newest operations in the vault, and counts all of them. */
const listRecentOperations = async (
  params: VersionOperationScope & { limit: number },
  logger: Logger,
): Promise<Readonly<{ operations: OperationSummary[]; total: number }>> => {
  const { versionHistory, limit, notesOnly } = params
  const result = versionHistory.listRecentOperations({ limit, notesOnly }, logger)
  logger.info("listed operations", { total: result.total })
  return result
}

export const listVersions = { listFileVersions, listOperationFiles, listRecentOperations }
