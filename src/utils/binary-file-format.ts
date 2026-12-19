/** The binary file formats a byte check recognizes. */
export type BinaryFileFormat = "png" | "jpeg" | "gif" | "webp" | "pdf"

/** Each format's name as people write it, for messages. */
export const BINARY_FILE_FORMAT_NAMES: Readonly<Record<BinaryFileFormat, string>> = {
  png: "PNG",
  jpeg: "JPEG",
  gif: "GIF",
  webp: "WebP",
  pdf: "PDF",
}

/** Whether a file reaches the end its own format declares:
 *  - `complete`: the walk reached the format's end marker;
 *  - `cut-short`: the bytes stop before it;
 *  - `malformed`: a byte stands where the format allows none, so the file is
 *    not that format past its signature. */
export type BinaryFileCompleteness = "complete" | "cut-short" | "malformed"

const asciiEncoder = new TextEncoder()

const PNG_SIGNATURE = [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]
const JPEG_SIGNATURE = [0xff, 0xd8, 0xff]
const GIF87_SIGNATURE = [...asciiEncoder.encode("GIF87a")]
const GIF89_SIGNATURE = [...asciiEncoder.encode("GIF89a")]
const RIFF_SIGNATURE = [...asciiEncoder.encode("RIFF")]
const WEBP_FORM_TYPE = [...asciiEncoder.encode("WEBP")]
const PDF_HEADER = asciiEncoder.encode("%PDF-")
const PDF_END_MARKER = [...asciiEncoder.encode("%%EOF")]

// Readers accept bytes before a PDF's header as long as it starts within the
// first 1,024 bytes (Adobe's PDF Reference 1.7, Appendix H), and some
// producers write a few there.
const PDF_HEADER_SEARCH_BYTES = 1_024

/** Whether `expected` sits at `offset`; false when any of it falls outside the
 *  bytes, a negative offset included. */
const hasBytesAt = (params: {
  bytes: Uint8Array
  offset: number
  expected: readonly number[]
}): boolean => {
  return params.expected.every((byte, index) => params.bytes[params.offset + index] === byte)
}

/** Detects which of the five formats the bytes are from their leading bytes,
 *  or undefined when they are none of them. */
export const detectBinaryFileFormat = (bytes: Uint8Array): BinaryFileFormat | undefined => {
  if (hasBytesAt({ bytes, offset: 0, expected: PNG_SIGNATURE })) return "png"
  if (hasBytesAt({ bytes, offset: 0, expected: JPEG_SIGNATURE })) return "jpeg"

  const isGif =
    hasBytesAt({ bytes, offset: 0, expected: GIF87_SIGNATURE }) ||
    hasBytesAt({ bytes, offset: 0, expected: GIF89_SIGNATURE })

  if (isGif) return "gif"

  const isWebp =
    hasBytesAt({ bytes, offset: 0, expected: RIFF_SIGNATURE }) &&
    hasBytesAt({ bytes, offset: 8, expected: WEBP_FORM_TYPE })

  if (isWebp) return "webp"

  const pdfHeaderSearchWindow = Buffer.from(bytes.subarray(0, PDF_HEADER_SEARCH_BYTES))

  if (pdfHeaderSearchWindow.includes(PDF_HEADER)) return "pdf"
  return undefined
}

const dataViewOf = (bytes: Uint8Array): DataView => {
  return new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength)
}

// A PNG chunk is a 4-byte length, a 4-byte type, the data and a 4-byte CRC.
const PNG_CHUNK_LENGTH_BYTES = 4
const PNG_CHUNK_HEADER_BYTES = 8
const PNG_CHUNK_OVERHEAD_BYTES = 12
const PNG_END_CHUNK_TYPE = [...asciiEncoder.encode("IEND")]

/** Walks a PNG's chunks to IEND. Bytes after IEND are allowed. */
const getPngCompleteness = (bytes: Uint8Array): Exclude<BinaryFileCompleteness, "malformed"> => {
  const view = dataViewOf(bytes)
  // The walk's position, which moves one chunk per pass
  let chunkOffset = PNG_SIGNATURE.length

  while (chunkOffset + PNG_CHUNK_HEADER_BYTES <= bytes.byteLength) {
    const chunkEnd = chunkOffset + PNG_CHUNK_OVERHEAD_BYTES + view.getUint32(chunkOffset)
    const chunkTypeOffset = chunkOffset + PNG_CHUNK_LENGTH_BYTES

    if (chunkEnd > bytes.byteLength) return "cut-short"
    if (hasBytesAt({ bytes, offset: chunkTypeOffset, expected: PNG_END_CHUNK_TYPE })) {
      return "complete"
    }
    chunkOffset = chunkEnd
  }
  return "cut-short"
}

const JPEG_MARKER_PREFIX = 0xff
const JPEG_STUFFED_ZERO = 0x00
const JPEG_START_OF_SCAN = 0xda
const JPEG_END_OF_IMAGE = 0xd9
const JPEG_START_OF_IMAGE = 0xd8
const JPEG_RESTART_0 = 0xd0
const JPEG_RESTART_7 = 0xd7
const JPEG_TEM = 0x01
const JPEG_LENGTH_FIELD_BYTES = 2

/** Markers that carry no length field: restart markers RST0–RST7, TEM and SOI. */
const isStandaloneJpegMarker = (marker: number): boolean => {
  const isRestartMarker = marker >= JPEG_RESTART_0 && marker <= JPEG_RESTART_7

  return isRestartMarker || marker === JPEG_TEM || marker === JPEG_START_OF_IMAGE
}

/** Returns the offset of the 0xFF that starts the marker ending a scan's
 *  entropy-coded data, or -1 when the bytes end first. Inside the data a 0xFF
 *  is followed by a stuffed zero, a restart marker or more 0xFF fill bytes,
 *  none of which ends the scan. */
const findJpegScanEnd = (bytes: Uint8Array, dataOffset: number): number => {
  // Where the next search for 0xFF starts
  let searchOffset = dataOffset

  while (searchOffset < bytes.byteLength) {
    const prefixOffset = bytes.indexOf(JPEG_MARKER_PREFIX, searchOffset)

    if (prefixOffset === -1) return -1

    const nextByte = bytes[prefixOffset + 1]

    if (nextByte === undefined) return -1

    const continuesScan =
      nextByte === JPEG_STUFFED_ZERO ||
      nextByte === JPEG_MARKER_PREFIX ||
      isStandaloneJpegMarker(nextByte)

    if (!continuesScan) return prefixOffset
    // After a fill byte the next 0xFF may start the ending marker, so the search
    // resumes on it; any other pair is skipped whole
    searchOffset = nextByte === JPEG_MARKER_PREFIX ? prefixOffset + 1 : prefixOffset + 2
  }
  return -1
}

/** Returns the offset of the marker byte after the 0xFF at `prefixOffset`,
 *  past any further 0xFF fill bytes, or -1 when the bytes end first. */
const findJpegMarkerByte = (bytes: Uint8Array, prefixOffset: number): number => {
  for (let offset = prefixOffset + 1; offset < bytes.byteLength; offset += 1) {
    if (bytes[offset] !== JPEG_MARKER_PREFIX) return offset
  }
  return -1
}

/**
 * Walks a JPEG's segments to its end-of-image marker. Bytes after it are
 * allowed, because phones append motion video and gain maps there.
 * - Between segments, a byte other than 0xFF is skipped to the next 0xFF, as
 *   libjpeg does with a warning.
 * - After a start-of-scan segment, the entropy-coded data runs to the next
 *   marker (findJpegScanEnd), so a progressive file's many scans are walked.
 */
const getJpegCompleteness = (bytes: Uint8Array): BinaryFileCompleteness => {
  const view = dataViewOf(bytes)
  // Where the next marker search starts: past the start-of-image marker, then
  // past one segment or scan per pass
  let markerSearchOffset = 2

  while (markerSearchOffset < bytes.byteLength) {
    const prefixOffset = bytes.indexOf(JPEG_MARKER_PREFIX, markerSearchOffset)

    if (prefixOffset === -1) return "cut-short"

    const markerOffset = findJpegMarkerByte(bytes, prefixOffset)

    if (markerOffset === -1) return "cut-short"

    const marker = view.getUint8(markerOffset)

    if (marker === JPEG_END_OF_IMAGE) return "complete"
    if (marker === JPEG_STUFFED_ZERO || isStandaloneJpegMarker(marker)) {
      markerSearchOffset = markerOffset + 1
      continue
    }

    const lengthOffset = markerOffset + 1

    if (lengthOffset + JPEG_LENGTH_FIELD_BYTES > bytes.byteLength) return "cut-short"

    // The length counts its own two bytes, so less than 2 is no segment at all
    const segmentLength = view.getUint16(lengthOffset)

    if (segmentLength < JPEG_LENGTH_FIELD_BYTES) return "malformed"

    const segmentEnd = lengthOffset + segmentLength

    if (segmentEnd > bytes.byteLength) return "cut-short"
    if (marker !== JPEG_START_OF_SCAN) {
      markerSearchOffset = segmentEnd
      continue
    }

    const scanEnd = findJpegScanEnd(bytes, segmentEnd)

    if (scanEnd === -1) return "cut-short"
    markerSearchOffset = scanEnd
  }
  return "cut-short"
}

// The 6-byte header and the 7-byte logical screen descriptor, whose fifth byte
// (offset 10) packs the global color table's flag and size.
const GIF_HEADER_AND_SCREEN_DESCRIPTOR_BYTES = 13
const GIF_SCREEN_PACKED_FIELDS_OFFSET = 10
const GIF_EXTENSION_INTRODUCER = 0x21
const GIF_IMAGE_SEPARATOR = 0x2c
const GIF_TRAILER = 0x3b
// An image descriptor is the separator plus 9 bytes, the last of them packed.
const GIF_IMAGE_DESCRIPTOR_BYTES = 10
const GIF_COLOR_TABLE_FLAG = 0x80

/** The size in bytes of the color table a packed-fields byte declares: none
 *  without the flag, otherwise 3 × 2^(n+1) for the low three bits n. */
const getGifColorTableBytes = (packedFields: number): number => {
  if ((packedFields & GIF_COLOR_TABLE_FLAG) === 0) return 0
  return 3 * 2 ** ((packedFields & 0x07) + 1)
}

/** Returns the offset after a run of data sub-blocks (each a length byte and
 *  that many bytes, ended by a zero length), or -1 when the bytes end first. */
const skipGifSubBlocks = (bytes: Uint8Array, firstBlockOffset: number): number => {
  const view = dataViewOf(bytes)
  // Moves one sub-block per pass
  let blockOffset = firstBlockOffset

  while (blockOffset < bytes.byteLength) {
    const blockSize = view.getUint8(blockOffset)

    if (blockSize === 0) return blockOffset + 1
    blockOffset += 1 + blockSize
  }
  return -1
}

/** Returns the offset after the extension or image block at `blockOffset`, or
 *  -1 when the bytes end first. */
const skipGifBlock = (params: {
  bytes: Uint8Array
  blockOffset: number
  introducer: typeof GIF_EXTENSION_INTRODUCER | typeof GIF_IMAGE_SEPARATOR
}): number => {
  const { bytes, blockOffset } = params

  if (params.introducer === GIF_EXTENSION_INTRODUCER) {
    // The introducer and the extension's label, then its sub-blocks
    return skipGifSubBlocks(bytes, blockOffset + 2)
  }

  const packedFieldsOffset = blockOffset + GIF_IMAGE_DESCRIPTOR_BYTES - 1

  if (packedFieldsOffset >= bytes.byteLength) return -1

  const packedFields = dataViewOf(bytes).getUint8(packedFieldsOffset)
  // The local color table, then one byte of minimum LZW code size
  const imageDataOffset =
    blockOffset + GIF_IMAGE_DESCRIPTOR_BYTES + getGifColorTableBytes(packedFields) + 1

  return skipGifSubBlocks(bytes, imageDataOffset)
}

/** Walks a GIF's extension and image blocks to its trailer, so a GIF cut after
 *  its first frame is caught, which decoding the first frame would miss. */
const getGifCompleteness = (bytes: Uint8Array): BinaryFileCompleteness => {
  if (bytes.byteLength < GIF_HEADER_AND_SCREEN_DESCRIPTOR_BYTES) return "cut-short"

  const view = dataViewOf(bytes)
  const screenPackedFields = view.getUint8(GIF_SCREEN_PACKED_FIELDS_OFFSET)
  // Moves one block per pass
  let blockOffset =
    GIF_HEADER_AND_SCREEN_DESCRIPTOR_BYTES + getGifColorTableBytes(screenPackedFields)

  while (blockOffset < bytes.byteLength) {
    const introducer = view.getUint8(blockOffset)

    if (introducer === GIF_TRAILER) return "complete"
    if (introducer !== GIF_EXTENSION_INTRODUCER && introducer !== GIF_IMAGE_SEPARATOR) {
      return "malformed"
    }

    const nextBlockOffset = skipGifBlock({ bytes, blockOffset, introducer })

    if (nextBlockOffset === -1) return "cut-short"
    blockOffset = nextBlockOffset
  }
  return "cut-short"
}

// RIFF's size field, at offset 4, counts the bytes after the 8-byte RIFF header.
const RIFF_HEADER_BYTES = 8

/** A WebP is complete when the size its RIFF header declares fits in the file,
 *  the rule libwebp applies. */
const getWebpCompleteness = (bytes: Uint8Array): Exclude<BinaryFileCompleteness, "malformed"> => {
  if (bytes.byteLength < RIFF_HEADER_BYTES) return "cut-short"

  const littleEndian = true
  const declaredBytes = RIFF_HEADER_BYTES + dataViewOf(bytes).getUint32(4, littleEndian)

  return declaredBytes <= bytes.byteLength ? "complete" : "cut-short"
}

/** PDF whitespace (ISO 32000-1, 7.2.2) and NUL, which may follow `%%EOF`. */
const PDF_TRAILING_BYTES: ReadonlySet<number> = new Set([0x00, 0x09, 0x0a, 0x0c, 0x0d, 0x20])

/**
 * A PDF is complete when its last bytes, after trailing whitespace and NUL,
 * are `%%EOF`. Only that final token is checked:
 * - a PDF cut right after the literal text `%%EOF` inside its content passes;
 * - a PDF with other bytes after its last `%%EOF` is reported cut short.
 */
const getPdfCompleteness = (bytes: Uint8Array): Exclude<BinaryFileCompleteness, "malformed"> => {
  const lastContentIndex = bytes.findLastIndex((byte) => !PDF_TRAILING_BYTES.has(byte))
  const endsWithMarker = hasBytesAt({
    bytes,
    offset: lastContentIndex + 1 - PDF_END_MARKER.length,
    expected: PDF_END_MARKER,
  })

  return endsWithMarker ? "complete" : "cut-short"
}

/** Whether bytes already detected as `format` reach the end that format's own
 *  structure declares. A changed byte inside the file is not detected. */
export const getBinaryFileCompleteness = (params: {
  bytes: Uint8Array
  format: BinaryFileFormat
}): BinaryFileCompleteness => {
  switch (params.format) {
    case "png":
      return getPngCompleteness(params.bytes)
    case "jpeg":
      return getJpegCompleteness(params.bytes)
    case "gif":
      return getGifCompleteness(params.bytes)
    case "webp":
      return getWebpCompleteness(params.bytes)
    case "pdf":
      return getPdfCompleteness(params.bytes)
  }
}
