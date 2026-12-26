/** The text a non-markdown file contributes to search: which reader fills its search row, how
 *  much of the file the row keeps, and the parts of the rest that the deep table stores. The
 *  startup rebuild and the file watcher both read through it. */

import { readFile } from "node:fs/promises"
import { linearizeCanvas } from "../obsidian-markdown/canvas.js"
import { getFileKind } from "../obsidian-markdown/file-kinds.js"
import { extractHtmlVisibleText, extractSvgText } from "../obsidian-markdown/html.js"
import { decodeTextBuffer } from "../../utils/decode-text-buffer.js"
import { readFileTextPrefix } from "../../utils/fs.js"

/** The text a file's search row holds (file_content_fts, and the text its embeddings come from).
 *  The rest of the file's text, up to MAX_KEYWORD_INDEXED_FILE_TEXT_BYTES, goes to the deep
 *  table in parts. */
export const MAX_SEARCH_ROW_TEXT_BYTES = 102_400

/** How much of a file's text keyword search reaches. It covers the large CSV and HTML exports
 *  seen in real vaults whole, and bounds the text the deep-part pass and the watcher hold, and
 *  every write inserts, per file. */
export const MAX_KEYWORD_INDEXED_FILE_TEXT_BYTES = 4 * 1024 * 1024

/** An HTML page or script larger than this is indexed by its name only, like a
 *  scanned PDF. The limit bounds two costs:
 *  - indexing reads a page or script whole, because it keeps the text only
 *    when every byte is UTF-8, so the limit keeps one read's memory near it;
 *  - a page's text is also extracted on the main thread, which answers no
 *    request meanwhile, and attribute-heavy pages at 16 MiB took up to 1.7 s. */
export const MAX_INDEXED_HTML_OR_SCRIPT_BYTES = 16 * 1024 * 1024

/** A canvas larger than this is indexed by its name only, with no text and no links. The limit
 *  bounds one cost and matches one other limit:
 *  - a canvas is read and parsed whole on the main thread, and its parse holds about 30 times
 *    its size in memory: a 49 MiB canvas kept the server from answering for 9 seconds and took
 *    1.7 GB, at every start too;
 *  - it equals the largest text file a client can write (MCP_JSON_BODY_LIMIT_BYTES in
 *    mcp-core/mcp-routes.ts, which this layer cannot import), so any canvas a
 *    client writes stays fully indexed. Change the two together. */
const MAX_INDEXED_CANVAS_BYTES = 5 * 1024 * 1024

/** True for a canvas over MAX_INDEXED_CANVAS_BYTES. Search never parses such a canvas, so it
 *  is found by its name only and adds no links. */
export const isCanvasTooLargeToIndex = (fileBytes: number): boolean => {
  return fileBytes > MAX_INDEXED_CANVAS_BYTES
}

/** How much of an SVG file's source search reads, the same 4 MiB keyword search reaches in a
 *  text file:
 *  - the SVG's text is extracted as the file is read, so the rebuild, which holds every file's
 *    read text until its write (readNonMarkdownFilesForRebuild in search-index.ts), holds an
 *    SVG's text and never its source;
 *  - one extraction blocks the main thread for at most a few hundred milliseconds;
 *  - text after the first 4 MiB of source is not searched. */
const MAX_SVG_SOURCE_BYTES = 4 * 1024 * 1024

/** True for an HTML page or script over MAX_INDEXED_HTML_OR_SCRIPT_BYTES.
 *  Search never decodes or extracts such a file's text, so it is found by its name only. */
export const isHtmlOrScriptTooLargeToRead = (params: {
  filePath: string
  fileBytes: number
}): boolean => {
  const fileKind = getFileKind(params.filePath)
  const isHtmlOrScript = fileKind === "html" || fileKind === "script"

  return isHtmlOrScript && params.fileBytes > MAX_INDEXED_HTML_OR_SCRIPT_BYTES
}

/** Which reader fills a non-markdown file's search row:
 *  - canvas, text, svg and htmlOrScript read the file's text with readFileSearchText;
 *  - pdf leaves the read to the PDF extractor;
 *  - nameOnly reads nothing, so the row holds the file's name only. */
export type SearchRowReader = "canvas" | "text" | "svg" | "htmlOrScript" | "pdf" | "nameOnly"

/** A search-row reader that reads the file's text on the main thread. */
export type SearchRowTextReader = Extract<
  SearchRowReader,
  "canvas" | "text" | "svg" | "htmlOrScript"
>

/** A file's text for search, up to the read limit its caller sets, or why its search row keeps
 *  only the file's name. */
export type FileSearchText =
  | { status: "text"; text: string }
  | { status: "name-only"; reason: "too-large" | "binary" | "invalid-utf8" }

/** Reads an HTML page's or script's text, or says why its search row keeps only its name:
 *  - a page or script over MAX_INDEXED_HTML_OR_SCRIPT_BYTES keeps only its name;
 *  - its text is kept only when its bytes are UTF-8 with no NUL byte in the first
 *    NUL_SEARCH_WINDOW_BYTES, the test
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

  const sourceBytes = await readFile(params.absolutePath)

  // The file can grow between the caller's stat and this read, so the bytes read are judged
  // again before their text is kept or a page's text is extracted
  const grewTooLargeToRead = isHtmlOrScriptTooLargeToRead({
    filePath: params.absolutePath,
    fileBytes: sourceBytes.length,
  })

  if (grewTooLargeToRead) return { status: "name-only", reason: "too-large" }

  const decodedSource = decodeTextBuffer(sourceBytes)

  if (decodedSource.status !== "text") return { status: "name-only", reason: decodedSource.status }
  return { status: "text", text: decodedSource.text }
}

/** Reads a file's text for search. The startup rebuild and the file watcher both read through
 *  it. A failed read throws, and so does decoding text longer than V8's string limit. */
export const readFileSearchText = async (params: {
  absolutePath: string
  fileBytes: number
  searchRowReader: SearchRowTextReader
  /** How much of a text file to read, the "text" reader only: the rebuild reads only the
   *  search row, and fills the deep parts file by file after its write; the watcher reads the
   *  keyword limit. */
  maxTextFileBytes: number
}): Promise<FileSearchText> => {
  const { absolutePath } = params

  switch (params.searchRowReader) {
    // A canvas is read whole, because its links need the whole JSON, and it decodes leniently
    // like a text file.
    case "canvas": {
      if (isCanvasTooLargeToIndex(params.fileBytes)) {
        return { status: "name-only", reason: "too-large" }
      }

      const canvasBytes = await readFile(absolutePath)

      // The file can grow between the caller's stat and this read, so the bytes read are
      // judged again before anything parses them
      if (isCanvasTooLargeToIndex(canvasBytes.length)) {
        return { status: "name-only", reason: "too-large" }
      }
      return { status: "text", text: canvasBytes.toString("utf8") }
    }
    // The read stops at the caller's limit, and decodes leniently, so a stray invalid byte or
    // NUL padding keeps the file in search.
    case "text": {
      const textPrefix = await readFileTextPrefix({
        path: absolutePath,
        maxBytes: params.maxTextFileBytes,
      })

      return { status: "text", text: textPrefix }
    }
    // An SVG's text comes from its whole source, so the read takes MAX_SVG_SOURCE_BYTES whatever
    // the caller's limit, and decodes leniently like a text file.
    case "svg": {
      const sourcePrefix = await readFileTextPrefix({
        path: absolutePath,
        maxBytes: MAX_SVG_SOURCE_BYTES,
      })

      return {
        status: "text",
        text: extractSvgText({ svg: sourcePrefix, maxBytes: MAX_KEYWORD_INDEXED_FILE_TEXT_BYTES }),
      }
    }
    case "htmlOrScript":
      return await readHtmlOrScriptText({ absolutePath, fileBytes: params.fileBytes })
  }
}

/** The text a file contributes to search, before its search row and deep parts are cut from
 *  it, built from the text its reader supplies:
 *  - a canvas's JSON becomes its outline;
 *  - an HTML page's source becomes its visible text;
 *  - every other kind is indexed as supplied, a PDF's and an SVG's extracted text included. */
export const fileTextToIndexedText = (params: {
  filePath: string
  fileText: string
  fileBytes: number
}): string => {
  switch (getFileKind(params.filePath)) {
    case "canvas":
      // A canvas over the limit is never parsed, whatever text a caller passes, and neither is
      // an empty text, which the JSON parse would refuse. upsertFileNameOnly passes one, with a
      // size within the limit when the canvas grew past it after its caller statted it.
      if (!params.fileText || isCanvasTooLargeToIndex(params.fileBytes)) return ""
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
    case "svg":
    case "script":
    case "other":
      return params.fileText
  }
}

/** The largest part of the deep table. It equals the search row's size for two reasons:
 *  - FTS5's snippet() cost grows with the square of a term's occurrences in a row, so a part
 *    costs no more to snippet than a search row does;
 *  - a query's terms must all fall in one row, so a part the size of a search row gives a match
 *    deep in a file as much room as one near its start. */
const DEEP_PART_MAX_BYTES = MAX_SEARCH_ROW_TEXT_BYTES

/** A part ends at a line or word break only when one falls in its last quarter, so a part is never
 *  shorter than three quarters of the maximum and a file cannot produce many tiny parts. */
const PART_BOUNDARY_SEARCH_BYTES = DEEP_PART_MAX_BYTES / 4

const LINE_FEED_BYTE = 0x0a

const isContinuationByte = (byte: number): boolean => (byte & 0b1100_0000) === 0b1000_0000

/** Moves a byte offset back to the start of the UTF-8 character it falls in. A Buffer encoded
 *  from a JavaScript string is valid UTF-8, so a continuation byte (10xxxxxx) always follows the
 *  first byte of its character. An offset at or past the end of the bytes is returned unchanged. */
const toCharacterStart = (textBytes: Buffer, byteOffset: number): number => {
  // Walks back over the character's continuation bytes, at most three
  let characterStart = byteOffset
  while (characterStart > 0 && isContinuationByte(textBytes[characterStart] ?? 0)) characterStart--
  return characterStart
}

/** An ASCII byte that is neither a letter nor a digit, which FTS5's unicode61 tokenizer never
 *  puts inside a token, so a cut just after it splits no word. */
const isAsciiWordBreak = (byte: number): boolean => {
  const isAsciiLetterOrDigit =
    (byte >= 0x30 && byte <= 0x39) ||
    (byte >= 0x41 && byte <= 0x5a) ||
    (byte >= 0x61 && byte <= 0x7a)

  return byte < 0x80 && !isAsciiLetterOrDigit
}

/** Where a part that may run to maxEnd ends, within its last quarter:
 *  - just after the last line break, so a CSV record or log line stays in one part;
 *  - with no line break there, just after the last ASCII word break, so text with long lines
 *    (minified JSON) splits no word between parts;
 *  - with neither, at maxEnd. */
const findPartBoundary = (textBytes: Buffer, maxEnd: number): number => {
  const minEnd = maxEnd - PART_BOUNDARY_SEARCH_BYTES
  const lastLineBreak = textBytes.lastIndexOf(LINE_FEED_BYTE, maxEnd - 1)
  const lineBreakIsInLastQuarter = lastLineBreak >= minEnd

  if (lineBreakIsInLastQuarter) return lastLineBreak + 1

  // Walks back over at most a quarter of a part, once per part
  for (let byteIndex = maxEnd - 1; byteIndex >= minEnd; byteIndex--) {
    if (isAsciiWordBreak(textBytes.readUInt8(byteIndex))) return byteIndex + 1
  }
  return maxEnd
}

/** Cuts a stretch of UTF-8 text into parts of at most DEEP_PART_MAX_BYTES, in order. Both ends of
 *  the stretch must fall between characters. */
const cutIntoParts = (params: { textBytes: Buffer; start: number; end: number }): string[] => {
  const { textBytes, start, end } = params
  const parts: string[] = []

  // The next part's first byte, advanced past each part as it is cut
  let partStart = start
  while (partStart < end) {
    const maxEnd = toCharacterStart(textBytes, partStart + DEEP_PART_MAX_BYTES)
    const partEnd = maxEnd >= end ? end : findPartBoundary(textBytes, maxEnd)

    parts.push(textBytes.toString("utf8", partStart, partEnd))
    partStart = partEnd
  }
  return parts
}

/** The parts of a file's text past its search row that the deep table stores, in order:
 *  - they cover the text from the search row's end up to MAX_KEYWORD_INDEXED_FILE_TEXT_BYTES;
 *  - the first part overlaps the end of the search row: it starts where findPartBoundary would end
 *    a part there, so a record or word the row's end cuts is whole in one part;
 *  - each part holds at most DEEP_PART_MAX_BYTES of UTF-8 and ends on a whole character;
 *  - parts do not overlap, so a query whose words fall on both sides of a cut matches neither
 *    part. Cuts land at line breaks, which keeps a CSV record or log line whole, and an overlap
 *    could narrow the gap but not close it, because the words a deep match may span
 *    (DEEP_MATCH_MAX_TOKEN_GAP in search-retrieval.ts) have no fixed length in bytes.
 *  Text that fits in the search row has no parts. */
export const splitDeepTextParts = (text: string): string[] => {
  const textBytes = Buffer.from(text, "utf8")

  if (textBytes.length <= MAX_SEARCH_ROW_TEXT_BYTES) return []

  const deepTextEnd = toCharacterStart(
    textBytes,
    Math.min(textBytes.length, MAX_KEYWORD_INDEXED_FILE_TEXT_BYTES),
  )
  const searchRowEnd = toCharacterStart(textBytes, MAX_SEARCH_ROW_TEXT_BYTES)

  return cutIntoParts({
    textBytes,
    start: findPartBoundary(textBytes, searchRowEnd),
    end: deepTextEnd,
  })
}

/** The deep parts of text that follows what search already holds of a file, such as a PDF's later
 *  pages. The first part starts at the text's first byte, so a query whose words fall on both sides
 *  of that join matches neither part. The caller keeps the file within
 *  MAX_KEYWORD_INDEXED_FILE_TEXT_BYTES. */
export const splitFollowingTextParts = (text: string): string[] => {
  const textBytes = Buffer.from(text, "utf8")
  return cutIntoParts({ textBytes, start: 0, end: textBytes.length })
}
