/** Reads the pages of a long PDF that its first index read left out, and stores their text as deep
 *  parts (search-row-text.ts), which keyword search reads when no file's search row matches.
 *
 *  The first read of a PDF fills its search row, which the startup pass (runPdfPass in
 *  search-index.ts) and the file watcher publish and embed themselves. Later pages are never
 *  embedded, so search by meaning covers a PDF's first read only.
 *  - Each PDF has at most one read waiting or running. The extractor's queue serves every waiting
 *    first read ahead of it, and long PDFs in turn.
 *  - Each read's text is stored as it arrives, so the server never holds a whole long PDF. */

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
   *  read again from its first page. */
  sourceVersion: symbol
  /** Comes with each PDF, because the server creates the search index before the extractor. */
  pdfExtractor: Pick<PdfExtractor, "extractForIndex">
}>

/** Reads on in a PDF, unless its first read left no page out. The promise resolves once its later
 *  pages are stored, and never rejects: a failure is logged, and what was stored before it stays. */
type ReadPdfLaterPages = (pdf: PublishedPdf, logger: Logger) => Promise<void>

export const createPdfLaterPagesReader = (params: {
  isScheduledVersionCurrent: (row: { sourcePath: string; scheduledVersion: symbol }) => boolean
  /** Appends text to the file's deep parts, after the parts already stored. */
  appendDeepText: (deepText: { path: string; text: string }) => void
}): ReadPdfLaterPages => {
  const { isScheduledVersionCurrent, appendDeepText } = params

  const isRowCurrent = (pdf: PublishedPdf): boolean => {
    return isScheduledVersionCurrent({ sourcePath: pdf.path, scheduledVersion: pdf.sourceVersion })
  }

  /** The next stretch of pages, or undefined when reading ends here: the read failed, which is
   *  logged, or it was cancelled, by shutdown or by the watcher's `coalesce` request for the changed
   *  PDF. */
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
      // Removing a PDF, moving it or growing it past the byte cap fails the read it had waiting.
      // Search has already dropped that version, so there is nothing to warn about.
      if (!isRowCurrent(pdf)) {
        logger.debug("stopped reading a replaced PDF's later pages", {
          path: pdf.path,
          firstPage,
          ...describeErrorForLog(error),
        })
        return undefined
      }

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

  return async (pdf, logger) => {
    // The startup pass publishes every PDF's first read before it reads on in any of them, so this
    // PDF can have changed since its own first read
    if (!pdf.nextPage || !isRowCurrent(pdf)) return

    // Both advance with each read
    let nextPage: number | undefined = pdf.nextPage
    let textBytes = pdf.firstReadBytes

    while (nextPage && textBytes < MAX_KEYWORD_INDEXED_FILE_TEXT_BYTES) {
      const read = await readFromPage({ pdf, firstPage: nextPage }, logger)

      // No await separates this check from the write, so text of a replaced PDF is never stored.
      // The write does not wait for running tool calls as the re-read pass does before a large file,
      // because one read holds about 100 KiB of text, not up to 4 MiB.
      if (!read || !isRowCurrent(pdf)) return

      const keptText = getUtf8BytePrefix(read.text, MAX_KEYWORD_INDEXED_FILE_TEXT_BYTES - textBytes)

      // Empty when no page of the read has text, as in a run of scanned pages
      if (keptText && !storeText({ path: pdf.path, text: keptText }, logger)) return

      // Counts the text before the cut, which can end a few bytes short of the limit and would let
      // the loop ask for another read
      textBytes += Buffer.byteLength(read.text, "utf8")
      nextPage = read.nextPage
    }

    logger.debug("read a PDF's later pages", { path: pdf.path, textBytes })
  }
}
