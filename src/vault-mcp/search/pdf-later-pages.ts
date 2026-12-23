/** Reads the pages of a long PDF that its first index read left out, and stores their text as deep
 *  parts, which keyword search reads when no file's search row matches.
 *
 *  The first read of a PDF fills its search row, and the startup pass and the file watcher publish
 *  and embed that row themselves. Everything after it happens here, in one queue that works through
 *  one PDF at a time:
 *  - the extractor's child serves index requests oldest first, and only one request for later pages
 *    is ever waiting there, so a PDF's first read waits for at most one of them;
 *  - each read's text is stored as it arrives, so the server never holds a whole long PDF. */

import type { Logger } from "../../logger.js"
import { describeErrorForLog } from "../../utils/describe-error.js"
import { getUtf8BytePrefix } from "../../utils/get-utf8-byte-prefix.js"
import type { PdfIndexRead } from "../obsidian-markdown/pdf.js"
import type { PdfExtractor } from "../vault-operations/pdf-extractor.js"
import { MAX_KEYWORD_INDEXED_FILE_TEXT_BYTES } from "./search-row-text.js"

/** A PDF whose first read is published. */
export type PublishedPdf = Readonly<{
  path: string
  /** The page the first read said to go on from; undefined when it read the whole PDF. */
  nextPage: number | undefined
  /** The size of the first read's text, which counts toward what search keeps of the file. */
  firstReadBytes: number
  /** The version of the search row the first read filled. Reading ends once a later write or a
   *  removal replaces it, because that change clears the file's deep parts and a changed PDF is
   *  queued again. */
  sourceVersion: symbol
  pdfExtractor: Pick<PdfExtractor, "extractForIndex">
}>

type PdfLaterPages = {
  /** Queues a PDF, unless its first read left no page out. The promise resolves once its later
   *  pages are stored, and never rejects: a failure is logged, and what was stored before it stays. */
  add: (pdf: PublishedPdf, logger: Logger) => Promise<void>
  /** Holds every PDF whose turn has not come until the work settles. */
  startAfter: (work: Promise<unknown>) => void
}

export const createPdfLaterPages = (params: {
  isScheduledVersionCurrent: (row: { sourcePath: string; scheduledVersion: symbol }) => boolean
  /** Appends text to the file's deep parts, after the parts already stored. */
  appendDeepText: (deepText: { path: string; text: string }) => void
}): PdfLaterPages => {
  const { isScheduledVersionCurrent, appendDeepText } = params

  /** The next stretch of pages, or undefined when reading ends here: the read failed, which is
   *  logged, or a newer request for the PDF or shutdown cancelled it. */
  const readFromPage = async (
    params: { pdf: PublishedPdf; firstPage: number },
    logger: Logger,
  ): Promise<PdfIndexRead | undefined> => {
    const { pdf, firstPage } = params

    try {
      const extraction = await pdf.pdfExtractor.extractForIndex(
        { path: pdf.path, firstPage },
        logger,
      )

      return extraction.status === "extracted" ? extraction.result : undefined
    } catch (error) {
      logger.warn("PDF's later pages could not be read", {
        path: pdf.path,
        firstPage,
        ...describeErrorForLog(error),
      })
      return undefined
    }
  }

  /** Whether the text was stored; a failure is logged. */
  const storeText = (params: { path: string; text: string }, logger: Logger): boolean => {
    try {
      appendDeepText(params)
      return true
    } catch (error) {
      logger.warn("PDF's later pages could not be stored", {
        path: params.path,
        ...describeErrorForLog(error),
      })
      return false
    }
  }

  const readLaterPages = async (pdf: PublishedPdf, logger: Logger): Promise<void> => {
    const scheduledSearchRow = { sourcePath: pdf.path, scheduledVersion: pdf.sourceVersion }

    // Both advance with each read
    let nextPage = pdf.nextPage
    let textBytes = pdf.firstReadBytes

    while (nextPage && textBytes < MAX_KEYWORD_INDEXED_FILE_TEXT_BYTES) {
      // The row can be replaced while the PDF waits for its turn
      if (!isScheduledVersionCurrent(scheduledSearchRow)) return

      const read = await readFromPage({ pdf, firstPage: nextPage }, logger)

      // No await separates this check from the write, so text of a replaced PDF is never stored
      if (!read || !isScheduledVersionCurrent(scheduledSearchRow)) return

      const keptText = getUtf8BytePrefix(read.text, MAX_KEYWORD_INDEXED_FILE_TEXT_BYTES - textBytes)

      if (keptText && !storeText({ path: pdf.path, text: keptText }, logger)) return

      textBytes += Buffer.byteLength(read.text, "utf8")
      nextPage = read.nextPage
    }

    logger.debug("read a PDF's later pages", { path: pdf.path, textBytes })
  }

  // A promise chain is the queue: each PDF starts from the one before it. readLaterPages settles
  // every failure itself, so no link of the chain rejects.
  let lastTurn: Promise<unknown> = Promise.resolve()

  return {
    add: (pdf, logger) => {
      if (!pdf.nextPage) return Promise.resolve()

      const currentTurn = lastTurn.then(() => readLaterPages(pdf, logger))
      lastTurn = currentTurn
      return currentTurn
    },
    startAfter: (work) => {
      lastTurn = Promise.allSettled([lastTurn, work])
    },
  }
}
