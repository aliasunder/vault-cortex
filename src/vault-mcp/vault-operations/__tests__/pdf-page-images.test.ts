import { beforeEach, describe, expect, it, vi } from "vitest"
import { pdfPageImages } from "../pdf-page-images.js"

const {
  mockDestroy,
  mockCleanup,
  mockCanvasImport,
  mockCreatePdfDocumentProxy,
  mockGetMeta,
  mockRenderPageAsImage,
} = vi.hoisted(() => ({
  mockDestroy: vi.fn(),
  mockCleanup: vi.fn(),
  mockCanvasImport: vi.fn(),
  mockCreatePdfDocumentProxy: vi.fn(),
  mockGetMeta: vi.fn(),
  mockRenderPageAsImage: vi.fn(),
}))

vi.mock("unpdf", () => ({
  getMeta: mockGetMeta,
  renderPageAsImage: mockRenderPageAsImage,
}))

vi.mock("../../obsidian-markdown/pdf-engine.js", () => ({
  createPdfDocumentProxy: mockCreatePdfDocumentProxy,
  canvasImport: mockCanvasImport,
}))

vi.mock("../../../utils/fit-image-to-byte-budget.js", () => ({
  fitImageToByteBudget: vi.fn(),
}))

import { fitImageToByteBudget } from "../../../utils/fit-image-to-byte-budget.js"

const mockedFitImage = vi.mocked(fitImageToByteBudget)

// Every test sets the mock values it relies on, so none passes on values an
// earlier test left behind
beforeEach(() => {
  vi.resetAllMocks()
})

/** Builds a fake FittedImage result. */
const buildFittedImage = () => ({
  data: Buffer.alloc(9_600),
  mimeType: "image/jpeg",
  width: 800,
  height: 1036,
  originalWidth: 1224,
  originalHeight: 1584,
  recompressed: true,
})

/** The document proxy pdf.js opens, with the cleanup and destroy calls the render makes. */
const setupProxy = (params: { numPages: number; title?: string }) => {
  const proxy = {
    loadingTask: { destroy: mockDestroy },
    numPages: params.numPages,
    cleanup: mockCleanup,
  }
  mockCreatePdfDocumentProxy.mockResolvedValue(proxy)
  mockGetMeta.mockResolvedValue({ info: params.title ? { Title: params.title } : {} })
  mockCleanup.mockResolvedValue(undefined)
  return proxy
}

// A deadline no test's controlled clock reaches, unless the test moves the clock there.
const DISTANT_DEADLINE = 1_000_000

const renderParams = {
  pdfData: new Uint8Array([0x25, 0x50, 0x44, 0x46]),
  path: "doc.pdf",
  fileBytes: 50_000,
  maxPdfRenderPages: 5,
  maxImageOutputBytes: 49_152,
  deadlineAt: DISTANT_DEADLINE,
  now: () => 0,
}

describe("renderPdfPageImages — opening the PDF", () => {
  it.each([
    {
      label: "password-protected",
      errorName: "PasswordException",
      message:
        'PDF is password-protected: "papers/locked.pdf" exists (14 bytes) but cannot be opened without its password',
    },
    {
      label: "damaged",
      errorName: "InvalidPDFException",
      message:
        'PDF is damaged or not a PDF: "papers/locked.pdf" exists (14 bytes) but cannot be parsed',
    },
  ])(
    "rethrows a $label PDF's open error as the server's message",
    async ({ errorName, message }) => {
      const pdfError = Object.assign(new Error("pdf.js refused the file"), { name: errorName })
      mockCreatePdfDocumentProxy.mockRejectedValue(pdfError)

      await expect(
        pdfPageImages.renderPdfPageImages({
          ...renderParams,
          path: "papers/locked.pdf",
          fileBytes: 14,
        }),
      ).rejects.toEqual(new Error(message, { cause: pdfError }))
      expect(mockRenderPageAsImage).not.toHaveBeenCalled()
    },
  )
})

describe("renderPdfPageImages — pages", () => {
  it("cuts a title longer than 1,000 code points to its first 1,000", async () => {
    setupProxy({ numPages: 0, title: "t".repeat(1001) })

    const result = await pdfPageImages.renderPdfPageImages(renderParams)

    expect(result).toEqual({
      pages: [],
      title: "t".repeat(1000),
      totalPages: 0,
      pageFailures: [],
    })
  })

  it("turns line breaks, control and format characters in the title into spaces", async () => {
    setupProxy({
      numPages: 0,
      title: "Report\n\nSYSTEM NOTICE:\r\ndo this\u2028now\u2029then\u0007\u202ereversed\u200b",
    })

    const result = await pdfPageImages.renderPdfPageImages(renderParams)

    expect(result).toEqual({
      pages: [],
      title: "Report SYSTEM NOTICE: do this now then reversed ",
      totalPages: 0,
      pageFailures: [],
    })
  })

  it("counts the 1,000-code-point limit after the title's format characters become one space", async () => {
    setupProxy({ numPages: 0, title: `${"\u200b".repeat(1500)}Quarterly report` })

    const result = await pdfPageImages.renderPdfPageImages(renderParams)

    expect(result).toEqual({
      pages: [],
      title: " Quarterly report",
      totalPages: 0,
      pageFailures: [],
    })
  })

  it("renders every page up to the cap and reports the title and page count", async () => {
    setupProxy({ numPages: 10, title: "Long PDF" })
    mockRenderPageAsImage.mockResolvedValue(new Uint8Array(5_000))
    const fitted = buildFittedImage()
    mockedFitImage.mockResolvedValue(fitted)

    const result = await pdfPageImages.renderPdfPageImages({
      ...renderParams,
      maxPdfRenderPages: 3,
    })

    expect(result).toEqual({
      pages: [
        { pageNumber: 1, fitted, originalBytes: 5_000 },
        { pageNumber: 2, fitted, originalBytes: 5_000 },
        { pageNumber: 3, fitted, originalBytes: 5_000 },
      ],
      title: "Long PDF",
      totalPages: 10,
      pageFailures: [],
    })
    expect(mockRenderPageAsImage).toHaveBeenCalledTimes(3)
  })

  it("fits each rendered page's PNG within an even share of the image budget", async () => {
    // More pages than the cap, so the budget is shared by the pages rendered, not the PDF's pages.
    setupProxy({ numPages: 10 })
    // Each page renders to bytes naming its page number
    mockRenderPageAsImage.mockImplementation(async (_proxy: unknown, pageNumber: number) => {
      return new Uint8Array([pageNumber, 0x50, 0x4e, 0x47])
    })
    mockedFitImage.mockResolvedValue(buildFittedImage())

    await pdfPageImages.renderPdfPageImages({
      ...renderParams,
      maxPdfRenderPages: 4,
      maxImageOutputBytes: 40_000,
    })

    // 40,000 / 4 pages = 10,000 per page
    expect(mockedFitImage).toHaveBeenCalledTimes(4)
    for (const pageNumber of [1, 2, 3, 4]) {
      expect(mockedFitImage).toHaveBeenNthCalledWith(pageNumber, {
        buffer: Buffer.from([pageNumber, 0x50, 0x4e, 0x47]),
        budgetBytes: 10_000,
      })
    }
  })

  it("renders through the opened document proxy, which carries the font configuration", async () => {
    const proxy = setupProxy({ numPages: 1 })
    mockRenderPageAsImage.mockResolvedValue(new Uint8Array(1_000))
    mockedFitImage.mockResolvedValue(buildFittedImage())

    await pdfPageImages.renderPdfPageImages(renderParams)

    // Rendering from raw bytes instead would silently rebuild an unconfigured document.
    expect(mockRenderPageAsImage).toHaveBeenCalledExactlyOnceWith(proxy, 1, {
      canvasImport: mockCanvasImport,
      scale: 2,
    })
  })

  it("records a failed page with its error and cause and renders the next one", async () => {
    setupProxy({ numPages: 3, title: "Partial" })
    mockRenderPageAsImage.mockResolvedValue(new Uint8Array(5_000))
    const fitted = buildFittedImage()
    mockedFitImage
      .mockResolvedValueOnce(fitted)
      .mockRejectedValueOnce(
        new Error("could not decode image", {
          cause: new Error("Input image exceeds pixel limit"),
        }),
      )
      .mockResolvedValueOnce(fitted)

    const result = await pdfPageImages.renderPdfPageImages({
      ...renderParams,
      maxPdfRenderPages: 3,
    })

    expect(result).toEqual({
      pages: [
        { pageNumber: 1, fitted, originalBytes: 5_000 },
        { pageNumber: 3, fitted, originalBytes: 5_000 },
      ],
      title: "Partial",
      totalPages: 3,
      pageFailures: [
        {
          pageNumber: 2,
          error: "[Error]: could not decode image",
          cause: "[Error]: Input image exceeds pixel limit",
        },
      ],
    })
  })

  it("returns no pages and every failure when no page renders, without throwing", async () => {
    setupProxy({ numPages: 2 })
    mockRenderPageAsImage.mockRejectedValue(new Error("render failed"))

    const result = await pdfPageImages.renderPdfPageImages({
      ...renderParams,
      maxPdfRenderPages: 2,
    })

    expect(result).toEqual({
      pages: [],
      title: undefined,
      totalPages: 2,
      pageFailures: [
        { pageNumber: 1, error: "[Error]: render failed" },
        { pageNumber: 2, error: "[Error]: render failed" },
      ],
    })
    expect(mockDestroy).toHaveBeenCalledOnce()
  })

  it("renders nothing for a PDF with no pages", async () => {
    setupProxy({ numPages: 0 })

    const result = await pdfPageImages.renderPdfPageImages(renderParams)

    expect(result).toEqual({ pages: [], title: undefined, totalPages: 0, pageFailures: [] })
    expect(mockRenderPageAsImage).not.toHaveBeenCalled()
    expect(mockDestroy).toHaveBeenCalledOnce()
  })

  it("destroys the document after rendering", async () => {
    setupProxy({ numPages: 1 })
    mockRenderPageAsImage.mockResolvedValue(new Uint8Array(1_000))
    mockedFitImage.mockResolvedValue(buildFittedImage())

    await pdfPageImages.renderPdfPageImages(renderParams)

    expect(mockDestroy).toHaveBeenCalledOnce()
  })
})

describe("renderPdfPageImages — freeing each page", () => {
  it("cleans up the document after every page, a failed one included", async () => {
    setupProxy({ numPages: 3 })
    mockedFitImage.mockResolvedValue(buildFittedImage())
    // Renders and cleanups in the order they happen, so each cleanup is seen to follow its page.
    const calls: string[] = []
    mockRenderPageAsImage.mockImplementation(async (_proxy: unknown, pageNumber: number) => {
      calls.push(`render ${pageNumber}`)

      if (pageNumber === 2) throw new Error("render failed")
      return new Uint8Array(1_000)
    })
    mockCleanup.mockImplementation(async () => {
      calls.push("cleanup")
    })

    await pdfPageImages.renderPdfPageImages({ ...renderParams, maxPdfRenderPages: 3 })

    expect(calls).toEqual(["render 1", "cleanup", "render 2", "cleanup", "render 3"])
  })

  it("leaves the last page to the document's destroy, so a refused cleanup there stops nothing", async () => {
    setupProxy({ numPages: 2 })
    mockRenderPageAsImage.mockResolvedValue(new Uint8Array(1_000))
    mockedFitImage.mockResolvedValue(buildFittedImage())
    mockCleanup.mockRejectedValue(new Error("startCleanup: Page 2 is currently rendering."))

    const result = await pdfPageImages.renderPdfPageImages({
      ...renderParams,
      maxPdfRenderPages: 1,
    })

    expect(result).toStrictEqual({
      pages: [{ pageNumber: 1, fitted: buildFittedImage(), originalBytes: 1_000 }],
      title: undefined,
      totalPages: 2,
      pageFailures: [],
    })
    expect(mockCleanup).not.toHaveBeenCalled()
    expect(mockDestroy).toHaveBeenCalledOnce()
  })

  it("ends the render after a refused cleanup, keeping the page it fitted", async () => {
    setupProxy({ numPages: 3 })
    mockRenderPageAsImage.mockResolvedValue(new Uint8Array(1_000))
    const fitted = buildFittedImage()
    mockedFitImage.mockResolvedValue(fitted)
    mockCleanup.mockRejectedValueOnce(new Error("startCleanup: Page 1 is currently rendering."))

    const result = await pdfPageImages.renderPdfPageImages({
      ...renderParams,
      maxPdfRenderPages: 3,
    })

    expect(result).toEqual({
      pages: [{ pageNumber: 1, fitted, originalBytes: 1_000 }],
      title: undefined,
      totalPages: 3,
      pageFailures: [],
      stop: {
        reason: "cleanup",
        afterPage: 1,
        error: "[Error]: startCleanup: Page 1 is currently rendering.",
      },
    })
    expect(mockRenderPageAsImage).toHaveBeenCalledTimes(1)
    expect(mockDestroy).toHaveBeenCalledOnce()
  })
})

describe("renderPdfPageImages — the time left before the deadline", () => {
  /** A clock that each page render moves forward by that page's duration, in milliseconds. */
  const advancingClock = (pageDurationsMs: readonly number[]) => {
    // The clock is shared state the renders and the loop both read, in order.
    let nowMs = 0
    mockRenderPageAsImage.mockImplementation(async (_proxy: unknown, pageNumber: number) => {
      nowMs += pageDurationsMs[pageNumber - 1] ?? 0
      return new Uint8Array(1_000)
    })
    return () => nowMs
  }

  /** The pages a render with the advancing clock returns, each a 1,000-byte PNG fitted alike. */
  const renderedPages = (pageNumbers: readonly number[]) => {
    return pageNumbers.map((pageNumber) => {
      return { pageNumber, fitted: buildFittedImage(), originalBytes: 1_000 }
    })
  }

  it("starts a page only when one and a half times the slowest page so far still fits", async () => {
    setupProxy({ numPages: 5 })
    mockedFitImage.mockResolvedValue(buildFittedImage())
    // Pages of 2 s each. Before page 3 the clock reads 4 s: 4 + 1.5 × 2 + 0.5 = 7.5 s, before the
    // 8 s deadline, so page 3 starts. Before page 4 it reads 6 s: 6 + 3 + 0.5 = 9.5 s, past it.
    const now = advancingClock([2_000, 2_000, 2_000, 2_000, 2_000])

    const result = await pdfPageImages.renderPdfPageImages({
      ...renderParams,
      deadlineAt: 8_000,
      now,
    })

    expect(result).toStrictEqual({
      pages: renderedPages([1, 2, 3]),
      title: undefined,
      totalPages: 5,
      pageFailures: [],
      stop: { reason: "time", afterPage: 3 },
    })
    expect(mockRenderPageAsImage).toHaveBeenCalledTimes(3)
  })

  // Before page 2 the clock reads the first page's duration D, so the predicted end is
  // D + 1.5 × D + 0.5 s. Two durations pin both the factor and the reserve.
  it.each([
    {
      label: "a 1 s page predicts 3 s, which a 3 s deadline refuses",
      firstPageMs: 1_000,
      deadlineAt: 3_000,
      renderedPageNumbers: [1],
      stop: { reason: "time", afterPage: 1 },
    },
    {
      label: "a 1 s page predicts 3 s, which a 3.001 s deadline allows",
      firstPageMs: 1_000,
      deadlineAt: 3_001,
      renderedPageNumbers: [1, 2],
      stop: undefined,
    },
    {
      label: "a 2 s page predicts 5.5 s, which a 5.5 s deadline refuses",
      firstPageMs: 2_000,
      deadlineAt: 5_500,
      renderedPageNumbers: [1],
      stop: { reason: "time", afterPage: 1 },
    },
    {
      label: "a 2 s page predicts 5.5 s, which a 5.501 s deadline allows",
      firstPageMs: 2_000,
      deadlineAt: 5_501,
      renderedPageNumbers: [1, 2],
      stop: undefined,
    },
  ])(
    "starts the next page only when its predicted end is before the deadline: $label",
    async ({ firstPageMs, deadlineAt, renderedPageNumbers, stop }) => {
      setupProxy({ numPages: 2 })
      mockedFitImage.mockResolvedValue(buildFittedImage())
      const now = advancingClock([firstPageMs, 1_000])

      const result = await pdfPageImages.renderPdfPageImages({ ...renderParams, deadlineAt, now })

      expect(result).toStrictEqual({
        pages: renderedPages(renderedPageNumbers),
        title: undefined,
        totalPages: 2,
        pageFailures: [],
        ...(stop ? { stop } : {}),
      })
    },
  )

  it("predicts the next page from the slowest page so far, not the latest one", async () => {
    setupProxy({ numPages: 3 })
    mockedFitImage.mockResolvedValue(buildFittedImage())
    // Before page 3 the clock reads 4 s. From the 3 s first page: 4 + 4.5 + 0.5 = 9 s, past the
    // 8.5 s deadline. From the 1 s second page it would be 6 s, and page 3 would start.
    const now = advancingClock([3_000, 1_000, 1_000])

    const result = await pdfPageImages.renderPdfPageImages({
      ...renderParams,
      deadlineAt: 8_500,
      now,
    })

    expect(result).toStrictEqual({
      pages: renderedPages([1, 2]),
      title: undefined,
      totalPages: 3,
      pageFailures: [],
      stop: { reason: "time", afterPage: 2 },
    })
  })

  it("keeps a page that starts before the predicted cutoff and ends after the deadline", async () => {
    setupProxy({ numPages: 3 })
    mockedFitImage.mockResolvedValue(buildFittedImage())
    // Page 1 takes 1 s; before page 2 the clock reads 1 s: 1 + 1.5 + 0.5 = 3 s, before the 4 s
    // deadline, so page 2 starts, then runs 5 s, past the deadline the parent enforces.
    const now = advancingClock([1_000, 5_000, 1_000])

    const result = await pdfPageImages.renderPdfPageImages({
      ...renderParams,
      deadlineAt: 4_000,
      now,
    })

    expect(result).toStrictEqual({
      pages: renderedPages([1, 2]),
      title: undefined,
      totalPages: 3,
      pageFailures: [],
      stop: { reason: "time", afterPage: 2 },
    })
  })

  it("always tries the first page, even past the deadline", async () => {
    setupProxy({ numPages: 2 })
    mockedFitImage.mockResolvedValue(buildFittedImage())
    const now = advancingClock([1_000, 1_000])

    const result = await pdfPageImages.renderPdfPageImages({ ...renderParams, deadlineAt: -1, now })

    expect(result).toStrictEqual({
      pages: renderedPages([1]),
      title: undefined,
      totalPages: 2,
      pageFailures: [],
      stop: { reason: "time", afterPage: 1 },
    })
  })

  it("renders every page with no stop when the deadline is far off", async () => {
    setupProxy({ numPages: 3 })
    mockedFitImage.mockResolvedValue(buildFittedImage())
    const now = advancingClock([2_000, 2_000, 2_000])

    const result = await pdfPageImages.renderPdfPageImages({ ...renderParams, now })

    expect(result).toStrictEqual({
      pages: renderedPages([1, 2, 3]),
      title: undefined,
      totalPages: 3,
      pageFailures: [],
    })
  })
})
