/** Stores and reads the earlier texts. A text is stored whole, or as its
 *  difference to a whole text of the same path, which takes far less room for a
 *  large note that changes often. Mercurial's revlog mixes the two in the same
 *  way (https://www.mercurial-scm.org/wiki/Revlog), but takes each difference to
 *  the version before; here each is to a whole text, so removing one text never
 *  rewrites another. */

import { DateTime } from "luxon"
import { describeError } from "../../../../utils/describe-error.js"
import type { Logger } from "../../../../logger.js"
import type { VersionsStore } from "./versions-store.js"
import {
  compressDifference,
  compressWhole,
  decompressDifference,
  decompressWhole,
} from "../utils/text-compression.js"

/** How long a whole text serves as the base of later ones. A base outlives its
 *  own operation while a difference needs it, so this is also how much longer
 *  than the retention time a text can stay. */
const BASE_TEXT_LIFETIME = { hours: 24 }

/** A text whose difference is larger than this part of it is stored whole
 *  instead. Each later difference to the same base would be about as large, so
 *  four of them would take more room than a new base, which compresses to about a
 *  third of the text. */
const MAX_DIFFERENCE_SHARE = 0.1

type EarlierTextToStore = Readonly<{
  store: VersionsStore
  /** The path the text was at. */
  path: string
  bytes: Uint8Array
  /** Epoch milliseconds. */
  now: number
}>

/** Returns null when the text has to be stored whole: no whole text of the path
 *  is recent enough, the two have little in common, or the whole one cannot be
 *  read. */
const compressAsDifferenceOrNull = (
  { store, path, bytes, now }: EarlierTextToStore,
  logger: Logger,
): { baseId: number; data: Buffer } | null => {
  const keptSince = DateTime.fromMillis(now).minus(BASE_TEXT_LIFETIME).toMillis()
  const base = store.findNewestWholeText({ path, keptSince })

  if (!base) return null
  try {
    const baseText = decompressWhole(base.data)
    const data = compressDifference({ text: bytes, baseText })
    return data.length <= bytes.length * MAX_DIFFERENCE_SHARE ? { baseId: base.textId, data } : null
  } catch (error) {
    logger.warn("a kept text could not serve as a base, so the next one is stored whole", {
      path,
      error: describeError(error),
    })
    return null
  }
}

const storeEarlierText = (textToStore: EarlierTextToStore, logger: Logger): { textId: number } => {
  const { store, bytes, now } = textToStore
  const difference = compressAsDifferenceOrNull(textToStore, logger)
  const textId = store.addText({
    baseId: difference?.baseId ?? null,
    keptAt: now,
    byteLength: bytes.length,
    data: difference?.data ?? compressWhole(bytes),
  })
  return { textId }
}

const readEarlierText = (store: VersionsStore, textId: number): Buffer => {
  const storedText = store.findStoredText(textId)

  if (!storedText) throw new Error("the earlier text is no longer kept")
  if (storedText.baseId === null) return decompressWhole(storedText.data)
  if (!storedText.baseData) {
    throw new Error("the earlier text cannot be read, because the text it differs from is missing")
  }
  return decompressDifference({
    difference: storedText.data,
    baseText: decompressWhole(storedText.baseData),
  })
}

export const earlierTextStorage = { storeEarlierText, readEarlierText }
