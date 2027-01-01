/** Reads the text a file had before an operation. */

import type { Logger } from "../../../logger.js"
import { buildTextResult } from "../asset-text.js"
import type { AssetTextResult } from "../asset-text.js"
import {
  getVersionOrThrow,
  readVersionText,
  resolveVersionedPath,
} from "./lookup/version-lookup.js"
import type { VersionOperationScope } from "./lookup/version-lookup.js"

/** Reads the whole text, or a window of its lines. A byte that is not UTF-8 reads
 *  as a replacement character, as it does in a note. */
export const readVersion = async (
  params: VersionOperationScope & {
    path: string
    operationId: string
    startLine?: number | undefined
    limit?: number | undefined
  },
  logger: Logger,
): Promise<AssetTextResult> => {
  const { versionHistory, operationId, startLine, limit } = params
  const { path } = await resolveVersionedPath(params)
  const version = getVersionOrThrow({ versionHistory, path, operationId }, logger)
  const text = readVersionText({ versionHistory, version }, logger).toString("utf8")
  logger.info("read version", { path, operationId })
  return buildTextResult({ text, path, startLine, limit })
}
