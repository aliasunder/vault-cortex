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

/** Inside an inline <svg>, the tooltip and the description a browser never
 *  shows on the page. Outside one, <title> is the page's own title. */
const SVG_TOOLTIP_ELEMENTS: ReadonlySet<string> = new Set(["title", "desc"])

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
  oweSpace: () => void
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
  // are lets: whether the output sits at a line start, whether a space is
  // owed before the next word, and the UTF-8 bytes written so far.
  let atLineStart = true
  let spaceOwed = false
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
      if (hasLeadingGap) spaceOwed = true
      return
    }

    const needsSpaceBefore = !atLineStart && (spaceOwed || hasLeadingGap)

    if (needsSpaceBefore) emit(" ")
    emit(words)
    atLineStart = false
    spaceOwed = hasTrailingGap
  }

  const breakLine = (): void => {
    if (!atLineStart) emit("\n")
    atLineStart = true
    spaceOwed = false
  }

  const oweSpace = (): void => {
    spaceOwed = true
  }

  const readText = (): string => textParts.join("").trimEnd()

  return { appendText, breakLine, oweSpace, readText }
}

/** Whether an element's opening or closing tag shows on the page: "hidden"
 *  when the tag opens a hidden element or sits inside one. */
type TagVisibility = "shown" | "hidden"

/** Tracks the hidden elements a page has open and how many inline <svg>
 *  elements are open, tag by tag in document order. */
type HiddenElementTracker = {
  openElement: (tagName: string) => TagVisibility
  closeElement: (tagName: string) => TagVisibility
  /** Undoes the tag that opened just before, when SVG honours its slash. */
  closeSelfClosingElement: () => void
  isInsideHiddenElement: () => boolean
}

const createHiddenElementTracker = (): HiddenElementTracker => {
  const hiddenElementStack: string[] = []

  // Threaded in document order: how many inline <svg> elements are open, and
  // what opening the last tag did, so a self-closing slash can undo it
  let openSvgCount = 0
  let lastOpenEffect: "pushed-svg-tooltip" | "counted-svg" | "none" = "none"

  const isInsideHiddenElement = (): boolean => hiddenElementStack.length > 0

  // A self-closing <script/> still opens it, because HTML ignores the slash on
  // an element that is not void, so the name alone decides.
  const openElement = (tagName: string): TagVisibility => {
    const isSvgTooltip = openSvgCount > 0 && SVG_TOOLTIP_ELEMENTS.has(tagName)
    const opensHiddenElement = HIDDEN_ELEMENTS.has(tagName) || isSvgTooltip

    if (opensHiddenElement) {
      hiddenElementStack.push(tagName)
      lastOpenEffect = isSvgTooltip ? "pushed-svg-tooltip" : "none"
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

  // SVG honours a self-closing slash, so <svg/>, and a <desc/> or <title/>
  // inside one, hold nothing; a tooltip left open would hide the rest of the
  // page. The tokenizer still reads text after a <title/> raw until </title>,
  // as it does after a self-closing <script/>, which stays open. The
  // tokenizer reports the slash right after its tag opens, so this undoes that
  // tag alone.
  const closeSelfClosingElement = (): void => {
    const insideSvg = openSvgCount > 0

    if (!insideSvg) return
    switch (lastOpenEffect) {
      case "pushed-svg-tooltip":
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

  return { openElement, closeElement, closeSelfClosingElement, isInsideHiddenElement }
}

/**
 * The text a browser would show for an HTML page: hidden elements, tags and
 * comments dropped, entities decoded, one line per block element, and every
 * other run of whitespace collapsed to one space.
 * - Reading stops once the text reaches `maxBytes` of UTF-8, so the result can
 *   run past it by up to the text between two tags; the caller cuts it to size.
 * - The tokenizer keeps no element stack, so unclosed tags cost no more than
 *   closed ones and the time stays linear in the page's size.
 * - A hidden element ends only at a closing tag with its own name, so a stray
 *   or mismatched closing tag never shows the text inside it.
 */
export const extractHtmlVisibleText = (params: { html: string; maxBytes: number }): string => {
  const { html } = params
  const hiddenElements = createHiddenElementTracker()
  const writer = createVisibleTextWriter({
    maxBytes: params.maxBytes,
    // The writer reaches its budget only inside tokenizer.write below, so
    // `tokenizer` exists by then
    onBudgetReached: () => tokenizer.pause(),
  })

  const appendVisibleText = (text: string): void => {
    if (!hiddenElements.isInsideHiddenElement()) writer.appendText(text)
  }

  /** Lowercased, because HTML tag names ignore letter case. */
  const readTagName = (start: number, end: number): string => html.slice(start, end).toLowerCase()

  const writeTagBoundary = (tagName: string): void => {
    if (LINE_BREAKING_ELEMENTS.has(tagName)) writer.breakLine()
    if (CELL_ELEMENTS.has(tagName)) writer.oweSpace()
  }

  const tokenizer = new Tokenizer(
    {},
    {
      ontext: (start, end) => appendVisibleText(html.slice(start, end)),
      ontextentity: (codePoint) => appendVisibleText(String.fromCodePoint(codePoint)),
      onopentagname: (start, end) => {
        const tagName = readTagName(start, end)

        if (hiddenElements.openElement(tagName) === "shown") writeTagBoundary(tagName)
      },
      onclosetag: (start, end) => {
        const tagName = readTagName(start, end)

        if (hiddenElements.closeElement(tagName) === "shown") writeTagBoundary(tagName)
      },
      onselfclosingtag: () => hiddenElements.closeSelfClosingElement(),
      onattribdata: ignoreToken,
      onattribentity: ignoreToken,
      onattribend: ignoreToken,
      onattribname: ignoreToken,
      oncdata: ignoreToken,
      oncomment: ignoreToken,
      ondeclaration: ignoreToken,
      onend: ignoreToken,
      onopentagend: ignoreToken,
      onprocessinginstruction: ignoreToken,
    },
  )

  tokenizer.write(html)

  // pause() clears `running`, so only a page read to its end is ended. Ending
  // emits the text the tokenizer still holds there, such as an unfinished entity.
  if (tokenizer.running) tokenizer.end()
  return writer.readText()
}
