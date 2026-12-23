import { getMeta, extractTextItems, extractLinks } from "unpdf"
import type { StructuredTextItem } from "unpdf"
import type { PDFDocumentProxy, PDFPageProxy } from "unpdf/pdfjs"
import { createPdfDocumentProxy } from "./pdf-engine.js"

// The most pages of one PDF that search reads. Ten long manuals and reports held 4 MiB of text, the
// most search keeps of a file, by page 1,770 at the latest, so this cap binds only on sparser pages
// and bounds the index time of a PDF with any number of them.
export const MAX_INDEXED_PDF_PAGES = 2_000

// One index read ends at whichever of these two limits it reaches first, and the next read goes on
// from there. They keep each read well inside the extractor's deadline for one request on a small
// host, and a tool call's PDF or image read waits for at most one of them. A PDF's first read fills
// its search row, so a test pins the byte limit to that row's size (MAX_SEARCH_ROW_TEXT_BYTES in
// search-row-text.ts, which this layer cannot import).
export const INDEX_READ_STOP_BYTES = 102_400
const MAX_INDEX_READ_PAGES = 500

// The most text one index read may return, for a page that expands far past the read's byte limit.
// A test pins it to the text keyword search keeps of a file (MAX_KEYWORD_INDEXED_FILE_TEXT_BYTES in
// search-row-text.ts).
export const MAX_INDEX_RESULT_BYTES = 4 * 1024 * 1024

/** pdfjs refuses a Node Buffer, so it gets a plain view over the same bytes; the byte range
 *  excludes any other Buffer sharing the same pool. */
export const toPdfData = (buffer: Buffer): Uint8Array => {
  return new Uint8Array(buffer.buffer, buffer.byteOffset, buffer.byteLength)
}

type PageTextContent = Awaited<ReturnType<PDFPageProxy["getTextContent"]>>

/** unpdf's own item mapping reads every page at once, so this per-page copy of it lets an
 *  index read stop at its byte or page limit. */
const structuredPageItems = (content: PageTextContent): StructuredTextItem[] => {
  const toStructuredItem = (
    textItem: Extract<PageTextContent["items"][number], { str: string }>,
  ): StructuredTextItem => {
    // A PDF transform is the matrix [a b c d e f]: (c, d) is the transformed
    // vertical unit vector, and (e, f) is the text's origin.
    const [, , verticalBasisX, verticalBasisY, xCoordinate, yCoordinate] = textItem.transform
    const direction = textItem.dir
    // pdfjs types dir as a string but sets only these three values (createBidiText), so this
    // check narrows the type and never fails on pdfjs output
    const isKnownDirection = direction === "ltr" || direction === "rtl" || direction === "ttb"

    if (!isKnownDirection) throw new Error("PDF text has an invalid direction")

    return {
      str: textItem.str,
      x: xCoordinate,
      y: yCoordinate,
      width: textItem.width,
      height: textItem.height,
      // The transformed vertical unit vector's length gives the font size even for rotated text.
      fontSize: Math.hypot(verticalBasisX, verticalBasisY),
      fontFamily: content.styles[textItem.fontName]?.fontFamily ?? "",
      dir: direction,
      hasEOL: textItem.hasEOL,
    }
  }

  return content.items.filter((textItem) => "str" in textItem).map(toStructuredItem)
}

/** Rounds a font size to one decimal place — used as the bucketing key for
 *  heading-level detection. The document's sizes and a line's own size must
 *  agree on rounding, so both come through `characterVolumeBySize`. */
const roundFontSize = (size: number): number => Math.round(size * 10) / 10

/** Items within this many points of the previous item's y-coordinate belong
 *  to the same visual line; `rejoinOrphanedMarkers` searches the same
 *  radius. Grouping and rejoin share the constant so they cannot disagree
 *  about what "same line" means. 2pt absorbs sub-pixel jitter from font
 *  metrics and inline elements while staying well below the smallest real
 *  line gap (~12pt for body text at typical PDF sizes). */
const LINE_GROUP_Y_THRESHOLD = 2

/** Fraction of the font size a horizontal gap between adjacent items must
 *  exceed to count as a word boundary (joined with a space). 0.2em sits above
 *  kerning jitter and typical heading letter-spacing (0.05–0.15em) and below
 *  standard word-space advances (0.25–0.33em, with ~0.2em as the floor under
 *  justified compression). */
const WORD_GAP_THRESHOLD_EM = 0.2

/** Matches a line that is nothing but a list marker — a numbered marker
 *  ("1.", "42."), a lettered marker ("a.", "A."), or a bullet glyph. Anchored
 *  so decimals ("3.14") and prose never match. A bare "-" is deliberately not
 *  a marker (indistinguishable from a stray dash or horizontal rule). */
const MARKER_LINE_PATTERN = /^(?:\d{1,4}\.|[A-Za-z]\.|[•◦▪‣●○·])$/

const hasVisibleText = (item: StructuredTextItem): boolean => item.str.trim().length > 0

/** pdfjs reports a generic CSS family for each font ("monospace" for a
 *  fixed-pitch font), never the font's own name. */
const isMonospaceItem = (item: StructuredTextItem): boolean => item.fontFamily === "monospace"

/** Groups text items into lines by y-coordinate proximity — items within
 *  `LINE_GROUP_Y_THRESHOLD` points of the previous item's y are on the same
 *  line. Whitespace-only items are dropped, which also discards the synthetic
 *  zero-height " " items pdfjs inserts to span large horizontal gaps. */
const groupIntoLines = (pageItems: readonly StructuredTextItem[]): StructuredTextItem[][] => {
  const nonEmpty = pageItems.filter(hasVisibleText)

  if (nonEmpty.length === 0) return []

  // Items stay in content-stream order, which need not run down the page
  // (see rejoinOrphanedMarkers), so a jump in y either way starts a new line.
  const lines: StructuredTextItem[][] = []
  for (const item of nonEmpty) {
    const currentLine = lines.at(-1)
    const previousY = currentLine?.at(-1)?.y
    const isSameLine =
      previousY !== undefined && Math.abs(item.y - previousY) < LINE_GROUP_Y_THRESHOLD

    if (currentLine && isSameLine) {
      currentLine.push(item)
    } else {
      lines.push([item])
    }
  }
  return lines
}

/** The total trimmed character count of the items at each rounded font size. */
const characterVolumeBySize = (
  items: readonly StructuredTextItem[],
): ReadonlyMap<number, number> => {
  const volumeBySize = new Map<number, number>()
  for (const item of items) {
    const roundedSize = roundFontSize(item.fontSize)
    const currentVolume = volumeBySize.get(roundedSize) ?? 0
    volumeBySize.set(roundedSize, currentVolume + item.str.trim().length)
  }
  return volumeBySize
}

/** Returns the font size carrying the most characters, from a map that must
 *  not be empty. Ties resolve to the larger size. For the document's body size
 *  that is the conservative direction: treating the larger size as body demotes
 *  would-be headings to plain text, where the opposite promotes body text
 *  into headings. */
const dominantFontSize = (volumeBySize: ReadonlyMap<number, number>): number => {
  const [dominantSize] = [...volumeBySize.entries()].reduce((bestEntry, candidateEntry) => {
    const [bestSize, bestVolume] = bestEntry
    const [candidateSize, candidateVolume] = candidateEntry

    if (candidateVolume > bestVolume) return candidateEntry
    if (candidateVolume === bestVolume && candidateSize > bestSize) {
      return candidateEntry
    }
    return bestEntry
  })
  return dominantSize
}

/** Maps rounded font size to heading level (1 for the largest). Body text is
 *  the size carrying the most characters (`dominantFontSize`); only
 *  sizes strictly larger than body become headings — up to three levels,
 *  largest first. Sizes at or below body stay plain, so small print (contact
 *  lines, footers) can never push the body into a heading bucket.
 *  Known graceful edge: a document that is mostly heading-sized text by
 *  volume (a poster, a title page) picks that size as body and renders
 *  everything plain — readable, unlike the inverse failure. */
const buildHeadingLevels = (
  volumeBySize: ReadonlyMap<number, number>,
): ReadonlyMap<number, number> => {
  if (volumeBySize.size === 0) return new Map()

  const bodySize = dominantFontSize(volumeBySize)
  const headingSizes = [...volumeBySize.keys()]
    .filter((size) => size > bodySize)
    .toSorted((firstSize, secondSize) => secondSize - firstSize)
    .slice(0, 3)
  return new Map(headingSizes.map((size, index) => [size, index + 1]))
}

/** Orders a line's items into visual left-to-right order by x. Stream order
 *  is kept when the line contains RTL text: pdfjs emits RTL runs in logical
 *  reading order, which an x-ascending sort would reverse. Only items inside
 *  the line move: the order of lines, and so of columns, stays content-stream
 *  order. */
const orderLineItems = (line: readonly StructuredTextItem[]): readonly StructuredTextItem[] => {
  const hasRtlItem = line.some((item) => item.dir === "rtl")

  if (hasRtlItem) return line
  return line.toSorted((leftItem, rightItem) => leftItem.x - rightItem.x)
}

/** True when the horizontal gap between two adjacent items is a word
 *  boundary rather than kerning or letter-spacing. Degenerate metrics
 *  (non-positive width or font size, non-finite values) count as a word
 *  boundary, so the items join with a space. */
const isWordGap = (previousItem: StructuredTextItem, nextItem: StructuredTextItem): boolean => {
  const gap = nextItem.x - (previousItem.x + previousItem.width)

  // At a font-size change the smaller size sets the lower threshold, so the
  // junction leans toward a space rather than gluing two words together
  const referenceFontSize = Math.min(previousItem.fontSize, nextItem.fontSize)
  const hasUsableMetrics = Number.isFinite(gap) && previousItem.width > 0 && referenceFontSize > 0

  if (!hasUsableMetrics) return true
  return gap > WORD_GAP_THRESHOLD_EM * referenceFontSize
}

/** True when joining these two adjacent items needs an inserted space — the
 *  gap is a word boundary and neither string already carries whitespace at
 *  the junction (pdfjs bakes literal spaces into merged runs; adding another
 *  would double them). */
const needsSpaceBetween = (
  previousItem: StructuredTextItem,
  nextItem: StructuredTextItem,
): boolean => {
  const junctionHasWhitespace = /\s$/.test(previousItem.str) || /^\s/.test(nextItem.str)

  if (junctionHasWhitespace) return false
  return isWordGap(previousItem, nextItem)
}

/** Collapses letter-spaced banner text ("S U M M A RY" → "SUMMARY"). pdfjs
 *  merges tracked glyphs into one item with literal spaces baked in, so the
 *  shatter is intra-string and only a text-level collapse can undo it. The
 *  text collapses only when all of these hold:
 *  - Every whitespace-separated token is at most 2 characters, since a
 *    tracked pair of glyphs can stay joined ("RY" above).
 *  - There are at least three tokens.
 *  - It has no ASCII lowercase letter: letter-spaced banners are caps or
 *    small caps in practice, and short-word prose ("on a to") must stay
 *    intact.
 *  - It has no digit, so spaced number runs ("12 34 56") never glue into a
 *    different number. Digit-bearing banners ("S E C T I O N 0 1") stay
 *    shattered, the safe direction.
 *
 *  Applied per item, never across items, so a real word gap wide enough to
 *  split items keeps its space ("INTERVIEW PREPARATION"). */
const collapseLetterSpacedText = (text: string): string => {
  if (/[a-z]/.test(text) || /\d/.test(text)) return text

  const tokens = text.trim().split(/\s+/)
  const isShatteredRun = tokens.length >= 3 && tokens.every((token) => token.length <= 2)

  if (!isShatteredRun) return text
  return tokens.join("")
}

/** Joins a mixed line's ordered items into markdown text, wrapping each
 *  maximal monospace run in inline backticks (fully-monospace lines go to
 *  `renderFenceBlock` instead and never reach here).
 *  Non-monospace item text goes through the letter-spacing collapse;
 *  monospace text is left verbatim (code is never reflowed), and backticks
 *  inside monospace text are not escaped. */
const renderLineText = (orderedItems: readonly StructuredTextItem[]): string => {
  // Partition into maximal runs of equal monospace-ness, tracking each run's
  // boundary items so junction spacing can use the real gap metrics.
  // "Run" is used in the text-layout sense: a maximal stretch of consecutive
  // items sharing a property — the same concept as DOCX formatting runs
  // (`<w:r>` elements) and Core Text's CTRun (glyph runs):
  // https://developer.apple.com/documentation/coretext/ctrun
  type FontRun = { monospace: boolean; items: StructuredTextItem[] }
  const fontRuns: FontRun[] = []
  for (const item of orderedItems) {
    const itemIsMonospace = isMonospaceItem(item)
    const currentRun = fontRuns.at(-1)

    if (currentRun && currentRun.monospace === itemIsMonospace) {
      currentRun.items.push(item)
    } else {
      fontRuns.push({ monospace: itemIsMonospace, items: [item] })
    }
  }

  // Renders one run to text: gap-aware join, letter-spacing collapse for
  // plain text only (code is never reflowed), backtick wrap for monospace.
  const renderRun = (run: FontRun): string => {
    const joinedText = run.items
      .map((item, index) => {
        const previousItem = run.items[index - 1]
        const itemText = run.monospace ? item.str : collapseLetterSpacedText(item.str)

        if (!previousItem) return itemText
        return needsSpaceBetween(previousItem, item) ? ` ${itemText}` : itemText
      })
      .join("")
    const trimmedText = joinedText.trim()
    return run.monospace ? `\`${trimmedText}\`` : trimmedText
  }

  return fontRuns
    .map((run, index) => {
      const previousRun = fontRuns[index - 1]
      const renderedRun = renderRun(run)

      if (!previousRun) return renderedRun

      const previousBoundaryItem = previousRun.items.at(-1)
      const nextBoundaryItem = run.items[0]

      if (!previousBoundaryItem || !nextBoundaryItem) return renderedRun

      // Run texts are edge-trimmed (so backticks hug the code), which drops any
      // baked junction whitespace. So unlike needsSpaceBetween, whitespace at
      // the junction asks for a space here, as does a word-sized gap.
      const junctionNeedsSpace =
        /\s$/.test(previousBoundaryItem.str) ||
        /^\s/.test(nextBoundaryItem.str) ||
        isWordGap(previousBoundaryItem, nextBoundaryItem)
      return junctionNeedsSpace ? ` ${renderedRun}` : renderedRun
    })
    .join("")
}

/** Joins a fully-monospace line's items verbatim for emission inside a code
 *  fence — gap-aware spacing, no backtick wrapping, no letter-spacing
 *  collapse (code is never reflowed). Leading indentation never arrives in
 *  item strings (pdfjs normalizes it into x positions), but a merged item can
 *  carry a baked space at the line's edge, so the joined text is trimmed
 *  before `renderFenceBlock` adds the indent it rebuilds from x. */
const renderFencedLineText = (orderedItems: readonly StructuredTextItem[]): string => {
  return orderedItems
    .map((item, index) => {
      const previousItem = orderedItems[index - 1]

      if (!previousItem) return item.str
      return needsSpaceBetween(previousItem, item) ? ` ${item.str}` : item.str
    })
    .join("")
    .trim()
}

/** Renders a fence block (consecutive fully-monospace lines) with leading
 *  indentation reconstructed from glyph positions. pdfjs normalizes leading
 *  whitespace out of item strings into x offsets, so indentation must be
 *  rebuilt positionally: the block's left margin is the smallest starting x
 *  across its lines, and each line's indent is its x offset from that margin
 *  divided by the line's own per-character advance (exact for monospace —
 *  first item width / character count). Degenerate metrics (a non-positive
 *  width) skip indentation for that line rather than guessing. */
const renderFenceBlock = (orderedLines: readonly (readonly StructuredTextItem[])[]): string[] => {
  const lineStartXs = orderedLines.map((orderedItems) => orderedItems[0]?.x ?? Infinity)

  // Folded rather than spread into Math.min: that call overflows the stack
  // once a block holds about 125,000 lines
  const blockLeftMargin = lineStartXs.reduce(
    (smallestX, lineStartX) => Math.min(smallestX, lineStartX),
    Infinity,
  )

  const indentedLines = orderedLines.map((orderedItems) => {
    const lineText = renderFencedLineText(orderedItems)
    const firstItem = orderedItems[0]

    if (!firstItem || firstItem.width <= 0) {
      return lineText
    }

    const characterAdvance = firstItem.width / firstItem.str.length
    const indentCharacters = Math.max(
      0,
      Math.round((firstItem.x - blockLeftMargin) / characterAdvance),
    )
    return `${" ".repeat(indentCharacters)}${lineText}`
  })

  // A fence must be longer than the longest backtick run inside the block —
  // otherwise content that itself shows a fence (e.g. a markdown sample)
  // would close the block early (CommonMark closing-fence rule).
  const backtickRunLengths = indentedLines.flatMap((indentedLine) => {
    const backtickRuns = indentedLine.match(/`+/g) ?? []
    return backtickRuns.map((backtickRun) => backtickRun.length)
  })

  // Folded rather than spread into Math.max: that call overflows the stack
  // once a block holds about 125,000 backtick runs
  const longestBacktickRun = backtickRunLengths.reduce(
    (longestRun, runLength) => Math.max(longestRun, runLength),
    0,
  )
  const fence = "`".repeat(Math.max(3, longestBacktickRun + 1))
  return [fence, ...indentedLines, fence]
}

/** Reattaches orphaned list markers to their items.
 *  - Some producers (notably Confluence exports) emit every list marker first
 *    in the content stream, so each marker becomes its own line at the start
 *    of the page's text and the items lose their numbering.
 *  - A line that is nothing but a marker (`MARKER_LINE_PATTERN`) merges into
 *    the nearest non-marker line within `LINE_GROUP_Y_THRESHOLD` of its y
 *    (ties: earliest line); the later x-sort puts the marker back in front of
 *    its text. A marker with no same-y partner stays a line of its own.
 *  - This is deliberately not a general same-y merge or y-sort: multi-column
 *    layouts read coherently cell by cell in stream order, and any global
 *    reorder would interleave their columns row by row. */
const rejoinOrphanedMarkers = (
  lines: readonly (readonly StructuredTextItem[])[],
): readonly (readonly StructuredTextItem[])[] => {
  const lineTexts = lines.map((line) => {
    return line
      .map((item) => item.str)
      .join(" ")
      .trim()
  })
  const isMarkerLine = lineTexts.map((lineText) => MARKER_LINE_PATTERN.test(lineText))
  const lineY = (line: readonly StructuredTextItem[]): number => line[0]?.y ?? Infinity

  // Extra items destined for each target line, keyed by target line index.
  const rejoinedItemsByTarget = new Map<number, StructuredTextItem[]>()
  const absorbedMarkerIndices = new Set<number>()

  for (const [markerIndex, markerLine] of lines.entries()) {
    if (!isMarkerLine[markerIndex]) continue

    const markerY = lineY(markerLine)
    const targetCandidates = lines
      .map((line, lineIndex) => ({
        lineIndex,
        distance: Math.abs(lineY(line) - markerY),
      }))
      .filter((candidate) => {
        return !isMarkerLine[candidate.lineIndex] && candidate.distance < LINE_GROUP_Y_THRESHOLD
      })

    // toSorted is stable, so on a distance tie the earliest line stays first
    const nearestTarget = targetCandidates.toSorted(
      (firstCandidate, secondCandidate) => firstCandidate.distance - secondCandidate.distance,
    )[0]

    if (!nearestTarget) continue

    const targetItems = rejoinedItemsByTarget.get(nearestTarget.lineIndex) ?? []
    rejoinedItemsByTarget.set(nearestTarget.lineIndex, [...targetItems, ...markerLine])
    absorbedMarkerIndices.add(markerIndex)
  }

  return lines
    .map((line, lineIndex) => {
      // Markers lead the merged line: for LTR lines the x-sort would order
      // them anyway, but RTL lines skip the x-sort and keep this order.
      const rejoinedItems = rejoinedItemsByTarget.get(lineIndex)
      return rejoinedItems ? [...rejoinedItems, ...line] : line
    })
    .filter((_line, lineIndex) => !absorbedMarkerIndices.has(lineIndex))
}

type LineSegment = {
  fenced: boolean
  orderedLines: (readonly StructuredTextItem[])[]
}

/** An output line without its heading marks. `fontSize` is the line's dominant
 *  size, which decides once every page is read whether the line is a heading;
 *  a line of a code block has none. */
type RenderedLine = Readonly<{ text: string; fontSize?: number }>

/** Renders one page's lines as output lines: each run of fully-monospace
 *  lines becomes one fenced block, and every other line becomes plain text. */
const renderPageLines = (lines: readonly (readonly StructuredTextItem[])[]): RenderedLine[] => {
  // Partition the page's lines into alternating fenced/plain segments —
  // consecutive fully-monospace lines form one fence block, so the block
  // can compute a shared left margin for indentation reconstruction.
  const lineSegments: LineSegment[] = []
  for (const line of lines) {
    const orderedItems = orderLineItems(line)
    const isFullyMonospaceLine = orderedItems.every(isMonospaceItem)
    const currentSegment = lineSegments.at(-1)

    if (currentSegment && currentSegment.fenced === isFullyMonospaceLine) {
      currentSegment.orderedLines.push(orderedItems)
    } else {
      lineSegments.push({
        fenced: isFullyMonospaceLine,
        orderedLines: [orderedItems],
      })
    }
  }

  const pageLines: RenderedLine[] = []
  for (const segment of lineSegments) {
    if (segment.fenced) {
      // One push per line, like plain lines below: spreading a fence block of
      // about 125,000 lines into a single push call overflows the stack
      for (const fenceLine of renderFenceBlock(segment.orderedLines)) {
        pageLines.push({ text: fenceLine })
      }
      continue
    }
    for (const orderedItems of segment.orderedLines) {
      const lineText = renderLineText(orderedItems)

      if (!lineText) continue

      const fontSize = dominantFontSize(characterVolumeBySize(orderedItems))
      pageLines.push({ text: lineText, fontSize })
    }
  }
  return pageLines
}

/** A line's UTF-8 size in the finished rendition, its line break included. */
const lineBytes = (line: string): number => Buffer.byteLength(line, "utf8") + 1

/** The lines between the pages' text and the list of links. */
const LINKS_HEADING_LINES = ["", "Links:"]

/** The marks a heading level puts before its line, the space included. */
const headingMarks = (level: number): string => `${"#".repeat(level)} `

/** Builds the markdown rendition of a PDF, or of the pages one index read
 *  covers, from pages added in order: a header with the title (only when the
 *  pages start at page 1), heading hierarchy from
 *  font sizes relative to the dominant body size, fenced code blocks for
 *  fully-monospace lines with inline code for monospace runs inside mixed
 *  lines, page separators, and a deduplicated links footer.
 *
 *  Heading levels rank the sizes of every page added, so a line's marks are
 *  known only at the end. `byteLength` gives the exact size `toMarkdown` would
 *  have from running totals, so a caller can stop at a size without rendering
 *  the earlier pages again after each new one. */
const createPdfRendition = (params: {
  title: string | undefined
  totalPages: number
  firstPage: number
}) => {
  const { title, totalPages, firstPage } = params
  const pagesWithText: Array<{ separatorLines: string[]; lines: RenderedLine[] }> = []
  const linkUrls = new Set<string>()
  const volumeBySize = new Map<number, number>()
  const lineCountBySize = new Map<number, number>()

  // The sizes of what the pages added so far, before heading marks
  let pageBytes = 0
  let linkLineBytes = 0

  const headerLines = (): string[] => {
    if (firstPage > 1) return []

    const linkCount = linkUrls.size > 0 ? [`Links: ${linkUrls.size}`] : []
    return [
      [`Title: ${title ?? "(untitled)"}`, `Pages: ${totalPages}`, ...linkCount].join(" | "),
      "",
    ]
  }

  const addPage = (page: {
    pageNumber: number
    pageItems: readonly StructuredTextItem[]
    pageLinkUrls: readonly string[]
  }): void => {
    for (const url of page.pageLinkUrls) {
      if (linkUrls.has(url)) continue
      linkUrls.add(url)
      linkLineBytes += lineBytes(`- ${url}`)
    }

    const itemLines = rejoinOrphanedMarkers(groupIntoLines(page.pageItems))

    // A page with no text renders nothing, not even its separator
    if (itemLines.length === 0) return

    const separatorLines = page.pageNumber > 1 ? ["", `--- Page ${page.pageNumber} ---`, ""] : []
    const lines = renderPageLines(itemLines)
    pagesWithText.push({ separatorLines, lines })

    for (const [size, volume] of characterVolumeBySize(page.pageItems.filter(hasVisibleText))) {
      volumeBySize.set(size, (volumeBySize.get(size) ?? 0) + volume)
    }
    for (const separatorLine of separatorLines) pageBytes += lineBytes(separatorLine)
    for (const { text, fontSize } of lines) {
      pageBytes += lineBytes(text)
      if (fontSize === undefined) continue
      lineCountBySize.set(fontSize, (lineCountBySize.get(fontSize) ?? 0) + 1)
    }
  }

  const byteLength = (): number => {
    const headerBytes = headerLines().reduce((total, line) => total + lineBytes(line), 0)
    const headingMarkBytes = [...buildHeadingLevels(volumeBySize)].reduce(
      (total, [size, level]) => {
        return total + (lineCountBySize.get(size) ?? 0) * headingMarks(level).length
      },
      0,
    )
    const linksHeadingBytes = LINKS_HEADING_LINES.reduce(
      (total, line) => total + lineBytes(line),
      0,
    )
    const footerBytes = linkUrls.size > 0 ? linksHeadingBytes + linkLineBytes : 0

    // The last line has no line break
    return headerBytes + pageBytes + headingMarkBytes + footerBytes - 1
  }

  const toMarkdown = (): string => {
    const headingLevels = buildHeadingLevels(volumeBySize)
    const toMarkedLine = ({ text, fontSize }: RenderedLine): string => {
      const level = fontSize === undefined ? undefined : headingLevels.get(fontSize)
      return level ? `${headingMarks(level)}${text}` : text
    }
    const footerLines =
      linkUrls.size > 0 ? [...LINKS_HEADING_LINES, ...[...linkUrls].map((url) => `- ${url}`)] : []

    return [
      ...headerLines(),
      ...pagesWithText.flatMap(({ separatorLines, lines }) => {
        return [...separatorLines, ...lines.map(toMarkedLine)]
      }),
      ...footerLines,
    ].join("\n")
  }

  return { addPage, byteLength, toMarkdown, hasText: (): boolean => pagesWithText.length > 0 }
}

/** Result of PDF text extraction. `text` is the markdown rendition; `totalPages` lets a caller
 *  say in an error message that a scanned PDF has pages but no text, and point at the page-image
 *  read (`raw: true` on vault_read_file). */
export type PdfTextResult = Readonly<{
  text: string
  totalPages: number
}>

/** pdfjs types a page's annotations as `any`, so each field is checked before use. */
const webLinkUrls = (
  annotations: ReadonlyArray<{ subtype?: unknown; url?: unknown }>,
): ReadonlyArray<string> => {
  return annotations.flatMap((annotation) => {
    const { subtype, url } = annotation
    const isWebLink = subtype === "Link" && typeof url === "string" && url.length > 0

    return isWebLink ? [url] : []
  })
}

/** One page's text items and web links. The page's resources are freed even when the read fails. */
const readPdfPage = async (
  proxy: PDFDocumentProxy,
  pageNumber: number,
): Promise<{ pageItems: StructuredTextItem[]; pageLinkUrls: ReadonlyArray<string> }> => {
  const page = await proxy.getPage(pageNumber)
  try {
    const pageItems = structuredPageItems(await page.getTextContent())
    const pageLinkUrls = webLinkUrls(await page.getAnnotations())
    return { pageItems, pageLinkUrls }
  } finally {
    page.cleanup()
  }
}

/** The text of the pages one index read covered. `nextPage` is where the next read goes on, and is
 *  absent once search has read all it keeps of the document's pages. */
export type PdfIndexRead = PdfTextResult & Readonly<{ nextPage?: number | undefined }>

/** Reads one stretch of a PDF for search, from `firstPage`, until its markdown rendition reaches
 *  INDEX_READ_STOP_BYTES, it has read MAX_INDEX_READ_PAGES pages, or no page is left.
 *  - The page that reaches the byte limit is returned whole, so the text can run past the limit by
 *    that page, and by the whole footer of links. The child cuts only at MAX_INDEX_RESULT_BYTES.
 *  - The byte limit ends a read only once a page has visible text, because until then the text is
 *    empty, however large the links footer grows.
 *  - Headings are ranked over the pages of this read alone.
 *  - A `firstPage` past the last page, as when the file shrank since the read before, reads nothing
 *    and returns no `nextPage`. */
export const extractPdfIndexText = async (params: {
  pdfData: Uint8Array
  firstPage: number
}): Promise<PdfIndexRead> => {
  const { pdfData, firstPage } = params
  // Opened again for each read, because the child keeps no document between requests
  const proxy = await createPdfDocumentProxy(pdfData)
  try {
    const meta = await getMeta(proxy)
    const totalPages = proxy.numPages
    const lastSearchedPage = Math.min(totalPages, MAX_INDEXED_PDF_PAGES)
    const lastPageOfRead = Math.min(lastSearchedPage, firstPage + MAX_INDEX_READ_PAGES - 1)
    const rendition = createPdfRendition({ title: meta.info.Title, totalPages, firstPage })

    // Reassigned on each page, because the byte limit can end the read after any of them
    let nextPage = firstPage
    while (nextPage <= lastPageOfRead) {
      rendition.addPage({ pageNumber: nextPage, ...(await readPdfPage(proxy, nextPage)) })
      nextPage += 1

      const reachedStopBytes =
        rendition.hasText() && rendition.byteLength() >= INDEX_READ_STOP_BYTES

      if (reachedStopBytes) break
    }

    return {
      // A title or a links footer without visible text is not worth a search result
      text: rendition.hasText() ? rendition.toMarkdown() : "",
      totalPages,
      ...(nextPage <= lastSearchedPage ? { nextPage } : {}),
    }
  } finally {
    await proxy.loadingTask.destroy()
  }
}

/**
 * Extracts structured text from a PDF buffer — creates a pdfjs proxy,
 * extracts text items and metadata, reconstructs a markdown rendition
 * with headings, code blocks, and links, then disposes the proxy.
 * Returns empty text when the PDF has no extractable content
 * (scanned/image-only documents); totalPages is always populated.
 */
export const extractPdfText = async (pdfData: Uint8Array): Promise<PdfTextResult> => {
  const proxy = await createPdfDocumentProxy(pdfData)
  try {
    const meta = await getMeta(proxy)
    const { totalPages, items: itemsByPage } = await extractTextItems(proxy)
    const { links: linksByPage } = await extractLinks(proxy)

    const rendition = createPdfRendition({ title: meta.info.Title, totalPages, firstPage: 1 })
    for (const [pageIndex, pageItems] of itemsByPage.entries()) {
      rendition.addPage({
        pageNumber: pageIndex + 1,
        pageItems,
        pageLinkUrls: linksByPage[pageIndex] ?? [],
      })
    }

    return { text: rendition.hasText() ? rendition.toMarkdown() : "", totalPages }
  } finally {
    await proxy.loadingTask.destroy()
  }
}
