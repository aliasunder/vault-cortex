import { describe, expect, it, onTestFinished, vi } from "vitest"
import { logger } from "../../../logger.js"
import type { PdfIndexRead } from "../../obsidian-markdown/pdf.js"
import type { PdfExtractor, PdfIndexExtraction } from "../../vault-operations/pdf-extractor.js"
import { createPdfLaterPages } from "../pdf-later-pages.js"

type ExtractForIndex = PdfExtractor["extractForIndex"]

const KEYWORD_LIMIT_BYTES = 4_194_304

/** The queue over an in-memory index: each path's current version, and its deep text in the order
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
  const laterPages = createPdfLaterPages({
    isScheduledVersionCurrent: ({ sourcePath, scheduledVersion }) => {
      return versions.get(sourcePath) === scheduledVersion
    },
    appendDeepText,
  })

  /** Gives the path a new version, as publishing its first read does, and queues its later pages. */
  const addPublishedPdf = (
    path: string,
    firstRead: { nextPage?: number; firstReadBytes?: number } = {},
  ): Promise<void> => {
    const sourceVersion = Symbol(path)
    versions.set(path, sourceVersion)
    return laterPages.add(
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
    laterPages,
    addPublishedPdf,
    requestedPages,
  }
}

const extracted = (result: Omit<PdfIndexRead, "totalPages">): PdfIndexExtraction => {
  return { status: "extracted", result: { totalPages: 300, ...result } }
}

describe("createPdfLaterPages", () => {
  it("reads on until no page is left, storing each read's text in order", async () => {
    const fixture = createFixture()
    fixture.extractForIndex
      .mockResolvedValueOnce(extracted({ text: "pages 20 to 39", nextPage: 40 }))
      .mockResolvedValueOnce(extracted({ text: "pages 40 to 60" }))

    await fixture.addPublishedPdf("Manual.pdf", { nextPage: 20 })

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

    await fixture.addPublishedPdf("Scans.pdf", { nextPage: 40 })

    expect(fixture.storedTexts).toEqual([{ path: "Scans.pdf", text: "late text" }])
  })

  it("cuts the text at 4 MiB of the file on a whole character and asks for no page after it", async () => {
    const fixture = createFixture()
    // The first read leaves 10 bytes: eight letters fit, and the three-byte bullet does not
    fixture.extractForIndex
      .mockResolvedValueOnce(extracted({ text: "abcdefgh•more", nextPage: 41 }))
      .mockResolvedValueOnce(extracted({ text: "past the limit" }))

    await fixture.addPublishedPdf("Full.pdf", {
      nextPage: 40,
      firstReadBytes: KEYWORD_LIMIT_BYTES - 10,
    })

    expect(fixture.storedTexts).toEqual([{ path: "Full.pdf", text: "abcdefgh" }])
    expect(fixture.requestedPages()).toEqual(["Full.pdf from 40"])
  })

  it("asks for no page when the first read alone holds 4 MiB", async () => {
    const fixture = createFixture()

    await fixture.addPublishedPdf("Huge page.pdf", {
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

    await fixture.addPublishedPdf("Broken.pdf", { nextPage: 20 })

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

    await fixture.addPublishedPdf("Closing.pdf", { nextPage: 20 })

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

      await fixture.addPublishedPdf("Edited.pdf", { nextPage: 20 })

      expect(fixture.requestedPages()).toEqual(["Edited.pdf from 20"])
      expect(fixture.storedTexts).toEqual([])
    },
  )

  it("asks for no page of a PDF that changed while it waited for its turn", async () => {
    const fixture = createFixture()
    const firstRead = Promise.withResolvers<PdfIndexExtraction>()
    fixture.extractForIndex.mockReturnValueOnce(firstRead.promise)

    const aheadStored = fixture.addPublishedPdf("Ahead.pdf", { nextPage: 20 })
    const waitingStored = fixture.addPublishedPdf("Waiting.pdf", { nextPage: 20 })
    fixture.versions.set("Waiting.pdf", Symbol("newer"))
    firstRead.resolve(extracted({ text: "ahead text" }))
    await Promise.all([aheadStored, waitingStored])

    expect(fixture.requestedPages()).toEqual(["Ahead.pdf from 20"])
    expect(fixture.storedTexts).toEqual([{ path: "Ahead.pdf", text: "ahead text" }])
  })

  it("warns once and reads no further when the text cannot be stored, then serves the next PDF", async () => {
    const fixture = createFixture()
    fixture.extractForIndex
      .mockResolvedValueOnce(extracted({ text: "unstored", nextPage: 40 }))
      .mockResolvedValueOnce(extracted({ text: "next text" }))
    fixture.appendDeepText.mockImplementationOnce(() => {
      throw new Error("controlled write failure")
    })

    await Promise.all([
      fixture.addPublishedPdf("Unstored.pdf", { nextPage: 20 }),
      fixture.addPublishedPdf("Next.pdf", { nextPage: 30 }),
    ])

    expect(fixture.requestedPages()).toEqual(["Unstored.pdf from 20", "Next.pdf from 30"])
    expect(fixture.storedTexts).toEqual([{ path: "Next.pdf", text: "next text" }])
    expect(fixture.warnSpy).toHaveBeenCalledExactlyOnceWith(
      "PDF's later pages could not be stored",
      { path: "Unstored.pdf", error: "[Error]: controlled write failure" },
    )
  })

  it("finishes one PDF's later pages before it asks for the next one's", async () => {
    const fixture = createFixture()
    fixture.extractForIndex.mockImplementation(async ({ path, firstPage }) => {
      const text = `${path} from ${firstPage}`
      return extracted(firstPage < 60 ? { text, nextPage: firstPage + 20 } : { text })
    })

    await Promise.all([
      fixture.addPublishedPdf("First.pdf", { nextPage: 20 }),
      fixture.addPublishedPdf("Second.pdf", { nextPage: 40 }),
    ])

    expect(fixture.requestedPages()).toEqual([
      "First.pdf from 20",
      "First.pdf from 40",
      "First.pdf from 60",
      "Second.pdf from 40",
      "Second.pdf from 60",
    ])
  })

  it("resolves at once for a PDF its first read read whole, however long the queue is", async () => {
    const fixture = createFixture()
    fixture.laterPages.startAfter(new Promise(() => {}))

    await fixture.addPublishedPdf("Short.pdf")

    expect(fixture.extractForIndex).not.toHaveBeenCalled()
  })

  it.each([
    {
      outcome: "finishes",
      settle: (work: PromiseWithResolvers<undefined>) => work.resolve(undefined),
    },
    {
      outcome: "fails",
      settle: (work: PromiseWithResolvers<undefined>) => work.reject(new Error("controlled")),
    },
  ])("holds later pages until the work it starts after $outcome", async ({ settle }) => {
    const fixture = createFixture()
    fixture.extractForIndex.mockResolvedValue(extracted({ text: "late text" }))
    const work = Promise.withResolvers<undefined>()
    fixture.laterPages.startAfter(work.promise)

    const stored = fixture.addPublishedPdf("Held.pdf", { nextPage: 20 })
    // Every promise callback queued so far runs before this turn of the event loop
    await new Promise((resolve) => setImmediate(resolve))
    expect(fixture.extractForIndex).not.toHaveBeenCalled()

    settle(work)
    await stored
    expect(fixture.storedTexts).toEqual([{ path: "Held.pdf", text: "late text" }])
  })
})
