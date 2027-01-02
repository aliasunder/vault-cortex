/** Reads the text a file had before an operation. */

import type { Logger } from "../../../logger.js"
import { buildTextResult } from "../asset-text.js"
import type { AssetTextResult } from "../asset-text.js"
import { versionLookup } from "./requested-version/version-lookup.js"
import type { VersionLookupScope } from "./requested-version/version-lookup.js"

/** Reads the whole text, or a window of its lines. A byte that is not UTF-8 reads
 *  as a replacement character, as it does in a note. */
export const readVersion = async (
  params: VersionLookupScope & {
    path: string
    operationId: string
    startLine?: number | undefined
    limit?: number | undefined
  },
  logger: Logger,
): Promise<AssetTextResult> => {
  const { versionHistory, operationId, startLine, limit } = params
  const { path } = await versionLookup.resolveVersionedPath(params)
  const version = versionLookup.getVersionOrThrow({ versionHistory, path, operationId }, logger)
  const text = versionLookup.readVersionText({ versionHistory, version }, logger).toString("utf8")
  logger.info("read version", { path, operationId })
  return buildTextResult({ text, path, startLine, limit })
}
