import { describe, it, expect } from "vitest"
import sharp from "sharp"
import {
  detectBinaryFileFormat,
  getBinaryFileCompleteness,
  type BinaryFileFormat,
} from "../binary-file-format.js"
import {
  assertLinearGrowth,
  measureCpuMedians,
  TIMING_FLOOR_MS,
} from "../../vault-mcp/obsidian-markdown/__tests__/helpers/linear-timing.js"

/** A noise frame resists compression, so a cut at a percentage lands inside
 *  image data rather than in a tiny file's headers. */
const noiseFrame = (seed: number): Promise<Buffer> => {
  return sharp({
    create: {
      width: 48,
      height: 32,
      channels: 3,
      background: { r: seed, g: 255 - seed, b: 90 },
      noise: { type: "gaussian", mean: 128, sigma: 40 },
    },
  })
    .png()
    .toBuffer()
}

const frames = await Promise.all([10, 80, 160, 240].map(noiseFrame))
const firstFrame = frames[0]

if (!firstFrame) throw new Error("no fixture frames")

const imageFixtures: ReadonlyArray<{ label: string; format: BinaryFileFormat; bytes: Buffer }> = [
  { label: "PNG", format: "png", bytes: await sharp(firstFrame).png().toBuffer() },
  { label: "baseline JPEG", format: "jpeg", bytes: await sharp(firstFrame).jpeg().toBuffer() },
  {
    label: "progressive JPEG",
    format: "jpeg",
    bytes: await sharp(firstFrame).jpeg({ progressive: true }).toBuffer(),
  },
  { label: "GIF", format: "gif", bytes: await sharp(firstFrame).gif().toBuffer() },
  {
    label: "animated GIF",
    format: "gif",
    bytes: await sharp(frames, { join: { animated: true } })
      .gif()
      .toBuffer(),
  },
  { label: "WebP", format: "webp", bytes: await sharp(firstFrame).webp().toBuffer() },
  {
    label: "animated WebP",
    format: "webp",
    bytes: await sharp(frames, { join: { animated: true } })
      .webp()
      .toBuffer(),
  },
]

const ascii = (text: string): Buffer => Buffer.from(text, "latin1")

/** A one-page PDF whose cross-reference offsets are not exact; the checks
 *  read only its first and last bytes. */
const minimalPdf = (pageText: string): Buffer => {
  return ascii(
    [
      "%PDF-1.4",
      "1 0 obj << /Type /Catalog /Pages 2 0 R >> endobj",
      "2 0 obj << /Type /Pages /Kids [3 0 R] /Count 1 >> endobj",
      "3 0 obj << /Type /Page /Parent 2 0 R /Contents 4 0 R >> endobj",
      `4 0 obj << /Length ${pageText.length + 20} >> stream`,
      `BT (${pageText}) Tj ET`,
      "endstream endobj",
      "xref 0 5",
      "trailer << /Root 1 0 R /Size 5 >>",
      "startxref 9",
      "%%EOF",
      "",
    ].join("\n"),
  )
}

/** The same PDF with an incremental update appended: a replaced page object,
 *  its own cross-reference section and a second `%%EOF`. */
const pdfWithIncrementalUpdate = (): Buffer => {
  const update = ascii(
    [
      "3 0 obj << /Type /Page /Parent 2 0 R /Contents 5 0 R >> endobj",
      "5 0 obj << /Length 40 >> stream",
      "BT (updated page text after the edit) Tj ET",
      "endstream endobj",
      "xref 3 1 5 1",
      "trailer << /Root 1 0 R /Size 6 /Prev 9 >>",
      "startxref 400",
      "%%EOF",
      "",
    ].join("\n"),
  )
  return Buffer.concat([minimalPdf("original page"), update])
}

/** JPEG markers with a scan whose entropy data holds a stuffed zero, two
 *  restart markers and a fill byte; the walk reads structure, not pixels. */
const jpegWithRestartMarkers = (): Buffer => {
  return Buffer.from([
    // Start of image, then an APP0 segment of length 6 (2 length bytes + 4)
    ...[0xff, 0xd8, 0xff, 0xe0, 0x00, 0x06, 0x4a, 0x46, 0x49, 0x46],
    // Start of scan with a length of 4, then its entropy-coded data
    ...[0xff, 0xda, 0x00, 0x04, 0x01, 0x02],
    ...[0x12, 0xff, 0x00, 0x34, 0xff, 0xd0, 0x56, 0xff, 0xd1, 0x78, 0xff, 0xff, 0xd2, 0x9a],
    // End of image
    ...[0xff, 0xd9],
  ])
}

const cutTo = (bytes: Uint8Array, length: number): Uint8Array => bytes.subarray(0, length)

const completenessOf = (bytes: Uint8Array, format: BinaryFileFormat): string => {
  return getBinaryFileCompleteness({ bytes, format })
}

describe("detectBinaryFileFormat", () => {
  it.each(imageFixtures.map((fixture) => ({ ...fixture })))(
    "detects a $label from its leading bytes",
    ({ bytes, format }) => {
      expect(detectBinaryFileFormat(bytes)).toBe(format)
    },
  )

  it("detects a GIF87a file", () => {
    const gif87 = Buffer.concat([
      ascii("GIF87a"),
      Buffer.from([0x01, 0x00, 0x01, 0x00, 0x00, 0x00, 0x00, 0x3b]),
    ])

    expect(detectBinaryFileFormat(gif87)).toBe("gif")
  })

  it("detects a PDF whose header sits after a few leading bytes", () => {
    const pdf = Buffer.concat([ascii("\r\n\r\n"), minimalPdf("page")])

    expect(detectBinaryFileFormat(pdf)).toBe("pdf")
  })

  it("detects a PDF whose header ends at the 1,024th byte", () => {
    const pdf = Buffer.concat([Buffer.alloc(1_019, 0x20), minimalPdf("page")])

    expect(detectBinaryFileFormat(pdf)).toBe("pdf")
  })

  it("does not detect a PDF whose header starts after the first 1,024 bytes", () => {
    const pdf = Buffer.concat([Buffer.alloc(1_024, 0x20), minimalPdf("page")])

    expect(detectBinaryFileFormat(pdf)).toBeUndefined()
  })

  it("detects nothing in an HTML error page", () => {
    expect(detectBinaryFileFormat(ascii("<!doctype html><title>404</title>"))).toBeUndefined()
  })

  it("detects nothing in an empty file", () => {
    expect(detectBinaryFileFormat(new Uint8Array())).toBeUndefined()
  })

  it("detects a RIFF file that is not WebP as nothing", () => {
    const wave = Buffer.concat([ascii("RIFF"), Buffer.alloc(4), ascii("WAVEfmt ")])

    expect(detectBinaryFileFormat(wave)).toBeUndefined()
  })
})

describe("getBinaryFileCompleteness", () => {
  it.each(imageFixtures.map((fixture) => ({ ...fixture })))(
    "finds a whole $label complete",
    ({ bytes, format }) => {
      expect(completenessOf(bytes, format)).toBe("complete")
    },
  )

  it.each(
    imageFixtures.flatMap((fixture) => {
      return [0.3, 0.7, 0.99].map((ratio) => ({ ...fixture, ratio }))
    }),
  )("finds a $label cut at $ratio of its length cut short", ({ bytes, format, ratio }) => {
    expect(completenessOf(cutTo(bytes, Math.floor(bytes.length * ratio)), format)).toBe("cut-short")
  })

  it("finds an animated GIF cut just before its trailer cut short", () => {
    const animatedGif = imageFixtures.find((fixture) => fixture.label === "animated GIF")?.bytes

    if (!animatedGif) throw new Error("no animated GIF fixture")
    expect(completenessOf(cutTo(animatedGif, animatedGif.length - 1), "gif")).toBe("cut-short")
  })

  it("finds a PNG cut inside its IEND chunk cut short", () => {
    const png = imageFixtures[0]?.bytes

    if (!png) throw new Error("no PNG fixture")
    expect(completenessOf(cutTo(png, png.length - 4), "png")).toBe("cut-short")
  })

  it("finds a JPEG missing only its end-of-image marker cut short", () => {
    const jpeg = jpegWithRestartMarkers()

    expect(completenessOf(cutTo(jpeg, jpeg.length - 2), "jpeg")).toBe("cut-short")
  })

  it("walks a scan's stuffed zeros, restart markers and fill bytes to the end of image", () => {
    expect(completenessOf(jpegWithRestartMarkers(), "jpeg")).toBe("complete")
  })

  it("skips a stray byte between JPEG segments, as libjpeg does", () => {
    const jpeg = jpegWithRestartMarkers()
    const withStrayByte = Buffer.concat([
      jpeg.subarray(0, 2),
      Buffer.from([0x42]),
      jpeg.subarray(2),
    ])

    expect(completenessOf(withStrayByte, "jpeg")).toBe("complete")
  })

  it.each([
    { label: "a restart marker", marker: 0xd0 },
    { label: "a TEM marker", marker: 0x01 },
    { label: "a second start-of-image marker", marker: 0xd8 },
    { label: "an 0xFF 0x00 pair", marker: 0x00 },
  ])("skips $label between JPEG segments", ({ marker }) => {
    const jpeg = jpegWithRestartMarkers()
    const withMarker = Buffer.concat([
      jpeg.subarray(0, 2),
      Buffer.from([0xff, marker]),
      jpeg.subarray(2),
    ])

    expect(completenessOf(withMarker, "jpeg")).toBe("complete")
  })

  it("finds a JPEG whose scan ends with a fill byte before its end-of-image marker complete", () => {
    const jpeg = Buffer.from([0xff, 0xd8, 0xff, 0xda, 0x00, 0x02, 0x12, 0x34, 0xff, 0xff, 0xd9])

    expect(completenessOf(jpeg, "jpeg")).toBe("complete")
  })

  it("finds a JPEG cut inside a segment's length field cut short", () => {
    expect(completenessOf(Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0x00]), "jpeg")).toBe("cut-short")
  })

  it("finds a JPEG segment that declares a length under 2 malformed", () => {
    const jpeg = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x01, 0xff, 0xd9])

    expect(completenessOf(jpeg, "jpeg")).toBe("malformed")
  })

  it("finds a GIF with an unknown block introducer malformed", () => {
    const gif = imageFixtures.find((fixture) => fixture.label === "GIF")?.bytes

    if (!gif) throw new Error("no GIF fixture")

    const withUnknownBlock = Buffer.from(gif)
    withUnknownBlock[withUnknownBlock.length - 1] = 0x99

    expect(completenessOf(withUnknownBlock, "gif")).toBe("malformed")
  })

  it("finds a GIF shorter than its screen descriptor cut short", () => {
    expect(completenessOf(ascii("GIF89a\u0001\u0000"), "gif")).toBe("cut-short")
  })

  it("finds a GIF cut inside an image descriptor cut short", () => {
    const gif = Buffer.concat([
      ascii("GIF89a"),
      Buffer.from([0x01, 0x00, 0x01, 0x00, 0x00, 0x00, 0x00]),
      Buffer.from([0x2c, 0x00, 0x00]),
    ])

    expect(completenessOf(gif, "gif")).toBe("cut-short")
  })

  describe("data after the end marker", () => {
    const trailingData = Buffer.alloc(4_096, 0xab)

    it.each([
      { label: "PNG", index: 0, format: "png" as const },
      { label: "JPEG", index: 1, format: "jpeg" as const },
    ])("finds a $label with data after its end complete", ({ index, format }) => {
      const image = imageFixtures[index]?.bytes

      if (!image) throw new Error("no fixture")
      expect(completenessOf(Buffer.concat([image, trailingData]), format)).toBe("complete")
    })

    it.each([
      { label: "PNG", index: 0, format: "png" as const },
      { label: "JPEG", index: 1, format: "jpeg" as const },
    ])("finds a $label cut inside its trailing data complete", ({ index, format }) => {
      const image = imageFixtures[index]?.bytes

      if (!image) throw new Error("no fixture")

      const withTrailingData = Buffer.concat([image, trailingData])

      expect(completenessOf(cutTo(withTrailingData, image.length + 100), format)).toBe("complete")
    })

    it.each([
      { label: "PNG", index: 0, format: "png" as const },
      { label: "JPEG", index: 1, format: "jpeg" as const },
    ])("finds a $label cut before its end marker cut short", ({ index, format }) => {
      const image = imageFixtures[index]?.bytes

      if (!image) throw new Error("no fixture")
      expect(completenessOf(cutTo(image, image.length - 2), format)).toBe("cut-short")
    })
  })

  describe("PDF", () => {
    it("finds a PDF ending in %%EOF complete", () => {
      expect(completenessOf(minimalPdf("page"), "pdf")).toBe("complete")
    })

    it("finds a PDF with whitespace and NUL bytes after %%EOF complete", () => {
      const pdf = Buffer.concat([minimalPdf("page"), Buffer.from([0x0d, 0x0a, 0x00, 0x00])])

      expect(completenessOf(pdf, "pdf")).toBe("complete")
    })

    it("finds a PDF with an incremental update complete", () => {
      expect(completenessOf(pdfWithIncrementalUpdate(), "pdf")).toBe("complete")
    })

    it("finds a PDF cut inside its incremental update cut short", () => {
      const pdf = pdfWithIncrementalUpdate()
      const updateStart = minimalPdf("original page").length

      expect(completenessOf(cutTo(pdf, updateStart + 40), "pdf")).toBe("cut-short")
    })

    it("finds a PDF with other bytes after its last %%EOF cut short", () => {
      const pdf = Buffer.concat([minimalPdf("page"), ascii("appended trailer junk")])

      expect(completenessOf(pdf, "pdf")).toBe("cut-short")
    })

    it("passes a PDF cut right after the literal text %%EOF inside its content", () => {
      const pdf = minimalPdf("A literal %%EOF marker")
      const literalEnd = pdf.indexOf("%%EOF") + "%%EOF".length

      expect(completenessOf(cutTo(pdf, literalEnd), "pdf")).toBe("complete")
    })
  })

  describe("speed", () => {
    it("walks JPEG entropy data full of stuffed zeros in linear time", () => {
      const sizes = [50_000, 400_000]
      const medians = measureCpuMedians({
        sizes,
        prepareRun: (pairCount) => {
          const stuffedData = Buffer.alloc(pairCount * 2)
          for (let offset = 0; offset < stuffedData.length; offset += 2) {
            stuffedData[offset] = 0xff
          }

          const jpeg = Buffer.concat([
            Buffer.from([0xff, 0xd8, 0xff, 0xda, 0x00, 0x02]),
            stuffedData,
            Buffer.from([0xff, 0xd9]),
          ])

          return () => {
            expect(completenessOf(jpeg, "jpeg")).toBe("complete")
          }
        },
      })

      assertLinearGrowth({ label: "JPEG walk", sizes, medians, floorMs: TIMING_FLOOR_MS })
    })

    it("walks a JPEG with long runs of fill bytes in linear time", () => {
      const sizes = [50_000, 400_000]
      const medians = measureCpuMedians({
        sizes,
        prepareRun: (fillCount) => {
          const jpeg = Buffer.concat([
            Buffer.from([0xff, 0xd8]),
            Buffer.alloc(fillCount, 0xff),
            Buffer.from([0xd9]),
          ])

          return () => {
            expect(completenessOf(jpeg, "jpeg")).toBe("complete")
          }
        },
      })

      assertLinearGrowth({ label: "JPEG fill bytes", sizes, medians, floorMs: TIMING_FLOOR_MS })
    })
  })
})
