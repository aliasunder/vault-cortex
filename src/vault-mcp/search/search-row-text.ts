/** The text a file's search row holds: which reader fills the row, and how much of the file it
 *  keeps. The startup rebuild and the file watcher both read through it. */

import { readFile } from "node:fs/promises"
import { linearizeCanvas } from "../obsidian-markdown/canvas.js"
import { getFileKind } from "../obsidian-markdown/file-kinds.js"
import { extractHtmlVisibleText } from "../obsidian-markdown/html.js"
import { decodeTextBuffer } from "../../utils/decode-text-buffer.js"
import { readFileTextPrefix } from "../../utils/fs.js"

/** Files read at once while indexing from disk, by the startup rebuild and by
 *  the file watcher's startup batch, so a large vault cannot open every file
 *  at once. */
export const INDEXING_FILE_READ_CONCURRENCY = 16

/** Cap on rendered content indexed into file_content_fts — prevents
 *  pathological FTS rows from large CSVs or verbose JSONs. */
export const MAX_INDEXED_CONTENT_BYTES = 102_400

/** An HTML page or script larger than this is indexed by its name only, like a
 *  scanned PDF. The limit bounds two costs:
 *  - indexing reads a page or script whole, because it keeps the text only
 *    when every byte is UTF-8, so the limit keeps one read's memory near it;
 *  - a page's text is also extracted on the main thread, which answers no
 *    request meanwhile, and attribute-heavy pages at 16 MiB took up to 1.7 s. */
export const MAX_INDEXED_HTML_OR_SCRIPT_BYTES = 16 * 1024 * 1024

/** True for an HTML page or script over MAX_INDEXED_HTML_OR_SCRIPT_BYTES.
 *  Indexing never reads such a file, so search finds it by its name only. */
export const isHtmlOrScriptTooLargeToRead = (params: {
  filePath: string
  fileBytes: number
}): boolean => {
  const fileKind = getFileKind(params.filePath)
  const isHtmlOrScript = fileKind === "html" || fileKind === "script"

  return isHtmlOrScript && params.fileBytes > MAX_INDEXED_HTML_OR_SCRIPT_BYTES
}

/** Which reader fills a non-markdown file's search row:
 *  - canvas, text and htmlOrScript read the file's text with readSearchRowText;
 *  - pdf leaves the read to the PDF extractor;
 *  - nameOnly reads nothing, so the row holds the file's name only. */
export type SearchRowReader = "canvas" | "text" | "htmlOrScript" | "pdf" | "nameOnly"

/** A search-row reader that reads the file's text on the main thread. */
export type SearchRowTextReader = Extract<SearchRowReader, "canvas" | "text" | "htmlOrScript">

/** The text a file's search row keeps, or why the row keeps only the file's name. */
export type SearchRowText =
  | { status: "text"; text: string }
  | { status: "name-only"; reason: "too-large" | "binary" | "invalid-utf8" }

/** Reads an HTML page's or script's text, or says why its search row keeps only its name:
 *  - a page or script over MAX_INDEXED_HTML_OR_SCRIPT_BYTES is never read;
 *  - its text is kept only when its bytes are UTF-8 with no NUL byte early on, the test
 *    vault_read_file applies, so search never holds text that a read refuses. */
const readHtmlOrScriptText = async (params: {
  absolutePath: string
  fileBytes: number
}): Promise<SearchRowText> => {
  const tooLargeToRead = isHtmlOrScriptTooLargeToRead({
    filePath: params.absolutePath,
    fileBytes: params.fileBytes,
  })

  if (tooLargeToRead) return { status: "name-only", reason: "too-large" }

  const decodedSource = decodeTextBuffer(await readFile(params.absolutePath))

  if (decodedSource.status !== "text") return { status: "name-only", reason: decodedSource.status }
  return { status: "text", text: decodedSource.text }
}

/** Reads a file's text for its search row. The startup rebuild and the file watcher both read
 *  through it. A failed read throws, and so does decoding text longer than V8's string limit. */
export const readSearchRowText = async (params: {
  absolutePath: string
  fileBytes: number
  searchRowReader: SearchRowTextReader
}): Promise<SearchRowText> => {
  const { absolutePath } = params

  switch (params.searchRowReader) {
    // A canvas is read whole, because its links need the whole JSON, and it decodes leniently
    // like a text file.
    case "canvas":
      return { status: "text", text: await readFile(absolutePath, "utf8") }
    // Search keeps a text file's first MAX_INDEXED_CONTENT_BYTES only, so no more is read. The
    // read decodes leniently, so a stray invalid byte or NUL padding keeps the file in search.
    case "text": {
      const textPrefix = await readFileTextPrefix({
        path: absolutePath,
        maxBytes: MAX_INDEXED_CONTENT_BYTES,
      })

      return { status: "text", text: textPrefix }
    }
    case "htmlOrScript":
      return await readHtmlOrScriptText({ absolutePath, fileBytes: params.fileBytes })
  }
}

/** The text file_content_fts holds for a file, built from the text its reader
 *  supplies:
 *  - a canvas's JSON becomes its outline;
 *  - an HTML page's source becomes its visible text;
 *  - every other kind, a PDF's extracted text included, is indexed as supplied. */
export const fileTextToIndexedText = (params: {
  filePath: string
  fileText: string
  fileBytes: number
}): string => {
  switch (getFileKind(params.filePath)) {
    case "canvas":
      return linearizeCanvas(params.fileText)
    case "html":
      // Extraction blocks the main thread, so a page over the limit is never
      // extracted, even when a caller passes its source in directly
      if (isHtmlOrScriptTooLargeToRead(params)) return ""
      return extractHtmlVisibleText({
        html: params.fileText,
        maxBytes: MAX_INDEXED_CONTENT_BYTES,
      })
    case "image":
    case "pdf":
    case "text":
    case "script":
    case "other":
      return params.fileText
  }
}
