/** Lists the changes version history holds: those of a file, those of an
 *  operation, or the whole vault's newest operations. */

import type { Logger } from "../../../logger.js"
import type { Operation } from "./db/versions-store.js"
import { versionLookup } from "./lookup/version-lookup.js"
import type { VersionLookupScope } from "./lookup/version-lookup.js"
import type { FileVersion, OperationSummary } from "./version-history.js"

/** One member per query form. `total` counts every match, before `limit`. */
export type VersionList =
  | Readonly<{
      kind: "fileVersions"
      /** The path as the vault stores it. */
      path: string
      versions: FileVersion[]
      total: number
    }>
  | Readonly<{
      kind: "operationFiles"
      /** Null for an operation the history does not hold. */
      operation: Operation | null
      files: FileVersion[]
      total: number
    }>
  | Readonly<{ kind: "recentOperations"; operations: OperationSummary[]; total: number }>

const readFileVersionList = async (
  params: VersionLookupScope & {
    path: string
    operationId: string | undefined
    limit: number
  },
  logger: Logger,
): Promise<VersionList> => {
  const { versionHistory, operationId, limit } = params
  const { path } = await versionLookup.resolveVersionedPath(params)
  const allVersions = versionHistory.listFileVersions(path, logger)
  const versions = operationId
    ? allVersions.filter(({ operation }) => operation.operationId === operationId)
    : allVersions
  logger.info("listed versions of a file", { path, total: versions.length })
  return {
    kind: "fileVersions",
    path,
    versions: versions.slice(0, limit),
    total: versions.length,
  }
}

const readOperationFileList = (
  params: VersionLookupScope & { operationId: string; limit: number },
  logger: Logger,
): VersionList => {
  const { versionHistory, operationId, notesOnly, limit } = params
  const files = versionHistory.listOperationFiles({ operationId, notesOnly }, logger)
  logger.info("listed files of an operation", { operationId, total: files.length })
  return {
    kind: "operationFiles",
    operation: files.at(0)?.operation ?? null,
    files: files.slice(0, limit),
    total: files.length,
  }
}

const readRecentOperationList = (
  params: VersionLookupScope & { limit: number; maxPathsPerOperation: number },
  logger: Logger,
): VersionList => {
  const { versionHistory, limit, maxPathsPerOperation, notesOnly } = params
  const { operations, total } = versionHistory.listRecentOperations(
    { limit, maxPathsPerOperation, notesOnly },
    logger,
  )
  logger.info("listed operations", { total })
  return { kind: "recentOperations", operations, total }
}

/** What is listed follows from what the caller names:
 *  - a path: the file's changes, newest first, or only the one `operationId` made;
 *  - an operation alone: what it did to each file, in the order it was done;
 *  - neither: the vault's newest operations. */
export const listVersions = async (
  params: VersionLookupScope & {
    path?: string | undefined
    operationId?: string | undefined
    limit: number
    /** How many of its files each of the newest operations names. */
    maxPathsPerOperation: number
  },
  logger: Logger,
): Promise<VersionList> => {
  const { path, operationId } = params

  if (path) return readFileVersionList({ ...params, path, operationId }, logger)
  if (operationId) return readOperationFileList({ ...params, operationId }, logger)
  return readRecentOperationList(params, logger)
}
