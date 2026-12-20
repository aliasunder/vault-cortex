import sharp from "sharp"
import type { Metadata, OutputInfo } from "sharp"

/**
 * Fits an image into a byte budget by downscaling and recompressing —
 * deterministic and provably terminating. Model-facing image transports cap
 * response sizes well below typical photo sizes, so oversized images must be
 * shrunk server-side; this module owns that policy for any caller.
 *
 * Strategy, in order:
 * 1. Pass through untouched when the original already fits the budget, needs
 *    no downscale, and is in a model-supported format — no quality loss.
 * 2. Auto-orient (EXIF), resize the long edge to ≤1568px (models downscale
 *    beyond that anyway), and walk a fixed quality ladder — JPEG for opaque
 *    images, WebP for images with alpha (PNG has no quality knob, so it
 *    cannot hit a byte budget reliably).
 * 3. If the ladder floor still exceeds the budget, shrink dimensions by
 *    sqrt(budget/actual) per step (clamped so each step is a real reduction)
 *    at mid-ladder quality, down to a 64px floor.
 *
 * Throws when the attempt cap is reached without fitting — callers surface
 * that as a structured error rather than silently sending an oversized image.
 * `failOn: "none"` tolerates slightly-corrupt files. Sharp's default
 * limitInputPixels (~268 megapixels) refuses larger images, but a smaller one
 * can still need gigabytes to decode, so the server runs this only in a child
 * process with memory and time limits. limitSharpMemoryUse and
 * allowOnlyModelFormatLoaders set the sharp options such a process needs
 * before it runs the fit.
 */

/** Models downscale images beyond ~1568px on the long edge anyway, so pixels
 *  past this are bytes spent on detail the model never sees. */
const MAX_LONG_EDGE_PX = 1568

/** Dimension floor for the descent — below this an image stops being legible,
 *  so the fit gives up (throws) rather than delivering unreadable thumbnails. */
const MIN_LONG_EDGE_PX = 64

/** Fixed quality descent, tried in order at full dimensions: 75 is near
 *  visually lossless, 30 the legibility floor. A fixed ladder (vs adaptive
 *  search) keeps output deterministic for identical inputs. */
const QUALITY_LADDER = [75, 60, 45, 30]

/** Quality used once dimension-shrinking takes over from the ladder — the
 *  ladder's midpoint, since dimensions are now doing the size work and the
 *  floor qualities would degrade legibility for little gain. */
const MID_LADDER_QUALITY = 45

/** Hard bound on total encodes so termination is provable: the full ladder
 *  plus a handful of dimension-shrink attempts, after which the image is
 *  reported unfittable. */
const MAX_ENCODE_ATTEMPTS = 8

/** Formats the Claude API accepts as image input, keyed by sharp's format name,
 *  each with its MIME type and the libvips loader that decodes it. Anything else
 *  must be re-encoded even when it fits the budget. */
const MODEL_FORMATS = new Map<string, Readonly<{ mimeType: string; loader: string }>>([
  ["jpeg", { mimeType: "image/jpeg", loader: "VipsForeignLoadJpegBuffer" }],
  ["png", { mimeType: "image/png", loader: "VipsForeignLoadPngBuffer" }],
  ["gif", { mimeType: "image/gif", loader: "VipsForeignLoadNsgifBuffer" }],
  ["webp", { mimeType: "image/webp", loader: "VipsForeignLoadWebpBuffer" }],
])

export type FittedImage = Readonly<{
  data: Buffer
  mimeType: string
  width: number
  height: number
  originalWidth: number
  originalHeight: number
  /** False when the original bytes passed through untouched. */
  recompressed: boolean
}>

/** One resize+encode pass; the encoder is WebP when alpha must survive
 *  (JPEG would flatten it), JPEG otherwise. */
const encodeAttempt = async (params: {
  buffer: Buffer
  longEdgePx: number
  quality: number
  keepAlpha: boolean
}): Promise<{ data: Buffer; info: OutputInfo }> => {
  const resized = sharp(params.buffer, { failOn: "none" }).autoOrient().resize({
    width: params.longEdgePx,
    height: params.longEdgePx,
    fit: "inside",
    withoutEnlargement: true,
  })
  const encoded = params.keepAlpha
    ? resized.webp({ quality: params.quality })
    : resized.jpeg({ quality: params.quality, mozjpeg: true })
  return encoded.toBuffer({ resolveWithObject: true })
}

/**
 * Sets sharp's process-wide options for a process with a memory limit:
 * - no libvips operation cache, which otherwise keeps a progressive JPEG's whole decode alive
 *   across the fit's encode attempts;
 * - a single libvips thread per image; sharp defaults to one on glibc but raises it to the CPU
 *   count when `MALLOC_ARENA_MAX` is set, which a memory-limited process sets.
 */
export const limitSharpMemoryUse = (): void => {
  sharp.cache(false)
  sharp.concurrency(1)
}

/**
 * Lets sharp decode only the formats a model accepts. sharp picks its loader from the bytes, not
 * the file name, so without this an image named .png can reach libvips' SVG, TIFF or HEIF
 * loaders, and the native parsers behind them.
 */
export const allowOnlyModelFormatLoaders = (): void => {
  sharp.block({ operation: ["VipsForeignLoad"] })
  sharp.unblock({ operation: [...MODEL_FORMATS.values()].map(({ loader }) => loader) })
}

/** One message for every image sharp cannot read the size and format of. */
const UNDECODABLE_IMAGE_MESSAGE =
  "could not decode image (the file is empty, damaged, not a JPEG, PNG, GIF or WebP image, or over about 268 million pixels)"

/** The decoder's own message names its internals and can repeat over several
 *  lines, so a failure is rethrown as one sentence, with the decoder's error
 *  as the cause. */
const readImageMetadata = async (buffer: Buffer): Promise<Metadata> => {
  try {
    return await sharp(buffer, { failOn: "none" }).metadata()
  } catch (error) {
    throw new Error(UNDECODABLE_IMAGE_MESSAGE, { cause: error })
  }
}

/**
 * Downscales/recompresses `buffer` until its encoded size is ≤ `budgetBytes`.
 * Returns the fitted image with its final and original dimensions, or throws
 * when the image cannot be decoded or cannot be fitted within the attempt cap.
 */
export const fitImageToByteBudget = async (params: {
  buffer: Buffer
  budgetBytes: number
}): Promise<FittedImage> => {
  const metadata = await readImageMetadata(params.buffer)
  const { width, height, format } = metadata

  if (!width || !height || !format) {
    throw new Error(UNDECODABLE_IMAGE_MESSAGE)
  }

  const longEdge = Math.max(width, height)
  const passthroughMime = MODEL_FORMATS.get(format)?.mimeType
  const fitsAsIs = params.buffer.length <= params.budgetBytes && longEdge <= MAX_LONG_EDGE_PX

  if (fitsAsIs && passthroughMime) {
    return {
      data: params.buffer,
      mimeType: passthroughMime,
      width,
      height,
      originalWidth: width,
      originalHeight: height,
      recompressed: false,
    }
  }

  const keepAlpha = Boolean(metadata.hasAlpha)
  // Mutable descent state: each attempt either succeeds (returns) or tightens
  // quality/dimensions for the next — inherently sequential.
  let longEdgePx = Math.min(longEdge, MAX_LONG_EDGE_PX)
  let attemptCount = 0
  let qualityLadderIndex = 0
  let lastEncodedBytes = params.buffer.length

  while (attemptCount < MAX_ENCODE_ATTEMPTS) {
    // The quality this attempt encodes at: the next ladder rung while the
    // ladder descends, mid-ladder once dimension-shrinking takes over.
    const attemptQuality = QUALITY_LADDER[qualityLadderIndex] ?? MID_LADDER_QUALITY
    const { data, info } = await encodeAttempt({
      buffer: params.buffer,
      longEdgePx,
      quality: attemptQuality,
      keepAlpha,
    })
    attemptCount += 1
    lastEncodedBytes = info.size
    if (info.size <= params.budgetBytes) {
      return {
        data,
        mimeType: keepAlpha ? "image/webp" : "image/jpeg",
        width: info.width,
        height: info.height,
        originalWidth: width,
        originalHeight: height,
        recompressed: true,
      }
    }
    if (qualityLadderIndex < QUALITY_LADDER.length - 1) {
      qualityLadderIndex += 1
      continue
    }
    // Ladder floor still over budget — shrink dimensions. sqrt because encoded
    // size scales roughly with pixel area; the 0.7 clamp guarantees each step
    // is a real reduction even when the overshoot is marginal. Descent clamps
    // to the 64px floor and encodes there before giving up — breaking only
    // when no further reduction is possible.
    const areaScale = Math.sqrt(params.budgetBytes / lastEncodedBytes)
    const nextLongEdgePx = Math.max(
      MIN_LONG_EDGE_PX,
      Math.floor(longEdgePx * Math.min(areaScale, 0.7)),
    )

    if (nextLongEdgePx >= longEdgePx) break

    // Past the last rung, so later attempts fall back to mid-ladder quality.
    qualityLadderIndex = QUALITY_LADDER.length
    longEdgePx = nextLongEdgePx
  }

  throw new Error(
    `image cannot be fitted into ${params.budgetBytes} bytes ` +
      `(last attempt was ${lastEncodedBytes} bytes after ${attemptCount} attempts)`,
  )
}
