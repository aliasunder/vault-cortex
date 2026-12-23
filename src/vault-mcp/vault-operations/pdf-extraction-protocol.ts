/** The zod schemas of the IPC requests and replies between the PDF extractor and its child, and
 *  the helpers that keep a message within them. */

import { z } from "zod"
import { truncateToCodePointLimit } from "../../utils/truncate-to-code-point-limit.js"

const requestIdSchema = z.number().int().nonnegative()

// A PDF can make pdf.js quote any string it holds in an error, so error text from the child is cut
// to this length before it is sent; a longer one breaks the protocol. The logger keeps an error's
// description to the same length, so a cut message loses nothing the parent's log would keep.
const MAX_ERROR_TEXT_CODE_POINTS = 4096
// A code point takes at most two UTF-16 units, which is what zod's max counts.
const errorTextSchema = z.string().max(MAX_ERROR_TEXT_CODE_POINTS * 2)

/** Error text the child sends, cut to MAX_ERROR_TEXT_CODE_POINTS with an ellipsis when longer. */
export const capErrorText = (text: string): string => {
  if (truncateToCodePointLimit(text, MAX_ERROR_TEXT_CODE_POINTS) === text) return text
  return truncateToCodePointLimit(text, MAX_ERROR_TEXT_CODE_POINTS - 1) + "…"
}

// The child's environment holds no vault settings, so the vault path and byte cap travel with each
// request.
const requestFields = {
  requestId: requestIdSchema,
  vaultPath: z.string(),
  path: z.string(),
  maxFileBytes: z.number().nonnegative(),
}

const imageOutputFields = {
  maxImageOutputBytes: z.number().int().positive(),
}

/** A request as a caller queues it, before the parent sends it to the child. */
const queuedRequestSchema = z.discriminatedUnion("kind", [
  z.object({
    kind: z.literal("index"),
    ...requestFields,
    /** The page the read starts at, counted from 1. */
    firstPage: z.number().int().positive(),
  }),
  z.object({
    kind: z.literal("read"),
    ...requestFields,
    startLine: z.number().optional(),
    limit: z.number().optional(),
  }),
  z.object({ kind: z.literal("image"), ...requestFields, ...imageOutputFields }),
  z.object({
    kind: z.literal("pages"),
    ...requestFields,
    ...imageOutputFields,
    maxPdfRenderPages: z.number().int().positive(),
  }),
])

// The parent stamps each request, when it sends it, with the deadline it enforces in epoch
// milliseconds, which both processes read from the same system clock; page rendering stops
// starting pages it would not finish by then.
export const pdfRequestSchema = queuedRequestSchema.and(z.object({ deadlineAt: z.number() }))

const textResultSchema = z.object({
  kind: z.literal("text"),
  text: z.string(),
  path: z.string(),
  lineWindow: z
    .object({
      startLine: z.number(),
      endLine: z.number(),
      totalLines: z.number(),
    })
    .optional(),
})

/** FittedImage (fit-image-to-byte-budget.ts) with its bytes as base64, because Node's JSON IPC
 *  would send a Buffer as an array of numbers. */
const fittedImageSchema = z.object({
  data: z.string(),
  mimeType: z.string(),
  width: z.number(),
  height: z.number(),
  originalWidth: z.number(),
  originalHeight: z.number(),
  recompressed: z.boolean(),
})

const errorFields = {
  error: errorTextSchema,
  cause: errorTextSchema.optional(),
}

/** The child's PdfPageImages (pdf-page-images.ts) with each image as base64, plus the file's size
 *  in bytes. */
const pageImagesSchema = z.object({
  pages: z.array(
    z.object({
      pageNumber: z.number(),
      fitted: fittedImageSchema,
      /** The page's PNG rendering before fitting, in bytes. */
      originalBytes: z.number(),
    }),
  ),
  title: z.string().optional(),
  totalPages: z.number(),
  fileBytes: z.number(),
  pageFailures: z.array(z.object({ pageNumber: z.number(), ...errorFields })),
  /** Present only when rendering ended before the last page it was asked for. */
  stop: z
    .discriminatedUnion("reason", [
      z.object({ reason: z.literal("time"), afterPage: z.number() }),
      z.object({ reason: z.literal("cleanup"), afterPage: z.number(), ...errorFields }),
    ])
    .optional(),
})

export const pdfReplySchema = z.discriminatedUnion("kind", [
  z.object({
    kind: z.literal("ready"),
    /** Whether the child could ask the kernel to pick it, never the server, when host memory
     *  runs out. */
    oomPreference: z.enum(["applied", "unavailable", "unsupported"]),
    /** Why the preference is unavailable, for the parent to log. */
    oomPreferenceError: errorTextSchema.optional(),
  }),
  z.object({
    kind: z.literal("index-result"),
    requestId: requestIdSchema,
    result: z.object({
      text: z.string(),
      totalPages: z.number(),
      nextPage: z.number().int().positive().optional(),
    }),
  }),
  z.object({
    kind: z.literal("read-result"),
    requestId: requestIdSchema,
    result: textResultSchema,
  }),
  z.object({
    kind: z.literal("image-result"),
    requestId: requestIdSchema,
    result: z.object({ fitted: fittedImageSchema, fileBytes: z.number() }),
  }),
  z.object({
    kind: z.literal("pages-result"),
    requestId: requestIdSchema,
    result: pageImagesSchema,
  }),
  z.object({
    kind: z.literal("failure"),
    requestId: requestIdSchema,
    /** The error's class name, so the parent rebuilds the error an MCP tool handler would have
     *  seen had the extraction run in the server process. */
    name: errorTextSchema,
    message: errorTextSchema,
    cause: errorTextSchema.optional(),
    /** The errno code and syscall of a Node error, so the rebuilt error gets the same
     *  vault-relative path and remedy text as an in-process one. */
    systemError: z.object({ code: z.string(), syscall: z.string() }).optional(),
  }),
])

export type QueuedPdfRequest = z.infer<typeof queuedRequestSchema>

/** A request a tool sent, as against one indexing sent; it reads a path a caller named. */
export const isToolRead = (request: Pick<QueuedPdfRequest, "kind">): boolean => {
  return request.kind !== "index"
}
export type PdfRequest = z.infer<typeof pdfRequestSchema>
export type PdfReply = z.infer<typeof pdfReplySchema>
export type FittedImageReply = z.infer<typeof fittedImageSchema>
