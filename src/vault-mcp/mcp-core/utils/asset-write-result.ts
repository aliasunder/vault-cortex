/** The answer to a successful file write, shared by vault_write_file and the
 *  upload route so a tool call and an upload report a write alike. */

import type { AssetWriteResult } from "../../vault-operations/asset-operations.js"

/** The size and SHA-256 of an image or PDF let the caller check its bytes. */
export const formatAssetWriteResult = (params: {
  path: string
  writeResult: AssetWriteResult
}): string => {
  const { path, writeResult } = params

  switch (writeResult.kind) {
    case "text":
      return `Wrote ${path}`
    case "binary":
      return `Wrote ${path} (${writeResult.bytes} bytes, SHA-256 ${writeResult.sha256})`
  }
}
