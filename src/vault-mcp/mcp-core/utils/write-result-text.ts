/** The text a client reads after a write: what was written, then any sentences
 *  about it, such as the advisories for a new name. The write tools and
 *  PUT /upload share it. */

import type { AssetWriteResult } from "../../vault-operations/asset-operations.js"

/** A confirmation, passed without its full stop, and any sentences the result
 *  adds after it. */
export const appendSentences = (confirmation: string, sentences: readonly string[]): string => {
  if (sentences.length === 0) return confirmation
  return `${confirmation}. ${sentences.join(" ")}`
}

const describeWrittenAsset = (path: string, writeResult: AssetWriteResult): string => {
  switch (writeResult.kind) {
    case "text":
      return `Wrote ${path}`
    case "binary":
      return `Wrote ${path} (${writeResult.bytes} bytes, SHA-256 ${writeResult.sha256})`
  }
}

/** The confirmation of a written file. For an image or PDF it adds the size
 *  and SHA-256, which the caller compares with the file it sent. */
export const formatAssetWriteResult = (path: string, writeResult: AssetWriteResult): string => {
  return appendSentences(describeWrittenAsset(path, writeResult), writeResult.advisories)
}
