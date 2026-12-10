/** The text a non-markdown file contributes to search: which reader fills its search row, how
 *  much of the file the row keeps, and the parts of the rest that the deep table stores. The
 *  startup rebuild and the file watcher both read through it. */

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

/** The text a file's search row holds (file_content_fts, and the text its embeddings come from).
 *  The rest of the file's text, up to MAX_KEYWORD_INDEXED_FILE_TEXT_BYTES, goes to the deep
 *  table in parts. */
export const MAX_SEARCH_ROW_TEXT_BYTES = 102_400

/** How much of a file's text keyword search reaches. It covers the large CSV and HTML exports
 *  seen in real vaults whole, and bounds the text the startup rebuild holds and inserts per file. */
export const MAX_KEYWORD_INDEXED_FILE_TEXT_BYTES = 4 * 1024 * 1024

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
 *  - canvas, text and htmlOrScript read the file's text with readFileSearchText;
 *  - pdf leaves the read to the PDF extractor;
 *  - nameOnly reads nothing, so the row holds the file's name only. */
export type SearchRowReader = "canvas" | "text" | "htmlOrScript" | "pdf" | "nameOnly"

/** A search-row reader that reads the file's text on the main thread. */
export type SearchRowTextReader = Extract<SearchRowReader, "canvas" | "text" | "htmlOrScript">

/** The text a file's search row keeps, or why the row keeps only the file's name. */
export type FileSearchText =
  | { status: "text"; text: string }
  | { status: "name-only"; reason: "too-large" | "binary" | "invalid-utf8" }

/** Reads an HTML page's or script's text, or says why its search row keeps only its name:
 *  - a page or script over MAX_INDEXED_HTML_OR_SCRIPT_BYTES is never read;
 *  - its text is kept only when its bytes are UTF-8 with no NUL byte early on, the test
 *    vault_read_file applies, so search never holds text that a read refuses. */
const readHtmlOrScriptText = async (params: {
  absolutePath: string
  fileBytes: number
}): Promise<FileSearchText> => {
  const tooLargeToRead = isHtmlOrScriptTooLargeToRead({
    filePath: params.absolutePath,
    fileBytes: params.fileBytes,
  })

  if (tooLargeToRead) return { status: "name-only", reason: "too-large" }

  const decodedSource = decodeTextBuffer(await readFile(params.absolutePath))

  if (decodedSource.status !== "text") return { status: "name-only", reason: decodedSource.status }
  return { status: "text", text: decodedSource.text }
}

/** Reads a file's text for search. The startup rebuild and the file watcher both read through
 *  it. A failed read throws, and so does decoding text longer than V8's string limit. */
export const readFileSearchText = async (params: {
  absolutePath: string
  fileBytes: number
  searchRowReader: SearchRowTextReader
  /** How much of a text file to read: the rebuild reads only the search row, and fills the
   *  deep parts file by file after its write; the watcher reads the keyword limit. */
  maxTextFileBytes: number
}): Promise<FileSearchText> => {
  const { absolutePath } = params

  switch (params.searchRowReader) {
    // A canvas is read whole, because its links need the whole JSON, and it decodes leniently
    // like a text file.
    case "canvas":
      return { status: "text", text: await readFile(absolutePath, "utf8") }
    // The read stops at the caller's limit, and decodes leniently, so a stray invalid byte or
    // NUL padding keeps the file in search.
    case "text": {
      const textPrefix = await readFileTextPrefix({
        path: absolutePath,
        maxBytes: params.maxTextFileBytes,
      })

      return { status: "text", text: textPrefix }
    }
    case "htmlOrScript":
      return await readHtmlOrScriptText({ absolutePath, fileBytes: params.fileBytes })
  }
}

/** The text a file contributes to search, before its search row and deep parts are cut from
 *  it, built from the text its reader supplies:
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
        maxBytes: MAX_KEYWORD_INDEXED_FILE_TEXT_BYTES,
      })
    case "image":
    case "pdf":
    case "text":
    case "script":
    case "other":
      return params.fileText
  }
}

/** The largest part of the deep table. It equals the search row's size for two reasons:
 *  - FTS5's snippet() cost grows with the square of a term's occurrences in a row, so a part no
 *    larger than a search row keeps a returned file's snippet as cheap as today's;
 *  - every query term must fall within one row, so the window is the same wherever a match lies. */
const DEEP_PART_MAX_BYTES = MAX_SEARCH_ROW_TEXT_BYTES

/** A part ends at a line break only when one falls in its last quarter, so a part is never
 *  shorter than three quarters of the maximum and a file cannot produce many tiny parts. */
const LINE_BREAK_SEARCH_BYTES = DEEP_PART_MAX_BYTES / 4

const LINE_FEED_BYTE = 0x0a

const isContinuationByte = (byte: number): boolean => (byte & 0b1100_0000) === 0b1000_0000

/** Moves a byte offset back to the start of the UTF-8 character it falls in. A Buffer encoded
 *  from a JavaScript string is valid UTF-8, so a continuation byte (10xxxxxx) always follows the
 *  first byte of its character. */
const toCharacterStart = (textBytes: Buffer, byteOffset: number): number => {
  // Walks back over the character's continuation bytes, at most three
  let characterStart = byteOffset
  while (characterStart > 0 && isContinuationByte(textBytes[characterStart] ?? 0)) characterStart--
  return characterStart
}

/** Where a part that may run to maxEnd ends: just after the last line break in its last
 *  quarter, so a CSV record or log line stays in one part, otherwise at maxEnd. */
const findPartBoundary = (textBytes: Buffer, maxEnd: number): number => {
  const lastLineBreak = textBytes.lastIndexOf(LINE_FEED_BYTE, maxEnd - 1)
  const lineBreakInLastQuarter = lastLineBreak >= maxEnd - LINE_BREAK_SEARCH_BYTES

  return lineBreakInLastQuarter ? lastLineBreak + 1 : maxEnd
}

/** The parts of a file's text past its search row that the deep table stores, in order:
 *  - they cover the text from the search row's end up to MAX_KEYWORD_INDEXED_FILE_TEXT_BYTES;
 *  - the first part starts at the line that holds the search row's last byte when that line
 *    starts in the row's last quarter, so a record cut by the row's end is whole in one part;
 *  - each part holds at most DEEP_PART_MAX_BYTES of UTF-8 and ends on a whole character.
 *  Text that fits in the search row has no parts. */
export const splitDeepTextParts = (text: string): string[] => {
  const textBytes = Buffer.from(text, "utf8")

  if (textBytes.length <= MAX_SEARCH_ROW_TEXT_BYTES) return []

  const deepTextEnd = toCharacterStart(
    textBytes,
    Math.min(textBytes.length, MAX_KEYWORD_INDEXED_FILE_TEXT_BYTES),
  )
  const searchRowEnd = toCharacterStart(textBytes, MAX_SEARCH_ROW_TEXT_BYTES)
  const parts: string[] = []

  // The next part's first byte, advanced past each part as it is cut
  let partStart = findPartBoundary(textBytes, searchRowEnd)
  while (partStart < deepTextEnd) {
    const maxEnd = toCharacterStart(textBytes, partStart + DEEP_PART_MAX_BYTES)
    const partEnd = maxEnd >= deepTextEnd ? deepTextEnd : findPartBoundary(textBytes, maxEnd)

    parts.push(textBytes.toString("utf8", partStart, partEnd))
    partStart = partEnd
  }
  return parts
}
