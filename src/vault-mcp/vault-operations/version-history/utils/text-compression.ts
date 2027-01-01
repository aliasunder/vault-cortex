/** Compresses a text with zstd, either whole or as its difference to another
 *  text. A small edit to a large note then takes a few kilobytes at most. */

import { constants, zstdCompressSync, zstdDecompressSync } from "node:zlib"

/** zstd's settings for a difference, which it makes by using the other text as
 *  its dictionary
 *  (https://github.com/facebook/zstd/wiki/Zstandard-as-a-patching-engine).
 *  - The default tables index only the last megabyte or so of a dictionary, so
 *    a small edit to a larger text came out at a tenth of that text. Tables of
 *    2^20 entries index about 8 MB.
 *  - The window of 2^23 bytes lets a match reach back that far. In a larger note,
 *    part of the text finds no match, and earlier-text-storage.ts stores the text
 *    whole once the difference passes its limit. */
const DIFFERENCE_COMPRESSION_PARAMS = {
  [constants.ZSTD_c_windowLog]: 23,
  [constants.ZSTD_c_hashLog]: 20,
  [constants.ZSTD_c_chainLog]: 20,
}

export const compressWhole = (text: Uint8Array): Buffer => zstdCompressSync(text)

export const decompressWhole = (compressedText: Uint8Array): Buffer => {
  return zstdDecompressSync(compressedText)
}

export const compressDifference = (params: { text: Uint8Array; baseText: Uint8Array }): Buffer => {
  return zstdCompressSync(params.text, {
    dictionary: params.baseText,
    params: DIFFERENCE_COMPRESSION_PARAMS,
  })
}

/** Needs the same base text that made the difference. */
export const decompressDifference = (params: {
  difference: Uint8Array
  baseText: Uint8Array
}): Buffer => {
  return zstdDecompressSync(params.difference, { dictionary: params.baseText })
}
