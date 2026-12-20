import { writeFile } from "node:fs/promises"
import { logger } from "../../logger.js"
import { describeError, describeErrorRelativeTo } from "../../utils/describe-error.js"
import { fitImageToByteBudget, limitSharpMemoryUse } from "../../utils/fit-image-to-byte-budget.js"
import type { FittedImage } from "../../utils/fit-image-to-byte-budget.js"
import { getUtf8BytePrefix } from "../../utils/get-utf8-byte-prefix.js"
import { isErrnoException } from "../../utils/is-errno-exception.js"
import {
  extractPdfIndexText,
  extractPdfText,
  MAX_INDEXED_PDF_BYTES,
  toPdfData,
} from "../obsidian-markdown/pdf.js"
import { readVisibleStoredPath } from "./stored-path.js"
import { assertNotMarkdownNote, resolveStoredPath, vaultFs } from "./vault-filesystem.js"
import { buildPdfTextResult, describePdfOpenFailure } from "./asset-text.js"
import { pdfPageImages } from "./pdf-page-images.js"
import {
  isToolRead,
  pdfRequestSchema,
  type FittedImageReply,
  type PdfRequest,
  type PdfReply,
} from "./pdf-extraction-protocol.js"

/**
 * The PDF extraction child process: it extracts PDF text, renders raw PDF pages and fits images,
 * the work that parses untrusted files. The parent (`pdf-extractor.ts`) spawns it, sends one
 * request at a time over IPC and waits for the reply before sending the next; this process reads
 * the file, does the work and replies with the result or the error. The parent discards this
 * process's stdout and stderr and sets `LOG_DIR=none`, so its logger writes nowhere; anything
 * worth logging travels in a reply for the parent to log.
 */

// Prefer the disposable child as a victim during host memory pressure.
const CHILD_OOM_SCORE_ADJUSTMENT = "1000"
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

/** Sends a reply to the parent. A parent that has gone has nothing to reply to, so this process
 *  exits instead, with 0 because no parent is left to read a crash. */
const sendReply = (reply: PdfReply): void => {
  if (!process.connected || !process.send) process.exit(0)
  process.send(reply, (error) => {
    if (error) process.exit(0)
  })
}

/** Extracts the PDF's text. When pdfjs cannot open the file at all (password-protected, or not
 *  a PDF), the error becomes the server's own message; other failures pass through. */
const extractTextOrDescribeOpenFailure = async (params: {
  extractText: typeof extractPdfText
  path: string
  pdfData: Uint8Array
  fileBytes: number
}) => {
  const { extractText, path, pdfData, fileBytes } = params
  try {
    return await extractText(pdfData)
  } catch (error) {
    const openFailureMessage = describePdfOpenFailure({ error, path, fileBytes })

    if (openFailureMessage) throw new Error(openFailureMessage, { cause: error })
    throw error
  }
}

/** Reads the file a request names. A tool read first repeats readAssetContent's check of the names
 *  the file is stored under, refusing a hidden entry or a note: the file can change during the
 *  minute the request may wait in the queue, and a mount can open a hidden entry or a note under
 *  another spelling. An index read skips the check, because its path comes from the vault's own
 *  listing. */
const readRequestedFile = async (request: PdfRequest) => {
  const { vaultPath, path } = request

  if (isToolRead(request)) {
    const fullPath = resolveStoredPath(vaultPath, path)
    const storedPath = await readVisibleStoredPath({ vaultPath, fullPath })
    assertNotMarkdownNote({ resolvedPath: storedPath.names.join("/"), path })
  }

  // readAsset requires a logger; this one writes nowhere (see the header).
  const requestLogger = logger.child({ extractionRequestId: request.requestId })
  return vaultFs.readAsset({ vaultPath, path, maxBytes: request.maxFileBytes }, requestLogger)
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
      const result = await extractTextOrDescribeOpenFailure({
        extractText: extractPdfIndexText,
        path: request.path,
        pdfData: toPdfData(asset.buffer),
        fileBytes: asset.bytes,
      })
      // Index extraction stops after the page that reaches MAX_INDEXED_PDF_BYTES, so its text can
      // run past the cap by one page. The cut happens here so the parent never receives more than
      // it indexes.
      const text = getUtf8BytePrefix(result.text, MAX_INDEXED_PDF_BYTES)
      return { kind: "index-result", requestId, result: { ...result, text } }
    }
    case "read": {
      const result = await extractTextOrDescribeOpenFailure({
        extractText: extractPdfText,
        path: request.path,
        pdfData: toPdfData(asset.buffer),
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
      return {
        kind: "pages-result",
        requestId,
        result: {
          ...pageImages,
          pages,
          // The reply type's arrays are mutable, so the read-only list is copied into one.
          pageFailures: [...pageImages.pageFailures],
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
    name: error instanceof Error ? error.name : "Error",
    message: description.replace(FORMATTED_ERROR_NAME_PREFIX, ""),
    ...(errorCause !== undefined ? { cause: describeError(errorCause) } : {}),
    ...(systemError ? { systemError } : {}),
  }
}

/** Never throws, because every error becomes a failure reply the parent can rebuild. */
export const serveRequest = async (request: PdfRequest): Promise<PdfReply> => {
  try {
    return await replyToRequest(request)
  } catch (error) {
    return errorToFailureReply({ error, request })
  }
}

const requestOomPreference = async (): Promise<
  | { oomPreference: "applied" | "unsupported" }
  | { oomPreference: "unavailable"; oomPreferenceError: string }
> => {
  if (process.platform !== "linux") return { oomPreference: "unsupported" }
  try {
    await writeFile("/proc/self/oom_score_adj", CHILD_OOM_SCORE_ADJUSTMENT)
    return { oomPreference: "applied" }
  } catch (error) {
    // Reported through the ready reply, for the parent to log.
    return { oomPreference: "unavailable", oomPreferenceError: describeError(error) }
  }
}

const main = async (): Promise<void> => {
  // Before the first request, so every image this process decodes runs with them.
  limitSharpMemoryUse()
  const preference = await requestOomPreference()
  // With the parent gone, nobody would kill this process at the parent's deadline, so it exits.
  process.on("disconnect", () => process.exit(0))
  // The parent sends one request at a time, so one handler runs at a time.
  process.on("message", async (message: unknown) => {
    const parsed = pdfRequestSchema.safeParse(message)

    // A message outside the protocol did not come from this module's parent; exit 1, and the
    // parent fails its active request on the exit.
    if (!parsed.success) process.exit(1)
    sendReply(await serveRequest(parsed.data))
  })
  // Sent after the listeners exist, so a request that follows it at once is not missed.
  sendReply({ kind: "ready", ...preference })
}

// Only when this file is the process's entry, so tests can import serveRequest without starting a
// child's message loop.
if (import.meta.main) await main()
