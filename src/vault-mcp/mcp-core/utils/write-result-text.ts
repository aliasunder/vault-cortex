/** The text a client reads after a write, which the file write tool and
 *  PUT /upload both answer with. */

import type { AssetWriteResult } from "../../vault-operations/asset-operations.js"

/** The confirmation of a written file. For an image or PDF it adds the size
 *  and SHA-256, which the caller compares with the file it sent. */
export const formatAssetWriteResult = (path: string, writeResult: AssetWriteResult): string => {
  switch (writeResult.kind) {
    case "text":
      return `Wrote ${path}`
    case "binary":
      return `Wrote ${path} (${writeResult.bytes} bytes, SHA-256 ${writeResult.sha256})`
  }
}
