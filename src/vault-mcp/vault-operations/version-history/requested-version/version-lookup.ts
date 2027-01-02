/** Finds the version a caller names, by a path in the vault and an operation, and
 *  reads its text. */

import { assertPathHasExtension } from "../../../../utils/assert-path-has-extension.js"
import type { Logger } from "../../../../logger.js"
import { readVisibleStoredPath } from "../../stored-path.js"
import { resolveSafePath } from "../../vault-filesystem.js"
import { MAX_VERSIONED_FILE_MIB } from "../contract/version-history-contract.js"
import type { FileVersion, VersionHistory } from "../contract/version-history-contract.js"

/** What every lookup of versions needs besides its own parameters. */
export type VersionLookupScope = Readonly<{
  versionHistory: VersionHistory
  vaultPath: string
  /** True when only notes are served: with FILE_TOOLS_ENABLED=false, and for a
   *  restore also while vault_write_file is disabled. */
  notesOnly: boolean
}>

/** A file a caller asked for.
 *  - `fullPath` is absolute, in the caller's spelling.
 *  - `path` is vault-relative, in the spelling the vault stores, which is also the
 *    one history.db holds. */
type VersionedPath = Readonly<{ fullPath: string; path: string }>

/** Refuses a path outside the vault or with a hidden name, judged by the names its
 *  entries are stored under. A name that does not exist keeps the caller's
 *  spelling. The file need not exist, because a deleted one has versions too. */
const resolveVersionedPath = async (
  params: Pick<VersionLookupScope, "vaultPath" | "notesOnly"> & { path: string },
): Promise<VersionedPath> => {
  const fullPath = resolveSafePath(params.vaultPath, params.path)
  const storedPath = await readVisibleStoredPath({ vaultPath: params.vaultPath, fullPath })
  const path = storedPath.names.join("/")

  if (params.notesOnly) assertPathHasExtension(path, ".md")
  return { fullPath, path }
}

/** Finds what one operation did to a file. */
const getVersionOrThrow = (
  params: { versionHistory: VersionHistory; path: string; operationId: string },
  logger: Logger,
): FileVersion => {
  const { versionHistory, path, operationId } = params
  const versions = versionHistory.listFileVersions(path, logger)
  const version = versions.find(({ operation }) => operation.operationId === operationId)

  if (!version) {
    throw new Error(
      `no such version: operation "${operationId}" is not in the history of "${path}"`,
    )
  }
  return version
}

const readVersionText = (
  params: { versionHistory: VersionHistory; version: FileVersion },
  logger: Logger,
): Buffer => {
  const { versionHistory, version } = params
  const { earlierText, path, operation } = version

  if (earlierText) return versionHistory.readEarlierText(earlierText.textId, logger)
  if (version.changeKind === "created") {
    throw new Error(`no earlier text: operation "${operation.operationId}" created "${path}"`)
  }
  throw new Error(
    `no earlier text: "${path}" was an image, a PDF, another file that is not UTF-8 text, or larger than ${MAX_VERSIONED_FILE_MIB} MiB, and no version of those is kept`,
  )
}

export const versionLookup = { resolveVersionedPath, getVersionOrThrow, readVersionText }
