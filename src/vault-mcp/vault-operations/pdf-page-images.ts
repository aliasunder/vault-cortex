import { DateTime } from "luxon"
import { getMeta, renderPageAsImage } from "unpdf"
import type { PDFDocumentProxy } from "unpdf/pdfjs"
import { describeErrorForLog } from "../../utils/describe-error.js"
import { fitImageToByteBudget } from "../../utils/fit-image-to-byte-budget.js"
import { truncateToCodePointLimit } from "../../utils/truncate-to-code-point-limit.js"
import type { FittedImage } from "../../utils/fit-image-to-byte-budget.js"
import { canvasImport, createPdfDocumentProxy } from "../obsidian-markdown/pdf-engine.js"
import { describePdfOpenFailure } from "./asset-text.js"
import { capErrorText } from "./pdf-extraction-protocol.js"

/**
 * This module renders a PDF's first pages as images fitted to a byte budget, the work behind a
 * raw PDF read.
 * The PDF extraction child runs it, so a crafted page meets the child's memory and time limits
 * rather than the server's. It returns what it rendered and why any page is missing, and throws
 * only when the PDF cannot be opened.
 */

export type RenderedPdfPage = Readonly<{
  fitted: FittedImage
  pageNumber: number
  /** The page's PNG rendering before fitting, in bytes; an image result's
   *  originalBytes is instead the file's size on disk. */
  originalBytes: number
}>

/** A page that failed, with its error as describeErrorForLog writes it, cut by capErrorText. */
type PdfPageFailure = Readonly<{ pageNumber: number; error: string; cause?: string | undefined }>

/** Why rendering ended before the last page it was asked for. */
type PdfRenderStop =
  /** The next page would likely not have finished before the request's deadline. */
  | Readonly<{ reason: "time"; afterPage: number }>
  /** pdf.js refused to free the last page's resources, so the next page would have started on
   *  top of them. */
  | Readonly<{ reason: "cleanup"; afterPage: number; error: string; cause?: string | undefined }>

export type PdfPageImages = Readonly<{
  pages: ReadonlyArray<RenderedPdfPage>
  title: string | undefined
  totalPages: number
  pageFailures: ReadonlyArray<PdfPageFailure>
  stop?: PdfRenderStop | undefined
}>

/** Render scale for PDF page images — 2.0 produces 1224×1584px for US Letter
 *  (close to fitImageToByteBudget's 1568px long-edge cap), giving sharp text
 *  after JPEG compression without wasting pixels that fitImageToByteBudget
 *  would discard anyway. */
const PDF_RENDER_SCALE = 2.0

// A page is started only when it would finish before the deadline even if it ran this many times
// as long as the slowest page so far. The margin is a judgment, not a measured bound: in the
// measured scanned PDFs the slowest page took 1.7 to 1.9 times the median one, and a page that
// runs past the prediction is still stopped by the deadline.
const NEXT_PAGE_TIME_FACTOR = 1.5

// The title goes into the read's result text unmetered, and a PDF can carry a title of megabytes.
// No real document title comes near this length.
const PDF_TITLE_CODE_POINT_LIMIT = 1000

/** Matches control characters and line breaks, which would let a title add lines to the read's
 *  metadata text. */
const CONTROL_CHARACTER_AND_LINE_BREAK_RUNS = /[\p{Cc}\p{Zl}\p{Zp}]+/gu

// Time kept back from the deadline for the reply to reach the server and for the document to be
// destroyed after the last page.
const REPLY_RESERVE_MS = 500

/** The error as describeErrorForLog writes it, each part cut by capErrorText. */
const describeRenderError = (error: unknown): { error: string; cause?: string } => {
  const { error: errorText, cause } = describeErrorForLog(error)

  return cause === undefined
    ? { error: capErrorText(errorText) }
    : { error: capErrorText(errorText), cause: capErrorText(cause) }
}

/** pdf.js's refusal to open the file is rethrown as the server's own message,
 *  with pdf.js's error as the cause. */
const openPdfDocument = async (params: {
  pdfData: Uint8Array
  path: string
  fileBytes: number
}) => {
  try {
    return await createPdfDocumentProxy(params.pdfData)
  } catch (error) {
    const openFailureMessage = describePdfOpenFailure({
      error,
      path: params.path,
      fileBytes: params.fileBytes,
    })

    if (!openFailureMessage) throw error
    throw new Error(openFailureMessage, { cause: error })
  }
}

/** True when a page that runs NEXT_PAGE_TIME_FACTOR times the slowest one so far would still
 *  finish, with the reply reserve, before the deadline. */
const hasTimeForNextPage = (params: {
  now: number
  slowestPageMs: number
  deadlineAt: number
}): boolean => {
  const predictedEnd = params.now + NEXT_PAGE_TIME_FACTOR * params.slowestPageMs + REPLY_RESERVE_MS
  return predictedEnd < params.deadlineAt
}

/** Renders one page at PDF_RENDER_SCALE and fits it to the page's share of the budget. */
const renderPage = async (params: {
  proxy: PDFDocumentProxy
  pageNumber: number
  perPageBudget: number
}): Promise<RenderedPdfPage> => {
  const pngBytes = await renderPageAsImage(params.proxy, params.pageNumber, {
    canvasImport,
    scale: PDF_RENDER_SCALE,
  })
  const pngBuffer = Buffer.from(pngBytes)
  const fitted = await fitImageToByteBudget({
    buffer: pngBuffer,
    budgetBytes: params.perPageBudget,
  })
  return { pageNumber: params.pageNumber, fitted, originalBytes: pngBuffer.length }
}

/**
 * Renders up to `maxPdfRenderPages` pages, one at a time, so only one page's images are in
 * memory: pdf.js keeps a page's decoded images until the document is cleaned up, so the document
 * is cleaned up before every page after the first.
 * - A page that fails is recorded in pageFailures and the next page still renders.
 * - Page 1 is always tried; a later page starts only when hasTimeForNextPage says it would finish
 *   before `deadlineAt`, a time on the clock `now` reads.
 * - A cleanup that pdf.js refuses ends the render with the pages finished so far: pdf.js refuses
 *   at the first page still rendering, before it frees anything, so later cleanups would fail too.
 */
const renderPdfPageImages = async (params: {
  pdfData: Uint8Array
  path: string
  fileBytes: number
  maxPdfRenderPages: number
  maxImageOutputBytes: number
  deadlineAt: number
  /** The clock `deadlineAt` is read on; tests pass a controlled one. */
  now?: () => number
}): Promise<PdfPageImages> => {
  const now = params.now ?? (() => DateTime.now().toMillis())
  const proxy = await openPdfDocument(params)
  try {
    const meta = await getMeta(proxy)
    const totalPages = proxy.numPages
    const pagesToRender = Math.min(totalPages, params.maxPdfRenderPages)
    const perPageBudget =
      pagesToRender > 0 ? Math.floor(params.maxImageOutputBytes / pagesToRender) : 0
    // Filled page by page; the loop's state (the slowest page so far, why it stopped) is
    // inherently sequential.
    const pages: RenderedPdfPage[] = []
    const pageFailures: PdfPageFailure[] = []
    let slowestPageMs = 0
    let stop: PdfRenderStop | undefined

    for (let pageNumber = 1; pageNumber <= pagesToRender; pageNumber++) {
      const isTooLate =
        pageNumber > 1 &&
        !hasTimeForNextPage({ now: now(), slowestPageMs, deadlineAt: params.deadlineAt })

      if (isTooLate) {
        stop = { reason: "time", afterPage: pageNumber - 1 }
        break
      }

      const pageStartedAt = now()
      try {
        pages.push(await renderPage({ proxy, pageNumber, perPageBudget }))
      } catch (error) {
        // fitImageToByteBudget wraps a page it cannot decode in a generic message, so the
        // decoder's reason is only in the cause, which describeErrorForLog keeps too
        pageFailures.push({ pageNumber, ...describeRenderError(error) })
      }
      slowestPageMs = Math.max(slowestPageMs, now() - pageStartedAt)

      // The last page needs no cleanup: the document is destroyed next, which frees it, and a
      // refused cleanup here would report a stop although no page was left to render.
      if (pageNumber === pagesToRender) break

      try {
        await proxy.cleanup()
      } catch (error) {
        stop = { reason: "cleanup", afterPage: pageNumber, ...describeRenderError(error) }
        break
      }
    }

    const title: unknown = meta.info.Title
    const singleLineTitle =
      typeof title === "string"
        ? truncateToCodePointLimit(
            title.replace(CONTROL_CHARACTER_AND_LINE_BREAK_RUNS, " "),
            PDF_TITLE_CODE_POINT_LIMIT,
          )
        : undefined

    return {
      pages,
      title: singleLineTitle,
      totalPages,
      pageFailures,
      ...(stop ? { stop } : {}),
    }
  } finally {
    await proxy.loadingTask.destroy()
  }
}

/** The raw PDF page rendering surface the extraction child runs. */
export const pdfPageImages = {
  renderPdfPageImages,
}
