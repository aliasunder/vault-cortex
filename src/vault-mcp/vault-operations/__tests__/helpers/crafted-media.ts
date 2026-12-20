/** Generators for small files that cost the PDF extraction child far more to decode than their
 *  size suggests, and for the plain PDFs the raw-render tests read beside them. */
import { once } from "node:events"
import { createDeflate, crc32, deflateSync } from "node:zlib"

/** One page of a generated PDF, with its content stream and an optional 1-bit DeviceGray image
 *  the stream can draw as `/Im1`. */
export type GeneratedPdfPage = Readonly<{
  content: string
  image?: Readonly<{ width: number; height: number }>
}>

const toStreamObject = (dictionary: string, data: Buffer): Buffer => {
  return Buffer.concat([
    Buffer.from(
      `<< ${dictionary} /Length ${data.length} /Filter /FlateDecode >>\nstream\n`,
      "latin1",
    ),
    data,
    Buffer.from("\nendstream", "latin1"),
  ])
}

/** An all-black 1-bit DeviceGray image, whose rows each take a whole number of bytes. */
const toImageObject = (image: Readonly<{ width: number; height: number }>): Buffer => {
  const dictionary =
    `/Type /XObject /Subtype /Image /Width ${image.width} /Height ${image.height}` +
    " /ColorSpace /DeviceGray /BitsPerComponent 1"
  const rowBytes = Math.ceil(image.width / 8)
  return toStreamObject(dictionary, deflateSync(Buffer.alloc(rowBytes * image.height)))
}

/** Numbers the objects from 1 in order and adds the cross-reference table and trailer. */
const assembleObjects = (objects: ReadonlyArray<Buffer>): Buffer => {
  const header = Buffer.from("%PDF-1.4\n", "latin1")
  const objectBlocks = objects.map((body, index) => {
    return Buffer.concat([
      Buffer.from(`${index + 1} 0 obj\n`, "latin1"),
      body,
      Buffer.from("\nendobj\n", "latin1"),
    ])
  })
  const objectOffsets = objectBlocks.map((_, index) => {
    const precedingBlocks = objectBlocks.slice(0, index)
    return header.length + precedingBlocks.reduce((total, block) => total + block.length, 0)
  })
  const crossReferenceOffset =
    header.length + objectBlocks.reduce((total, block) => total + block.length, 0)
  const crossReferenceEntries = objectOffsets.map((offset) => {
    return `${String(offset).padStart(10, "0")} 00000 n \n`
  })
  const trailer =
    `xref\n0 ${objects.length + 1}\n0000000000 65535 f \n${crossReferenceEntries.join("")}` +
    `trailer\n<< /Size ${objects.length + 1} /Root 1 0 R >>\n` +
    `startxref\n${crossReferenceOffset}\n%%EOF\n`

  return Buffer.concat([header, ...objectBlocks, Buffer.from(trailer, "latin1")])
}

/** Builds a US Letter PDF with one page per entry, each content stream Flate-compressed, so a
 *  stream of millions of drawing operators stays a small file. */
export const buildPdfFromPages = (pages: ReadonlyArray<GeneratedPdfPage>): Buffer => {
  // Objects 1 and 2 are the catalog and the page tree; each page then takes three objects in a
  // row: the page, its content stream and its image (an empty dictionary when it has none).
  const pageObjectNumber = (pageIndex: number): number => 3 + pageIndex * 3
  const pageReferences = pages.map((_, pageIndex) => `${pageObjectNumber(pageIndex)} 0 R`)
  const pageObjects = pages.flatMap((page, pageIndex) => {
    const pageNumber = pageObjectNumber(pageIndex)
    const pageDictionary =
      "<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792]" +
      ` /Contents ${pageNumber + 1} 0 R /Resources << /XObject << /Im1 ${pageNumber + 2} 0 R >> >> >>`
    const content = deflateSync(Buffer.from(page.content, "latin1"))

    return [
      Buffer.from(pageDictionary, "latin1"),
      toStreamObject("", content),
      page.image ? toImageObject(page.image) : Buffer.from("<< >>", "latin1"),
    ]
  })

  return assembleObjects([
    Buffer.from("<< /Type /Catalog /Pages 2 0 R >>", "latin1"),
    Buffer.from(
      `<< /Type /Pages /Kids [${pageReferences.join(" ")}] /Count ${pages.length} >>`,
      "latin1",
    ),
    ...pageObjects,
  ])
}

/** A GIF whose screen and single frame declare `edge` × `edge` pixels but whose image data holds
 *  one pixel; `edge` is at most 65535, the format's limit. */
export const buildOversizedFrameGif = (edge: number): Buffer => {
  const edgeBytes = [edge & 0xff, edge >> 8]
  return Buffer.concat([
    Buffer.from("GIF89a", "latin1"),
    // The logical screen's width and height, then a flag for a two-colour global palette.
    Buffer.from([...edgeBytes, ...edgeBytes, 0x80, 0, 0]),
    // The global palette holds black and white.
    Buffer.from([0, 0, 0, 255, 255, 255]),
    // The one frame starts at (0, 0) and covers the whole screen, with no palette of its own.
    Buffer.from([0x2c, 0, 0, 0, 0, ...edgeBytes, ...edgeBytes, 0]),
    // The LZW minimum code size is 2, and one 2-byte data block holds the single pixel.
    Buffer.from([0x02, 0x02, 0x44, 0x01, 0x00]),
    Buffer.from([0x3b]),
  ])
}

const toPngChunk = (chunkType: string, chunkData: Buffer): Buffer => {
  const lengthField = Buffer.alloc(4)
  lengthField.writeUInt32BE(chunkData.length)
  const typeAndData = Buffer.concat([Buffer.from(chunkType, "latin1"), chunkData])
  const checksumField = Buffer.alloc(4)
  checksumField.writeUInt32BE(crc32(typeAndData))
  return Buffer.concat([lengthField, typeAndData, checksumField])
}

// Adam7's seven passes as [first column, first row, column step, row step].
const ADAM7_PASSES = [
  [0, 0, 8, 8],
  [4, 0, 8, 8],
  [0, 4, 4, 8],
  [2, 0, 4, 4],
  [0, 2, 2, 4],
  [1, 0, 2, 2],
  [0, 1, 1, 2],
] as const

// Four channels of 16 bits each make eight bytes per pixel.
const RGBA16_BYTES_PER_PIXEL = 8

/** The bytes of the filtered scanlines an Adam7-interlaced RGBA16 image decompresses to: one
 *  filter byte per row of each pass, plus its pixels. */
const interlacedScanlineBytes = (params: { width: number; height: number }): number => {
  const passBytes = ADAM7_PASSES.map(([firstColumn, firstRow, columnStep, rowStep]) => {
    const columns = Math.ceil((params.width - firstColumn) / columnStep)
    const rows = Math.ceil((params.height - firstRow) / rowStep)

    if (columns <= 0 || rows <= 0) return 0
    return rows * (1 + columns * RGBA16_BYTES_PER_PIXEL)
  })
  return passBytes.reduce((total, bytes) => total + bytes, 0)
}

// Zeros compress well at any level; level 9 takes several times longer over gigabytes of them.
const ZERO_STREAM_DEFLATE_LEVEL = 1
// The memory one write holds; large chunks keep the number of writes over gigabytes small.
const ZERO_CHUNK_BYTES = 64 * 1024 * 1024

/** Deflates `byteCount` zero bytes as a zlib stream, a chunk at a time, so the gigabytes never sit
 *  in memory at once. */
const deflateZeros = async (byteCount: number): Promise<Buffer> => {
  const deflate = createDeflate({ level: ZERO_STREAM_DEFLATE_LEVEL })
  const compressedParts: Buffer[] = []
  deflate.on("data", (part: Buffer) => compressedParts.push(part))
  const ended = once(deflate, "end")
  const zeroChunk = Buffer.alloc(ZERO_CHUNK_BYTES)
  // The count left to write, reduced chunk by chunk.
  let remainingBytes = byteCount

  while (remainingBytes > 0) {
    const chunk = zeroChunk.subarray(0, Math.min(remainingBytes, ZERO_CHUNK_BYTES))
    const accepted = deflate.write(chunk)
    remainingBytes -= chunk.length

    if (!accepted) await once(deflate, "drain")
  }
  deflate.end()
  await ended
  return Buffer.concat(compressedParts)
}

/** An Adam7-interlaced 16-bit RGBA PNG whose pixels are all zero. The file is a small fraction of
 *  the width × height × 8 bytes it decodes to. */
export const buildInterlacedRgba16Png = async (params: {
  width: number
  height: number
}): Promise<Buffer> => {
  const imageHeader = Buffer.alloc(13)
  imageHeader.writeUInt32BE(params.width, 0)
  imageHeader.writeUInt32BE(params.height, 4)
  // 16 bits per channel, colour type 6 (RGBA) and interlace method 1 (Adam7).
  imageHeader.writeUInt8(16, 8)
  imageHeader.writeUInt8(6, 9)
  imageHeader.writeUInt8(1, 12)
  const imageData = await deflateZeros(interlacedScanlineBytes(params))

  return Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    toPngChunk("IHDR", imageHeader),
    toPngChunk("IDAT", imageData),
    toPngChunk("IEND", Buffer.alloc(0)),
  ])
}

/** A one-page PDF whose content stream fills a one-point square `operatorCount` times. */
export const buildManyOperatorPdf = (operatorCount: number): Buffer => {
  return buildPdfFromPages([{ content: "0 0 1 1 re f\n".repeat(operatorCount) }])
}
