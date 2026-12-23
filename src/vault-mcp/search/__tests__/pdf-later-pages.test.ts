import { describe, expect, it, onTestFinished, vi } from "vitest"
import { logger } from "../../../logger.js"
import type { PdfIndexRead } from "../../obsidian-markdown/pdf.js"
import type { PdfExtractor, PdfIndexExtraction } from "../../vault-operations/pdf-extractor.js"
import { createPdfLaterPagesReader } from "../pdf-later-pages.js"

type ExtractForIndex = PdfExtractor["extractForIndex"]

const KEYWORD_LIMIT_BYTES = 4_194_304

/** The reader over an in-memory index: each path's current version, and its deep text in the order
 *  it was stored. */
const createFixture = () => {
  const versions = new Map<string, symbol>()
  const storedTexts: Array<{ path: string; text: string }> = []
  const appendDeepText = vi.fn((deepText: { path: string; text: string }) => {
    storedTexts.push(deepText)
  })
  const extractForIndex = vi.fn<ExtractForIndex>()
  const warnSpy = vi.spyOn(logger, "warn")
  onTestFinished(() => warnSpy.mockRestore())
  const readPdfLaterPages = createPdfLaterPagesReader({
    isScheduledVersionCurrent: ({ sourcePath, scheduledVersion }) => {
      return versions.get(sourcePath) === scheduledVersion
    },
    appendDeepText,
  })

  /** Reads on in a PDF whose first read was just published, which gives its path a new version. */
  const readOnFrom = (
    path: string,
    firstRead: { nextPage?: number; firstReadBytes?: number },
  ): Promise<void> => {
    const sourceVersion = Symbol(path)
    versions.set(path, sourceVersion)
    return readPdfLaterPages(
      {
        path,
        nextPage: firstRead.nextPage,
        firstReadBytes: firstRead.firstReadBytes ?? 102_400,
        sourceVersion,
        pdfExtractor: { extractForIndex },
      },
      logger,
    )
  }
  const requestedPages = () => {
    return extractForIndex.mock.calls.map(([{ path, firstPage }]) => `${path} from ${firstPage}`)
  }
  return {
    versions,
    storedTexts,
    appendDeepText,
    extractForIndex,
    warnSpy,
    readPdfLaterPages,
    readOnFrom,
    requestedPages,
  }
}

const extracted = (result: Omit<PdfIndexRead, "totalPages">): PdfIndexExtraction => {
  return { status: "extracted", result: { totalPages: 300, ...result } }
}

describe("createPdfLaterPagesReader", () => {
  it("reads on until no page is left, storing each read's text in order", async () => {
    const fixture = createFixture()
    fixture.extractForIndex
      .mockResolvedValueOnce(extracted({ text: "pages 20 to 39", nextPage: 40 }))
      .mockResolvedValueOnce(extracted({ text: "pages 40 to 60" }))

    await fixture.readOnFrom("Manual.pdf", { nextPage: 20 })

    expect(fixture.extractForIndex.mock.calls).toEqual([
      [{ path: "Manual.pdf", firstPage: 20 }, logger],
      [{ path: "Manual.pdf", firstPage: 40 }, logger],
    ])
    expect(fixture.storedTexts).toEqual([
      { path: "Manual.pdf", text: "pages 20 to 39" },
      { path: "Manual.pdf", text: "pages 40 to 60" },
    ])
    expect(fixture.warnSpy).not.toHaveBeenCalled()
  })

  it("reads past pages with no text without storing anything for them", async () => {
    const fixture = createFixture()
    fixture.extractForIndex
      .mockResolvedValueOnce(extracted({ text: "", nextPage: 501 }))
      .mockResolvedValueOnce(extracted({ text: "late text" }))

    await fixture.readOnFrom("Scans.pdf", { nextPage: 40 })

    expect(fixture.storedTexts).toEqual([{ path: "Scans.pdf", text: "late text" }])
  })

  it("cuts the text at 4 MiB of the file on a whole character and asks for no page after it", async () => {
    const fixture = createFixture()
    // The first read leaves 10 bytes: eight letters fit, and the three-byte bullet does not
    fixture.extractForIndex
      .mockResolvedValueOnce(extracted({ text: "abcdefgh•more", nextPage: 41 }))
      .mockResolvedValueOnce(extracted({ text: "past the limit" }))

    await fixture.readOnFrom("Full.pdf", {
      nextPage: 40,
      firstReadBytes: KEYWORD_LIMIT_BYTES - 10,
    })

    expect(fixture.storedTexts).toEqual([{ path: "Full.pdf", text: "abcdefgh" }])
    expect(fixture.requestedPages()).toEqual(["Full.pdf from 40"])
  })

  it("asks for no page when the first read alone holds 4 MiB", async () => {
    const fixture = createFixture()

    await fixture.readOnFrom("Huge page.pdf", {
      nextPage: 2,
      firstReadBytes: KEYWORD_LIMIT_BYTES,
    })

    expect(fixture.extractForIndex).not.toHaveBeenCalled()
    expect(fixture.storedTexts).toEqual([])
  })

  it("keeps the reads before a failed one, warns with its page and reads nothing after it", async () => {
    const fixture = createFixture()
    fixture.extractForIndex
      .mockResolvedValueOnce(extracted({ text: "kept", nextPage: 40 }))
      .mockRejectedValueOnce(new Error("controlled read failure"))

    await fixture.readOnFrom("Broken.pdf", { nextPage: 20 })

    expect(fixture.storedTexts).toEqual([{ path: "Broken.pdf", text: "kept" }])
    expect(fixture.requestedPages()).toEqual(["Broken.pdf from 20", "Broken.pdf from 40"])
    expect(fixture.warnSpy).toHaveBeenCalledExactlyOnceWith("PDF's later pages could not be read", {
      path: "Broken.pdf",
      firstPage: 40,
      error: "[Error]: controlled read failure",
    })
  })

  it("ends without a warning when the extractor cancels a read", async () => {
    const fixture = createFixture()
    fixture.extractForIndex
      .mockResolvedValueOnce(extracted({ text: "kept", nextPage: 40 }))
      .mockResolvedValueOnce({ status: "cancelled" })

    await fixture.readOnFrom("Closing.pdf", { nextPage: 20 })

    expect(fixture.storedTexts).toEqual([{ path: "Closing.pdf", text: "kept" }])
    expect(fixture.requestedPages()).toEqual(["Closing.pdf from 20", "Closing.pdf from 40"])
    expect(fixture.warnSpy).not.toHaveBeenCalled()
  })

  it.each([
    {
      change: "changed",
      applyChange: (versions: Map<string, symbol>) => versions.set("Edited.pdf", Symbol("newer")),
    },
    {
      change: "removed",
      applyChange: (versions: Map<string, symbol>) => versions.delete("Edited.pdf"),
    },
  ])(
    "stores nothing and reads no further once the PDF is $change during a read",
    async ({ applyChange }) => {
      const fixture = createFixture()
      fixture.extractForIndex.mockImplementationOnce(async () => {
        applyChange(fixture.versions)
        return extracted({ text: "text of the old file", nextPage: 40 })
      })

      await fixture.readOnFrom("Edited.pdf", { nextPage: 20 })

      expect(fixture.requestedPages()).toEqual(["Edited.pdf from 20"])
      expect(fixture.storedTexts).toEqual([])
    },
  )

  it.each([
    {
      change: "changed",
      applyChange: (versions: Map<string, symbol>) => versions.set("Edited.pdf", Symbol("newer")),
    },
    {
      change: "removed",
      applyChange: (versions: Map<string, symbol>) => versions.delete("Edited.pdf"),
    },
  ])("asks for no page of a PDF that was $change before it reads on", async ({ applyChange }) => {
    const fixture = createFixture()
    const sourceVersion = Symbol("first read")
    fixture.versions.set("Edited.pdf", sourceVersion)
    applyChange(fixture.versions)

    await fixture.readPdfLaterPages(
      {
        path: "Edited.pdf",
        nextPage: 20,
        firstReadBytes: 102_400,
        sourceVersion,
        pdfExtractor: { extractForIndex: fixture.extractForIndex },
      },
      logger,
    )

    expect(fixture.extractForIndex).not.toHaveBeenCalled()
  })

  it("logs no warning when a read fails because its PDF was removed", async () => {
    const fixture = createFixture()
    const debugSpy = vi.spyOn(logger, "debug")
    onTestFinished(() => debugSpy.mockRestore())
    fixture.extractForIndex.mockImplementationOnce(async () => {
      fixture.versions.delete("Removed.pdf")
      throw new Error('file not found: "Removed.pdf"')
    })

    await fixture.readOnFrom("Removed.pdf", { nextPage: 20 })

    expect(fixture.warnSpy).not.toHaveBeenCalled()
    expect(debugSpy).toHaveBeenCalledExactlyOnceWith(
      "stopped reading a replaced PDF's later pages",
      { path: "Removed.pdf", firstPage: 20, error: '[Error]: file not found: "Removed.pdf"' },
    )
    expect(fixture.requestedPages()).toEqual(["Removed.pdf from 20"])
    expect(fixture.storedTexts).toEqual([])
  })

  it("warns once and reads no further when the text cannot be stored", async () => {
    const fixture = createFixture()
    fixture.extractForIndex.mockResolvedValueOnce(extracted({ text: "unstored", nextPage: 40 }))
    fixture.appendDeepText.mockImplementationOnce(() => {
      throw new Error("controlled write failure")
    })

    await fixture.readOnFrom("Unstored.pdf", { nextPage: 20 })

    expect(fixture.requestedPages()).toEqual(["Unstored.pdf from 20"])
    expect(fixture.warnSpy).toHaveBeenCalledExactlyOnceWith(
      "PDF's later pages could not be stored",
      { path: "Unstored.pdf", error: "[Error]: controlled write failure" },
    )
  })

  it("asks for no page of a PDF its first read read whole", async () => {
    const fixture = createFixture()

    await fixture.readOnFrom("Short.pdf", {})

    expect(fixture.extractForIndex).not.toHaveBeenCalled()
  })
})
