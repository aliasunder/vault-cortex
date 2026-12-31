import { logger } from "../../logger.js"
import { describeError, describeErrorRelativeTo } from "../../utils/describe-error.js"
import { fitImageToByteBudget } from "../../utils/fit-image-to-byte-budget.js"
import type { FittedImage } from "../../utils/fit-image-to-byte-budget.js"
import { getUtf8BytePrefix } from "../../utils/get-utf8-byte-prefix.js"
import { isErrnoException } from "../../utils/is-errno-exception.js"
import {
  extractPdfIndexText,
  extractPdfText,
  MAX_INDEX_RESULT_BYTES,
  toPdfData,
} from "../obsidian-markdown/pdf.js"
import { leadsToServerFolder } from "./server-folders.js"
import { readVisibleStoredPath } from "./stored-path.js"
import { assertNotMarkdownNote, resolveStoredPath, vaultFs } from "./vault-filesystem.js"
import { buildPdfTextResult, describePdfOpenFailure } from "./asset-text.js"
import { pdfPageImages } from "./pdf-page-images.js"
import {
  capErrorText,
  isToolRead,
  type FittedImageReply,
  type PdfRequest,
  type PdfReply,
} from "./pdf-extraction-protocol.js"

/**
 * Serves one request inside the PDF extraction child (`pdf-extraction-child.ts`): reads the file
 * the request names, extracts its text, renders its pages or fits the image, and returns the
 * reply. Every error becomes a failure reply the parent can rebuild.
 */

/** Matches a bracketed error name followed by a colon at the start of a formatted error. */
const FORMATTED_ERROR_NAME_PREFIX = /^\[[^\]]+\]: /

/** The errno code and syscall of an error that names one, so the parent can rebuild an error
 *  whose path and remedy text match an in-process failure. */
const getSystemErrorDetails = (error: unknown): { code: string; syscall: string } | undefined => {
  if (!isErrnoException(error)) return undefined
  const { syscall } = error

  if (typeof syscall !== "string") return undefined
  return { code: error.code, syscall }
}

/** Runs one extraction. When pdfjs cannot open the file at all (password-protected, or not
 *  a PDF), the error becomes the server's own message; other failures pass through. */
const extractTextOrDescribeOpenFailure = async <Extracted>(params: {
  extractText: () => Promise<Extracted>
  path: string
  fileBytes: number
}): Promise<Extracted> => {
  const { extractText, path, fileBytes } = params
  try {
    return await extractText()
  } catch (error) {
    const openFailureMessage = describePdfOpenFailure({ error, path, fileBytes })

    if (openFailureMessage) throw new Error(openFailureMessage, { cause: error })
    throw error
  }
}

/** Reads the file a request names. A tool read first repeats readAssetContent's check of the names
 *  the file is stored under, refusing a hidden entry or a note: the file can change during the
 *  minute the request may wait in the queue, and a mount can open a hidden entry or a note under
 *  another spelling. An index read skips the names, because its path comes from the vault's own
 *  listing, but the file can still become a link to the server's own files while the request waits. */
const readRequestedFile = async (request: PdfRequest) => {
  const { vaultPath, path } = request
  const fullPath = resolveStoredPath(vaultPath, path)

  if (isToolRead(request)) {
    const storedPath = await readVisibleStoredPath({ vaultPath, fullPath })
    assertNotMarkdownNote({ resolvedPath: storedPath.names.join("/"), path })
  } else if (leadsToServerFolder(fullPath)) {
    throw new Error(`path traversal blocked: "${path}" follows a link to the server's own files`)
  }

  // readAsset requires a logger. In the child it writes nowhere, because the parent starts the
  // child with LOG_DIR=none.
  const requestLogger = logger.child({ extractionRequestId: request.requestId })
  return vaultFs.readAsset({ vaultPath, path, maxBytes: request.maxFileBytes }, requestLogger)
}

/** A page failure or render stop with its error text cut by capErrorText. */
const capRenderErrorText = <Described extends { error: string; cause?: string | undefined }>(
  described: Described,
): Described => {
  const { cause } = described

  return {
    ...described,
    error: capErrorText(described.error),
    ...(cause === undefined ? {} : { cause: capErrorText(cause) }),
  }
}

const toFittedImageReply = (fitted: FittedImage): FittedImageReply => {
  return { ...fitted, data: fitted.data.toString("base64") }
}

/** Does the request's work and returns its reply. A failure throws; serveRequest turns it into a
 *  failure reply. */
const replyToRequest = async (request: PdfRequest): Promise<PdfReply> => {
  const { requestId } = request
  const asset = await readRequestedFile(request)

  switch (request.kind) {
    case "index": {
      const pdfData = toPdfData(asset.buffer)
      const result = await extractTextOrDescribeOpenFailure({
        extractText: () => extractPdfIndexText({ pdfData, firstPage: request.firstPage }),
        path: request.path,
        fileBytes: asset.bytes,
      })
      // One page can expand far past the read's own byte limit. The cut happens here so the parent
      // never receives more than search keeps of a file. A cut read names no next page, because
      // its text already holds all of that.
      const text = getUtf8BytePrefix(result.text, MAX_INDEX_RESULT_BYTES)
      const textWasCut = text.length < result.text.length
      const nextPage = textWasCut ? undefined : result.nextPage
      return { kind: "index-result", requestId, result: { ...result, text, nextPage } }
    }
    case "read": {
      const pdfData = toPdfData(asset.buffer)
      const result = await extractTextOrDescribeOpenFailure({
        extractText: () => extractPdfText(pdfData),
        path: request.path,
        fileBytes: asset.bytes,
      })
      const textResult = buildPdfTextResult({
        ...result,
        path: request.path,
        fileBytes: asset.bytes,
        startLine: request.startLine,
        limit: request.limit,
      })
      return { kind: "read-result", requestId, result: textResult }
    }
    case "image": {
      const fitted = await fitImageToByteBudget({
        buffer: asset.buffer,
        budgetBytes: request.maxImageOutputBytes,
      })
      return {
        kind: "image-result",
        requestId,
        result: { fitted: toFittedImageReply(fitted), fileBytes: asset.bytes },
      }
    }
    case "pages": {
      const pageImages = await pdfPageImages.renderPdfPageImages({
        pdfData: toPdfData(asset.buffer),
        path: request.path,
        fileBytes: asset.bytes,
        maxPdfRenderPages: request.maxPdfRenderPages,
        maxImageOutputBytes: request.maxImageOutputBytes,
        deadlineAt: request.deadlineAt,
      })
      const pages = pageImages.pages.map((page) => ({
        ...page,
        fitted: toFittedImageReply(page.fitted),
      }))
      const { stop } = pageImages
      return {
        kind: "pages-result",
        requestId,
        result: {
          ...pageImages,
          pages,
          pageFailures: pageImages.pageFailures.map(capRenderErrorText),
          ...(stop?.reason === "cleanup" ? { stop: capRenderErrorText(stop) } : {}),
          fileBytes: asset.bytes,
        },
      }
    }
  }
}

/** The error as a reply the parent can rebuild into the error a tool handler would have seen. */
const errorToFailureReply = (params: { error: unknown; request: PdfRequest }): PdfReply => {
  const { error, request } = params
  // The formatter is used for its vault-relative path rewrite; the name it prepends is sent as
  // its own field instead, so it is stripped off the message.
  const description = describeErrorRelativeTo({ error, directory: request.vaultPath })
  const systemError = getSystemErrorDetails(error)
  const errorCause = error instanceof Error ? error.cause : undefined

  return {
    kind: "failure",
    requestId: request.requestId,
    name: capErrorText(error instanceof Error ? error.name : "Error"),
    message: capErrorText(description.replace(FORMATTED_ERROR_NAME_PREFIX, "")),
    ...(errorCause !== undefined ? { cause: capErrorText(describeError(errorCause)) } : {}),
    ...(systemError ? { systemError } : {}),
  }
}

/** Never throws, because every error becomes a failure reply the parent can rebuild. */
const serveRequest = async (request: PdfRequest): Promise<PdfReply> => {
  try {
    return await replyToRequest(request)
  } catch (error) {
    return errorToFailureReply({ error, request })
  }
}

/** The request handling the extraction child runs for each message. */
export const pdfExtractionRequests = {
  serveRequest,
}
