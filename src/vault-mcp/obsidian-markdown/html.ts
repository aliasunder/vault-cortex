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

/** Inside an SVG file, only the RDF metadata tools write (format, type URIs,
 *  license). Its titles and descriptions are the names its author gave the
 *  image and its shapes, the words a search for it uses. */
const HIDDEN_INSIDE_SVG_FILE: ReadonlySet<string> = new Set(["metadata"])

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

/** A writer that calls `onBudgetReached` once its UTF-8 output reaches
 *  `maxBytes`, so the caller can stop reading. */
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
  openElement: (tagName: string) => TagVisibility
  closeElement: (tagName: string) => TagVisibility
  /** Undoes the tag that opened just before, when its slash closes it. */
  closeSelfClosingElement: () => void
  isInsideHiddenElement: () => boolean
  isInsideSvg: () => boolean
}

const createHiddenElementTracker = (documentKind: DocumentKind): HiddenElementTracker => {
  const hiddenElementStack: string[] = []
  const hiddenInsideSvg = documentKind === "svg" ? HIDDEN_INSIDE_SVG_FILE : HIDDEN_INSIDE_INLINE_SVG

  // The open-<svg> count and the last tag's effect thread through the tags in
  // document order, so a self-closing slash can undo the tag it ends
  let openSvgCount = 0
  let lastOpenEffect: "pushed-closable-hidden" | "counted-svg" | "none" = "none"

  const isInsideHiddenElement = (): boolean => hiddenElementStack.length > 0

  const isInsideSvg = (): boolean => openSvgCount > 0

  const openElement = (tagName: string): TagVisibility => {
    const isHiddenInsideSvg = isInsideSvg() && hiddenInsideSvg.has(tagName)
    const opensHiddenElement = HIDDEN_ELEMENTS.has(tagName) || isHiddenInsideSvg

    if (opensHiddenElement) {
      hiddenElementStack.push(tagName)
      // A slash closes every element of an SVG file, which is XML. An HTML
      // page honours it only on an SVG element, so a self-closing <script/>
      // there stays open, and the name alone decides.
      const slashCloses = documentKind === "svg" || isHiddenInsideSvg

      lastOpenEffect = slashCloses ? "pushed-closable-hidden" : "none"
      return "hidden"
    }

    lastOpenEffect = "none"
    if (isInsideHiddenElement()) return "hidden"

    if (tagName === "svg") {
      openSvgCount += 1
      lastOpenEffect = "counted-svg"
    }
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

  // A self-closing <svg/>, <desc/> or <metadata/> holds nothing, and a hidden
  // element left open would hide the rest of the document. The tokenizer
  // reports the slash right after its tag opens, so this undoes that tag alone.
  // On an HTML page the tokenizer still reads the text after a <title/> raw
  // until </title>, as it does after a self-closing <script/>.
  const closeSelfClosingElement = (): void => {
    switch (lastOpenEffect) {
      case "pushed-closable-hidden":
        hiddenElementStack.pop()
        break
      case "counted-svg":
        openSvgCount -= 1
        break
      case "none":
        break
    }
    lastOpenEffect = "none"
  }

  return {
    openElement,
    closeElement,
    closeSelfClosingElement,
    isInsideHiddenElement,
    isInsideSvg,
  }
}

/** A <tspan> with its own y, or with a dy beside an x that moves it back to
 *  the line's start, begins a new line of its label, as Inkscape, Figma, D3
 *  and Mermaid write one. A tspan with neither styles part of a line, such as
 *  a subscript, so it joins the text around it. */
const startsNewTspanLine = (attributeNames: ReadonlySet<string>): boolean => {
  return attributeNames.has("y") || (attributeNames.has("dy") && attributeNames.has("x"))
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

  // The attribute names of an open <tspan> inside an <svg>, gathered until
  // its opening tag ends, because only they say whether it starts a new line.
  // Null while any other tag opens.
  let openTspanAttributeNames: Set<string> | null = null

  const appendVisibleText = (text: string): void => {
    if (!hiddenElementTracker.isInsideHiddenElement()) writer.appendText(text)
  }

  /** Lowercased, because HTML tag and attribute names ignore letter case. */
  const readName = (start: number, end: number): string => source.slice(start, end).toLowerCase()

  const writeTagBoundary = (tagName: string): void => {
    const isSvgLineElement = hiddenElementTracker.isInsideSvg() && SVG_LINE_ELEMENTS.has(tagName)

    if (LINE_BREAKING_ELEMENTS.has(tagName) || isSvgLineElement) writer.breakLine()
    if (CELL_ELEMENTS.has(tagName)) writer.separateNextWord()
  }

  const tokenizer = new Tokenizer(
    {},
    {
      ontext: (start, end) => appendVisibleText(source.slice(start, end)),
      ontextentity: (codePoint) => appendVisibleText(String.fromCodePoint(codePoint)),
      onopentagname: (start, end) => {
        const tagName = readName(start, end)
        const tagVisibility = hiddenElementTracker.openElement(tagName)
        const isShownSvgTspan =
          tagVisibility === "shown" && tagName === "tspan" && hiddenElementTracker.isInsideSvg()

        if (tagVisibility === "shown") writeTagBoundary(tagName)
        openTspanAttributeNames = isShownSvgTspan ? new Set() : null
      },
      onattribname: (start, end) => openTspanAttributeNames?.add(readName(start, end)),
      onopentagend: () => {
        if (openTspanAttributeNames && startsNewTspanLine(openTspanAttributeNames)) {
          writer.breakLine()
        }
        openTspanAttributeNames = null
      },
      onclosetag: (start, end) => {
        const tagName = readName(start, end)

        if (hiddenElementTracker.closeElement(tagName) === "shown") writeTagBoundary(tagName)
      },
      onselfclosingtag: () => {
        hiddenElementTracker.closeSelfClosingElement()
        openTspanAttributeNames = null
      },
      // An SVG file is XML, where a CDATA section is text and its entities
      // stay as written. An HTML page keeps ignoring one.
      oncdata: (start, endIndex, endOffset) => {
        if (documentKind === "svg") appendVisibleText(source.slice(start, endIndex - endOffset))
      },
      // Every element of an SVG file is SVG, so its <title>, <style> and
      // <script> hold markup, not raw text, and a <title/> closes. An HTML
      // page reads them as HTML does outside an inline <svg>.
      isInForeignContext: () => documentKind === "svg",
      onattribdata: ignoreToken,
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

/** The text a browser would show for an HTML page. An inline <svg>'s labels
 *  show, each on its own line, and its titles, descriptions and metadata,
 *  which a browser never shows on the page, are dropped. */
export const extractHtmlVisibleText = (params: { html: string; maxBytes: number }): string => {
  return extractVisibleText({
    source: params.html,
    maxBytes: params.maxBytes,
    documentKind: "html",
  })
}

/** The text of an SVG file: its labels, titles and descriptions, each on its
 *  own line, and the text of any HTML it embeds. Its RDF metadata, styles and
 *  scripts are dropped. */
export const extractSvgText = (params: { svg: string; maxBytes: number }): string => {
  return extractVisibleText({ source: params.svg, maxBytes: params.maxBytes, documentKind: "svg" })
}
