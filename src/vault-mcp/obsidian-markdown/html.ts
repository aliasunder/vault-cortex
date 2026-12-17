import { Tokenizer } from "htmlparser2"

/** Elements whose content a browser does not show on the page.
 *  - script, style, noscript and template hold code, styling, fallback and
 *    inert markup.
 *  - iframe, noembed and noframes hold fallback content that the tokenizer
 *    reads as raw text, markup included, and that modern browsers never show. */
const HIDDEN_ELEMENTS: ReadonlySet<string> = new Set([
  "script",
  "style",
  "noscript",
  "template",
  "iframe",
  "noembed",
  "noframes",
])

/** Inside an inline <svg> on an HTML page, what a browser never shows on the
 *  page: the tooltip, the description and the RDF metadata tools write.
 *  Outside one, <title> is the page's own title. */
const HIDDEN_INSIDE_INLINE_SVG: ReadonlySet<string> = new Set(["title", "desc", "metadata"])

/** Inside an SVG file, what tools store beside the drawing: RDF metadata
 *  (format, type URIs, license), and Illustrator's own copy of the file in
 *  base64, <i:pgf> or <i:aipgf>. The file's titles and descriptions are the
 *  names its author gave the image and its shapes, the words a search for it
 *  uses. */
const HIDDEN_INSIDE_SVG_FILE: ReadonlySet<string> = new Set(["metadata", "pgf", "aipgf"])

/** Inside an <svg>, each label, title and description sits apart from the
 *  rest, so each starts and ends a line of its own. */
const SVG_LINE_ELEMENTS: ReadonlySet<string> = new Set(["text", "title", "desc"])

/** Elements that start and end on a line of their own when a page renders. */
const LINE_BREAKING_ELEMENTS: ReadonlySet<string> = new Set([
  "address",
  "article",
  "aside",
  "blockquote",
  "br",
  "caption",
  "dd",
  "details",
  "dialog",
  "div",
  "dl",
  "dt",
  "fieldset",
  "figcaption",
  "figure",
  "footer",
  "form",
  "h1",
  "h2",
  "h3",
  "h4",
  "h5",
  "h6",
  "header",
  "hgroup",
  "hr",
  "li",
  "main",
  "nav",
  "ol",
  "p",
  "pre",
  "section",
  "summary",
  "table",
  "title",
  "tr",
  "ul",
])

/** Table cells sit side by side, so a cell boundary separates words. */
const CELL_ELEMENTS: ReadonlySet<string> = new Set(["td", "th"])

/** Any run of whitespace, the no-break space included. */
const WHITESPACE_RUN = /\s+/g

/** Attributes, comments, doctypes and the tokenizer's other events hold no
 *  visible text. */
const ignoreToken = (): void => {}

/** Writes visible text as a page lays it out: whitespace runs collapse to one
 *  space, and a line break or a space separates words only between words. */
type VisibleTextWriter = {
  appendText: (text: string) => void
  breakLine: () => void
  /** Separates the next word from the last one by a space. */
  separateNextWord: () => void
  readText: () => string
}

/** A writer that calls `onBudgetReached` after every write that leaves its
 *  UTF-8 output at or past `maxBytes`, so the caller can stop reading. */
const createVisibleTextWriter = (params: {
  maxBytes: number
  onBudgetReached: () => void
}): VisibleTextWriter => {
  const textParts: string[] = []

  // Collapsing state threads through every call in document order, so these
  // are lets: whether the output sits at a line start, whether a space goes
  // before the next word, and the UTF-8 bytes written so far.
  let atLineStart = true
  let spaceBeforeNextWord = false
  let textBytes = 0

  const emit = (text: string): void => {
    textParts.push(text)
    textBytes += Buffer.byteLength(text, "utf8")

    if (textBytes >= params.maxBytes) params.onBudgetReached()
  }

  const appendText = (text: string): void => {
    const collapsedText = text.replace(WHITESPACE_RUN, " ")
    const words = collapsedText.trim()
    const hasLeadingGap = collapsedText.startsWith(" ")
    const hasTrailingGap = collapsedText.endsWith(" ")

    if (!words) {
      // Text that is only whitespace still separates the words around it
      if (collapsedText) spaceBeforeNextWord = true
      return
    }

    const needsSpaceBefore = !atLineStart && (spaceBeforeNextWord || hasLeadingGap)

    if (needsSpaceBefore) emit(" ")
    emit(words)
    atLineStart = false
    spaceBeforeNextWord = hasTrailingGap
  }

  const breakLine = (): void => {
    if (!atLineStart) emit("\n")
    atLineStart = true
    spaceBeforeNextWord = false
  }

  const separateNextWord = (): void => {
    spaceBeforeNextWord = true
  }

  const readText = (): string => textParts.join("").trimEnd()

  return { appendText, breakLine, separateNextWord, readText }
}

/** Whether an element's opening or closing tag shows on the page: "hidden"
 *  when the tag opens a hidden element or sits inside one. */
type TagVisibility = "shown" | "hidden"

/** What the text comes from, which decides how SVG elements read:
 *  - "html": an HTML page, where an inline <svg> follows HTML's parsing;
 *  - "svg": an SVG file, which is XML, so every element reads as SVG. */
type DocumentKind = "html" | "svg"

/** Tracks the hidden elements a document has open and how many <svg>
 *  elements are open, tag by tag in document order. */
type HiddenElementTracker = {
  /** Records an opening tag once it ends, when the tokenizer has said whether
   *  a slash closed it. */
  openElement: (params: { tagName: string; selfClosing: boolean }) => TagVisibility
  closeElement: (tagName: string) => TagVisibility
  isInsideHiddenElement: () => boolean
  isInsideSvg: () => boolean
}

const createHiddenElementTracker = (documentKind: DocumentKind): HiddenElementTracker => {
  const hiddenElementStack: string[] = []
  const hiddenInsideSvg = documentKind === "svg" ? HIDDEN_INSIDE_SVG_FILE : HIDDEN_INSIDE_INLINE_SVG

  // The open-<svg> count threads through the tags in document order
  let openSvgCount = 0

  const isInsideHiddenElement = (): boolean => hiddenElementStack.length > 0

  const isInsideSvg = (): boolean => openSvgCount > 0

  const openElement = (params: { tagName: string; selfClosing: boolean }): TagVisibility => {
    const { tagName, selfClosing } = params
    const isHiddenInsideSvg = isInsideSvg() && hiddenInsideSvg.has(tagName)
    const opensHiddenElement = HIDDEN_ELEMENTS.has(tagName) || isHiddenInsideSvg

    if (opensHiddenElement) {
      // An SVG file is XML, so a slash closes every element in it. On a page it
      // closes only a <title/>, <desc/> or <metadata/> inside an <svg>. A
      // browser ignores it on an HTML element, so a <template/> stays open.
      //
      // After a <script/>, <style/> or <title/>, the tokenizer reads raw text
      // up to the matching closing tag or the end of the page, even inside an
      // <svg>, where a browser closes all three.
      // - <script/> and <style/> stay open there too, which hides that text,
      //   because it would show as code and markup.
      // - <title/> closes there, which shows that text, markup included,
      //   because hiding it could lose the rest of the page.
      const slashCloses = selfClosing && (documentKind === "svg" || isHiddenInsideSvg)

      if (!slashCloses) hiddenElementStack.push(tagName)
      return "hidden"
    }
    if (isInsideHiddenElement()) return "hidden"

    // A self-closing <svg/> holds nothing, so it opens no SVG
    if (tagName === "svg" && !selfClosing) openSvgCount += 1
    return "shown"
  }

  const closeElement = (tagName: string): TagVisibility => {
    if (isInsideHiddenElement()) {
      if (hiddenElementStack.at(-1) === tagName) hiddenElementStack.pop()
      return "hidden"
    }
    // A stray </svg> leaves the count at zero
    if (tagName === "svg") openSvgCount = Math.max(0, openSvgCount - 1)
    return "shown"
  }

  return { openElement, closeElement, isInsideHiddenElement, isInsideSvg }
}

/** Whether a <tspan> begins a new line of its label. `lineY` is the y of the
 *  <tspan> that began the current line, or null when no <tspan> with a y did.
 *  - A y other than the line's begins one, as Inkscape and Figma write each
 *    line. The same y alone continues the line: Illustrator splits a word into
 *    one tspan per kerning change, all on one y.
 *  - A dy beside an x begins one, as Mermaid writes a wrapped line, even when
 *    the y repeats: D3 and Plotly write the label's y on every line.
 *  - Any other tspan styles part of a line, such as a subscript. */
const startsNewTspanLine = (params: {
  attributes: ReadonlyMap<string, string>
  lineY: string | null
}): boolean => {
  const { attributes, lineY } = params
  const tspanY = attributes.get("y")

  if (tspanY && tspanY !== lineY) return true
  return attributes.has("dy") && attributes.has("x")
}

/** An opening tag the tokenizer has named but not yet ended. */
type OpeningTag = {
  tagName: string
  /** A <tspan>'s attribute values by name, which decide whether it starts a
   *  line; null on every other tag. */
  tspanAttributes: Map<string, string> | null
  /** The <tspan> attribute whose value the tokenizer reports next; empty on
   *  every other tag. */
  attributeName: string
}

/**
 * The text a document shows, with its tags, comments and hidden elements
 * dropped, its entities decoded, one line per block element, and every other
 * run of whitespace collapsed to one space. Inside an <svg>, each label, title
 * and description gets a line of its own.
 * - Reading stops once the text reaches `maxBytes` of UTF-8, so the result can
 *   run past it by up to the text between two tags; the caller cuts it to size.
 * - The tokenizer keeps no element stack, so unclosed tags cost no more than
 *   closed ones and the time stays linear in the document's size.
 * - A hidden element ends only at a closing tag with its own name, so a stray
 *   or mismatched closing tag never shows the text inside it.
 */
const extractVisibleText = (params: {
  source: string
  maxBytes: number
  documentKind: DocumentKind
}): string => {
  const { source, documentKind } = params
  const hiddenElementTracker = createHiddenElementTracker(documentKind)
  const writer = createVisibleTextWriter({
    maxBytes: params.maxBytes,
    // The writer reaches its budget only inside tokenizer.write below, so
    // `tokenizer` exists by then
    onBudgetReached: () => tokenizer.pause(),
  })

  // The tag being opened, from its name to the end of its opening tag, where
  // the tokenizer reports either a plain end or a self-closing slash; null
  // between tags
  let openingTag: OpeningTag | null = null

  // The y of the <tspan> that began the current line of an SVG label, carried
  // from one <tspan> to the next; null at the start of each <text>
  let labelLineY: string | null = null

  const appendVisibleText = (text: string): void => {
    // An SVG file has no text outside its <svg>: what reads as text there is
    // the end of its doctype's entity list
    if (documentKind === "svg" && !hiddenElementTracker.isInsideSvg()) return
    if (!hiddenElementTracker.isInsideHiddenElement()) writer.appendText(text)
  }

  /** Lowercased, because HTML tag and attribute names ignore letter case. */
  const readName = (start: number, end: number): string => source.slice(start, end).toLowerCase()

  /** Without the namespace prefix an SVG file can put on every element, as in
   *  <svg:text>; an HTML page has no prefixes. */
  const readTagName = (start: number, end: number): string => {
    const tagName = readName(start, end)

    return documentKind === "svg" ? tagName.slice(tagName.indexOf(":") + 1) : tagName
  }

  const writeTagBoundary = (tagName: string): void => {
    const isSvgLineElement = hiddenElementTracker.isInsideSvg() && SVG_LINE_ELEMENTS.has(tagName)

    if (LINE_BREAKING_ELEMENTS.has(tagName) || isSvgLineElement) writer.breakLine()
    if (CELL_ELEMENTS.has(tagName)) writer.separateNextWord()
  }

  const finishOpeningTag = (selfClosing: boolean): void => {
    if (!openingTag) return

    const { tagName, tspanAttributes } = openingTag
    openingTag = null
    if (hiddenElementTracker.openElement({ tagName, selfClosing }) === "hidden") return

    writeTagBoundary(tagName)
    if (tagName === "text") labelLineY = null

    // A self-closing <tspan> holds no characters, so it starts no line
    const startsTspanLine =
      !selfClosing &&
      tspanAttributes !== null &&
      hiddenElementTracker.isInsideSvg() &&
      startsNewTspanLine({ attributes: tspanAttributes, lineY: labelLineY })

    if (!startsTspanLine) return

    writer.breakLine()
    labelLineY = tspanAttributes.get("y") ?? null
  }

  const tokenizer = new Tokenizer(
    // HTML mode for both kinds: XML mode decodes only XML's five named
    // entities, so an SVG written by an HTML tool would keep &nbsp; as a word
    {},
    {
      ontext: (start, end) => appendVisibleText(source.slice(start, end)),
      ontextentity: (codePoint) => appendVisibleText(String.fromCodePoint(codePoint)),
      onopentagname: (start, end) => {
        const tagName = readTagName(start, end)

        openingTag = {
          tagName,
          tspanAttributes: tagName === "tspan" ? new Map() : null,
          attributeName: "",
        }
      },
      onattribname: (start, end) => {
        if (openingTag?.tspanAttributes) openingTag.attributeName = readName(start, end)
      },
      onattribdata: (start, end) => {
        openingTag?.tspanAttributes?.set(openingTag.attributeName, source.slice(start, end))
      },
      onopentagend: () => finishOpeningTag(false),
      onselfclosingtag: () => finishOpeningTag(true),
      onclosetag: (start, end) => {
        const tagName = readTagName(start, end)

        if (hiddenElementTracker.closeElement(tagName) === "shown") writeTagBoundary(tagName)
      },
      // - An SVG file is XML, where a CDATA section is text and its entities
      //   stay as written.
      // - A page drops every CDATA section. A browser shows one inside an inline
      //   <svg> but not in the HTML a <foreignObject> holds, and the open-<svg>
      //   count cannot tell the two apart.
      // - endIndex sits on the section's closing >, and endOffset counts the ]]
      //   before it.
      oncdata: (start, endIndex, endOffset) => {
        if (documentKind === "svg") appendVisibleText(source.slice(start, endIndex - endOffset))
      },
      // Every element of an SVG file is SVG, so its <title>, <style> and
      // <script> hold markup, not raw text, and a <title/> closes. An HTML
      // page reads them as HTML does outside an inline <svg>.
      isInForeignContext: () => documentKind === "svg",
      onattribentity: ignoreToken,
      onattribend: ignoreToken,
      oncomment: ignoreToken,
      ondeclaration: ignoreToken,
      onend: ignoreToken,
      onprocessinginstruction: ignoreToken,
    },
  )

  tokenizer.write(source)

  // pause() clears `running`, so only a document read to its end is ended.
  // Ending emits the text the tokenizer still holds there, such as an
  // unfinished entity.
  if (tokenizer.running) tokenizer.end()
  return writer.readText()
}

/** The text a browser would show for an HTML page, with the page's own
 *  <title> as a line of its own. An inline <svg>'s labels show, each on its own
 *  line, and its titles, descriptions and metadata, which a browser never
 *  shows on the page, are dropped. */
export const extractHtmlVisibleText = (params: { html: string; maxBytes: number }): string => {
  return extractVisibleText({
    source: params.html,
    maxBytes: params.maxBytes,
    documentKind: "html",
  })
}

/** The text of an SVG file: its labels, titles and descriptions, each on its
 *  own line, and the text of any HTML it embeds. Its RDF metadata, styles,
 *  scripts and Illustrator's copy of the drawing are dropped. */
export const extractSvgText = (params: { svg: string; maxBytes: number }): string => {
  return extractVisibleText({ source: params.svg, maxBytes: params.maxBytes, documentKind: "svg" })
}
