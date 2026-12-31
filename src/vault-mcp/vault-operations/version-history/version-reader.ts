/** Reads version history the way a caller asks for it: by a path in the vault, by
 *  an operation, or the whole vault's newest operations first. */

import { assertPathHasExtension } from "../../../utils/assert-path-has-extension.js"
import type { Logger } from "../../../logger.js"
import { buildTextResult } from "../asset-text.js"
import type { AssetTextResult } from "../asset-text.js"
import { readVisibleStoredPath } from "../stored-path.js"
import { resolveSafePath } from "../vault-filesystem.js"
import type { Operation } from "./db/versions-store.js"
import { MAX_KEPT_FILE_MIB } from "./file-state.js"
import type { FileVersion, OperationSummary, VersionHistory } from "./version-history.js"

/** What every read of the history needs besides its own parameters. */
export type HistoryScope = Readonly<{
  versionHistory: VersionHistory
  vaultPath: string
  /** True when only notes are served (FILE_TOOLS_ENABLED=false). */
  notesOnly: boolean
}>

/** A file a caller asked for. `path` is vault-relative, in the spelling the vault
 *  stores, which is also the one history.db holds. */
type VersionedPath = Readonly<{ fullPath: string; path: string }>

/** Checks a caller's path as every read of the vault does. The file need not
 *  exist, because a deleted one has versions too. */
export const resolveVersionedPath = async (
  params: Pick<HistoryScope, "vaultPath" | "notesOnly"> & { path: string },
): Promise<VersionedPath> => {
  const fullPath = resolveSafePath(params.vaultPath, params.path)
  const storedPath = await readVisibleStoredPath({ vaultPath: params.vaultPath, fullPath })
  const path = storedPath.names.join("/")

  if (params.notesOnly) assertPathHasExtension(path, ".md")
  return { fullPath, path }
}

/** Finds what one operation did to a file. */
export const findVersion = (
  params: { versionHistory: VersionHistory; path: string; operationId: string },
  logger: Logger,
): FileVersion => {
  const { versionHistory, path, operationId } = params
  const versions = versionHistory.listVersions(path, logger)
  const version = versions.find(({ operation }) => operation.operationId === operationId)

  if (!version) {
    throw new Error(
      `no such version: operation "${operationId}" is not in the history of "${path}"`,
    )
  }
  return version
}

/** Reads the text a file had before an operation. */
export const readEarlierText = (
  params: { versionHistory: VersionHistory; version: FileVersion },
  logger: Logger,
): Buffer => {
  const { versionHistory, version } = params
  const { earlierText, path, operation } = version

  if (earlierText) return versionHistory.readText(earlierText.textId, logger)
  if (version.change === "created") {
    throw new Error(`no earlier text: operation "${operation.operationId}" created "${path}"`)
  }
  throw new Error(
    `no earlier text: "${path}" was an image, a PDF, another file that is not UTF-8 text, or larger than ${MAX_KEPT_FILE_MIB} MiB, and no version of those is kept`,
  )
}

/** Lists the newest changes in a file's history, or the one an operation made, and
 *  counts all that match. */
const listFileVersions = async (
  params: HistoryScope & { path: string; operationId?: string | undefined; limit: number },
  logger: Logger,
): Promise<Readonly<{ path: string; versions: FileVersion[]; total: number }>> => {
  const { versionHistory, operationId, limit } = params
  const { path } = await resolveVersionedPath(params)
  const allVersions = versionHistory.listVersions(path, logger)
  const versions = operationId
    ? allVersions.filter(({ operation }) => operation.operationId === operationId)
    : allVersions
  logger.info("listed versions of a file", { path, total: versions.length })
  return { path, versions: versions.slice(0, limit), total: versions.length }
}

const isNoteVersion = ({ path }: FileVersion): boolean => path.endsWith(".md")

/** Lists the files an operation changed, and counts all of them. An operation the
 *  history does not hold has none. */
const listOperationFiles = async (
  params: HistoryScope & { operationId: string; limit: number },
  logger: Logger,
): Promise<Readonly<{ operation: Operation | null; files: FileVersion[]; total: number }>> => {
  const { versionHistory, operationId, notesOnly, limit } = params
  const changedFiles = versionHistory.listOperationFiles(operationId, logger)
  const servedFiles = notesOnly ? changedFiles.filter(isNoteVersion) : changedFiles
  logger.info("listed files of an operation", { operationId, total: servedFiles.length })
  return {
    operation: servedFiles.at(0)?.operation ?? null,
    files: servedFiles.slice(0, limit),
    total: servedFiles.length,
  }
}

/** Lists the newest operations in the vault, and counts all of them. */
const listOperations = async (
  params: HistoryScope & { limit: number },
  logger: Logger,
): Promise<Readonly<{ operations: OperationSummary[]; total: number }>> => {
  const { versionHistory, limit, notesOnly } = params
  const result = versionHistory.listOperations({ limit, notesOnly }, logger)
  logger.info("listed operations", { total: result.total })
  return result
}

/** Reads the text a file had before an operation, whole or by lines. A byte that
 *  is not UTF-8 reads as a replacement character, as it does in a note. */
const readVersion = async (
  params: HistoryScope & {
    path: string
    operationId: string
    startLine?: number | undefined
    limit?: number | undefined
  },
  logger: Logger,
): Promise<AssetTextResult> => {
  const { versionHistory, operationId, startLine, limit } = params
  const { path } = await resolveVersionedPath(params)
  const version = findVersion({ versionHistory, path, operationId }, logger)
  const text = readEarlierText({ versionHistory, version }, logger).toString("utf8")
  logger.info("read version", { path, operationId })
  return buildTextResult({ text, path, startLine, limit })
}

export const versionReader = { listFileVersions, listOperationFiles, listOperations, readVersion }
