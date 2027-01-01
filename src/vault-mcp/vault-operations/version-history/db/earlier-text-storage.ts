/** Stores and reads the earlier texts, each whole or as its difference to a whole
 *  text of the same path.
 *  - A difference takes far less room for a large note that changes often: a small
 *    edit then takes a few kilobytes at most.
 *  - Mercurial's revlog mixes the two in the same way
 *    (https://www.mercurial-scm.org/wiki/Revlog), but takes each difference to
 *    the version before. Here each is to a whole text, so removing one text never
 *    rewrites another. */

import { constants, zstdCompressSync, zstdDecompressSync } from "node:zlib"
import { DateTime } from "luxon"
import { describeError } from "../../../../utils/describe-error.js"
import type { Logger } from "../../../../logger.js"
import type { VersionsStore } from "./versions-store.js"

/** How long a whole text serves as the base of later ones.
 *  - A base outlives its own operation while a difference needs it.
 *  - So this is also how much longer than the retention time a text can stay. */
const BASE_TEXT_LIFETIME = { hours: 24 }

/** A text whose difference is larger than this part of it is stored whole.
 *  - Each later difference to the same base would be about as large.
 *  - Four of them would take more room than a new base, which compresses to about
 *    a third of the text. */
const MAX_DIFFERENCE_SHARE = 0.1

/** zstd's settings for a difference.
 *  - zstd makes it by using the base text as its dictionary
 *    (https://github.com/facebook/zstd/wiki/Zstandard-as-a-patching-engine).
 *  - zstd's default tables index only the last megabyte or so of a dictionary.
 *    Tables of 2^20 entries index about 8 MB, so a small edit to a text of
 *    several megabytes stays a small difference.
 *  - The window of 2^23 bytes lets a match reach back that far. In a larger note,
 *    part of the text finds no match, and the note is stored whole once the
 *    difference passes MAX_DIFFERENCE_SHARE. */
const DIFFERENCE_COMPRESSION_PARAMS = {
  [constants.ZSTD_c_windowLog]: 23,
  [constants.ZSTD_c_hashLog]: 20,
  [constants.ZSTD_c_chainLog]: 20,
}

type EarlierTextToStore = Readonly<{
  store: VersionsStore
  /** The path the text was at. */
  path: string
  bytes: Uint8Array
  /** Epoch milliseconds. */
  now: number
}>

const compressWholeText = (text: Uint8Array): Buffer => zstdCompressSync(text)

const decompressWholeText = (compressedText: Uint8Array): Buffer => {
  return zstdDecompressSync(compressedText)
}

const compressAsDifference = (params: { text: Uint8Array; baseText: Uint8Array }): Buffer => {
  return zstdCompressSync(params.text, {
    dictionary: params.baseText,
    params: DIFFERENCE_COMPRESSION_PARAMS,
  })
}

/** Needs the same base text that made the difference. */
const rebuildTextFromDifference = (params: {
  difference: Uint8Array
  baseText: Uint8Array
}): Buffer => {
  return zstdDecompressSync(params.difference, { dictionary: params.baseText })
}

/** Returns null when the text has to be stored whole:
 *  - no whole text of the path is recent enough;
 *  - the two texts have little in common;
 *  - the whole one cannot be used as a base. */
const buildDifferenceOrNull = (
  { store, path, bytes, now }: EarlierTextToStore,
  logger: Logger,
): { baseId: number; data: Buffer } | null => {
  const keptSince = DateTime.fromMillis(now).minus(BASE_TEXT_LIFETIME).toMillis()
  const base = store.findNewestWholeText({ path, keptSince })

  if (!base) return null

  /** Runs one step that needs the base, and returns null when the step fails. */
  const runBaseStepOrNull = (step: () => Buffer): Buffer | null => {
    try {
      return step()
    } catch (error) {
      logger.warn("a kept text could not serve as a base, so the next one is stored whole", {
        path,
        error: describeError(error),
      })
      return null
    }
  }

  const baseText = runBaseStepOrNull(() => decompressWholeText(base.data))

  if (!baseText) return null
  const data = runBaseStepOrNull(() => compressAsDifference({ text: bytes, baseText }))

  if (!data) return null
  const savesRoom = data.length <= bytes.length * MAX_DIFFERENCE_SHARE
  return savesRoom ? { baseId: base.textId, data } : null
}

const storeEarlierText = (textToStore: EarlierTextToStore, logger: Logger): { textId: number } => {
  const { store, bytes, now } = textToStore
  const difference = buildDifferenceOrNull(textToStore, logger)
  const textId = store.addText({
    baseId: difference?.baseId ?? null,
    keptAt: now,
    byteLength: bytes.length,
    data: difference?.data ?? compressWholeText(bytes),
  })
  return { textId }
}

const readEarlierText = (store: VersionsStore, textId: number): Buffer => {
  const storedText = store.findStoredText(textId)

  if (!storedText) throw new Error("the earlier text is no longer kept")
  if (storedText.baseId === null) return decompressWholeText(storedText.data)
  if (!storedText.baseData) {
    throw new Error("the earlier text cannot be read, because the text it differs from is missing")
  }
  return rebuildTextFromDifference({
    difference: storedText.data,
    baseText: decompressWholeText(storedText.baseData),
  })
}

export const earlierTextStorage = { storeEarlierText, readEarlierText }
