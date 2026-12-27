import parseEntities from "parse-entities"
import { parseObsidianMarkdown } from "../../obsidian-remark-parser.js"
import type { ParsedNode } from "../../remark-parse-types.js"

/** Matches a wikilink at lastIndex as Obsidian reads one: `[[`, at least one
 *  character, and the first `]]`, with no second `[[` between them. */
const WIKILINK_AT_INDEX = /!?\[\[(?<content>(?:(?!\[\[)[^])+?)\]\]/y

/** Matches an odd run of backslashes at the end of a text. */
const ODD_BACKSLASH_RUN = /(?<!\\)\\(?:\\\\)*$/

/** A frozen recognizer, an independent oracle for the Templater scan. */
const legacyTemplater = /<%[-+*_~]?.*?%>/g

/** The inline code spans extractFromBody masks before it scans a line. */
const inlineCode = /`+[^`\n]*`+/g

/** Replaces inline code and Templater expressions with spaces, as
 *  extractFromBody does before it scans a line. */
export const maskLikeExtraction = (line: string): string => {
  return line
    .replace(inlineCode, (match) => " ".repeat(match.length))
    .replace(legacyTemplater, (match) => " ".repeat(match.length))
}

const safeDecodeUri = (encoded: string): string | null => {
  try {
    return decodeURI(encoded)
  } catch {
    return null
  }
}

/** A remark link URL normalized the way Obsidian stores a link, then cut to
 *  the target: percent-decoded like decodeURI (a malformed escape drops a
 *  link and leaves an image's URL undecoded), no-break spaces replaced,
 *  trimmed, dropped when it holds a `:` unless the URL starts with `./` or
 *  `../`, and split at the first `#`. remark has already dropped escape
 *  backslashes and decoded character references. */
const normalizeRemarkUrl = (url: string, nodeType: "image" | "link"): string | null => {
  const decodedLink = safeDecodeUri(url) ?? (nodeType === "image" ? url : null)

  if (decodedLink === null) return null

  const storedLink = decodedLink.replaceAll("\u00a0", " ").trim()

  if (storedLink.includes(":") && !/^\.\.?\//.test(url)) return null

  const hashIndex = storedLink.indexOf("#")
  const target = (hashIndex === -1 ? storedLink : storedLink.slice(0, hashIndex)).trim()
  return target === "" ? null : target
}

/** The target Obsidian stores for a wikilink's text between its brackets, or
 *  null without one: the text before the first `#` or `|`, trimmed, without a
 *  table-pipe escape and the space before it. */
const readWikilinkTarget = (content: string): string | null => {
  const [rawTarget = ""] = content.split(/[#|]/)
  return rawTarget.trim().replace(/\\$/, "").trimEnd() || null
}

/** A link an oracle found: its stored target, and the span matchLinksInLine
 *  reports, from its `[` (an embed's `!`) to its end. */
type ReferenceLink = {
  kind: "markdown" | "wikilink"
  target: string
  start: number
  end: number
}

/** The link a remark node is, or null for any other node and for a link that
 *  names no note or file. */
const readReferenceLink = (node: ParsedNode): ReferenceLink | null => {
  if (!node.position) return null
  const span = { start: node.position.start.offset, end: node.position.end.offset }

  if (node.type === "link" || node.type === "image") {
    const target = typeof node.url === "string" ? normalizeRemarkUrl(node.url, node.type) : null
    return target === null ? null : { kind: "markdown", target, ...span }
  }
  if (node.type === "wikilink" || node.type === "embed") {
    const target = typeof node.value === "string" ? readWikilinkTarget(node.value) : null
    return target === null ? null : { kind: "wikilink", target, ...span }
  }
  return null
}

/** Collects a node's links in text order, a link's own text before the link. */
const collectReferenceLinks = (node: ParsedNode, found: ReferenceLink[]): void => {
  for (const child of node.children ?? []) collectReferenceLinks(child, found)
  const referenceLink = readReferenceLink(node)

  if (referenceLink) found.push(referenceLink)
}

/** The links the repository's Obsidian-tuned remark parser finds in a one-line
 *  document that name a note or file, after the masks extractFromBody
 *  applies. */
export const referenceLinks = (document: string): ReferenceLink[] => {
  const found: ReferenceLink[] = []
  collectReferenceLinks(parseObsidianMarkdown(maskLikeExtraction(document)), found)
  return found
}

export const referenceMarkdownLinks = (document: string): ReferenceLink[] => {
  return referenceLinks(document).filter(({ kind }) => kind === "markdown")
}

/** The wikilinks WIKILINK_AT_INDEX finds in a text without markdown links.
 *  Each opens where `maskedText`, the text with its skipped spans blanked,
 *  holds an unescaped `[[`, and its text is read from `text` as written. */
export const referenceWikilinks = (params: {
  text: string
  maskedText: string
}): ReferenceLink[] => {
  const { text, maskedText } = params
  const found: ReferenceLink[] = []
  // The walk threads the position after the last link or failed opener.
  let position = 0

  while (position < text.length) {
    const opensLink = /^!?\[\[/.test(maskedText.slice(position, position + 3))
    const isEscaped = ODD_BACKSLASH_RUN.test(maskedText.slice(0, position))
    WIKILINK_AT_INDEX.lastIndex = position
    const match = opensLink && !isEscaped ? WIKILINK_AT_INDEX.exec(text) : null

    if (!match) {
      position++
      continue
    }
    const end = position + match[0].length
    const target = readWikilinkTarget(match.groups?.content ?? "")

    if (target) found.push({ kind: "wikilink", target, start: position, end })
    position = end
  }
  return found
}

/** A character with a meaning in a regular expression. Global — use only with replace. */
const REGEX_METACHARACTER = /[.*+?^${}()|[\]\\]/g

/** A pair of `delimiter` with a markdown link opener between them. */
const surroundingLink = (delimiter: string): RegExp => {
  const escapedDelimiter = delimiter.replace(REGEX_METACHARACTER, "\\$&")
  return new RegExp(`${escapedDelimiter}.*\\]\\(.*${escapedDelimiter}`)
}

/** remark-parse 8 decodes a destination's references in one parse-entities
 *  call, which repeats the last reference for a later `&` that decodes to
 *  nothing (`&lt;&gt.md` gives `<<.md`). Obsidian 1.15.1 keeps that `&` as
 *  written, as decoding each `&` on its own does. */
const decodesUnlikeObsidian = (document: string): boolean => {
  const decodedPerAmpersand = document
    .split(/(?=&)/)
    .map((piece) => parseEntities(piece, { nonTerminated: false }))
    .join("")
  return parseEntities(document, { nonTerminated: false }) !== decodedPerAmpersand
}

/** A construct that puts a document outside the comparison, found by where
 *  it sits relative to a link. */
type ExcludedConstruct =
  { label: string; pattern: RegExp } | { label: string; matches: (document: string) => boolean }

/** The constructs the scanner does not model, which change grammar outside
 *  the destination or hide a link from Obsidian, then the two places where
 *  the remark oracle disagrees with Obsidian 1.15.1. */
const EXCLUDED_CONSTRUCTS: ReadonlyArray<ExcludedConstruct> = [
  { label: "a bracket inside the link text", pattern: /\[[^\]]*\[[^\]]*\]\(/ },
  { label: "a reference form before the `(`", pattern: /\]\[[^\]]*\]\(/ },
  { label: "an indented code line", pattern: /^(?:\t| {4})/ },
  { label: "an inline footnote opener before the `[`", pattern: /\^\[/ },
  ...["**", "*", "__", "~~", "==", "$"].map((delimiter) => ({
    label: `${delimiter} around a link`,
    pattern: surroundingLink(delimiter),
  })),
  { label: "an HTML comment around a link", pattern: /<!--.*\]\(.*-->/ },
  { label: "an HTML tag around a link", pattern: /<[A-Za-z][A-Za-z0-9-]*\s[^<>]*\]\([^<>]*>/ },
  {
    label: "an autolink around a link",
    pattern: /<[A-Za-z][A-Za-z0-9+.-]{1,31}:[^\s<>]*\]\([^\s<>]*>/,
  },
  { label: "a bare URL before a link", pattern: /(?:https?:\/\/|www\.)\S*\]\(/ },
  {
    label: "an Obsidian comment around a link, which remark hides and Obsidian keeps",
    pattern: surroundingLink("%%"),
  },
  { label: "a reference remark decodes unlike Obsidian", matches: decodesUnlikeObsidian },
]

const holdsConstruct = (document: string, construct: ExcludedConstruct): boolean => {
  return "pattern" in construct ? construct.pattern.test(document) : construct.matches(document)
}

/** The label of the first excluded construct a document holds, or null. */
export const findExcludedConstruct = (document: string): string | null => {
  const construct = EXCLUDED_CONSTRUCTS.find((candidate) => holdsConstruct(document, candidate))
  return construct?.label ?? null
}

/** A complete wikilink or embed whose text holds no other `[[`. Global — use
 *  only with replace. */
const COMPLETE_WIKILINK = /!?\[\[(?:(?!\[\[).)+?\]\]/g

/** A complete image from LINK_TEXT_TOKENS. Global — use only with replace. */
const COMPLETE_IMAGE = /!\[[^[\]]*\]\((?:<[^<>]*>|[^()\s]*)\)/g

const dropWikilinks = (document: string): string => document.replace(COMPLETE_WIKILINK, "w")

/** The bracket constructs the scanner reads unlike Obsidian, in a document of
 *  LINK_TEXT_TOKENS. */
const EXCLUDED_LINK_TEXT_CONSTRUCTS: ReadonlyArray<ExcludedConstruct> = [
  {
    label: "a bracket pair inside link text that is neither an image nor a wikilink",
    matches: (document) => {
      return /\[[^\]]*\[[^\]]*\]/.test(dropWikilinks(document).replace(COMPLETE_IMAGE, "i"))
    },
  },
  { label: "a third `[` before a wikilink", pattern: /\[\[\[/ },
  {
    label: "a bracket inside an image's alt text",
    matches: (document) => {
      return /!\[[^\]]*\[/.test(dropWikilinks(document)) || /!\[[^[\]]+\[/.test(document)
    },
  },
  { label: "a reference form", pattern: /\]\[/ },
  { label: "an empty destination, which names no note", pattern: /\]\(\s*\)/ },
]

/** The label of the first construct that puts a document of LINK_TEXT_TOKENS
 *  outside the comparison, or null. */
export const findExcludedLinkTextConstruct = (document: string): string | null => {
  const construct = EXCLUDED_LINK_TEXT_CONSTRUCTS.find((candidate) => {
    return holdsConstruct(document, candidate)
  })
  return construct?.label ?? null
}

/** Whether the remark oracle reads an image or a wikilink inside the text of
 *  another link in a document, as in a badge. */
export const holdsNestedLink = (document: string): boolean => {
  const found = referenceLinks(document)
  return found.some((outer) => {
    return found.some((inner) => inner.start > outer.start && inner.end < outer.end)
  })
}

/** Whole images and wikilinks with the pieces of a link around them. */
const LINK_TEXT_TOKENS = [
  "![i](p.png)",
  "![i](p.png)",
  "![j](<q r.png>)",
  "[",
  "[",
  "[t ",
  "](x.md)",
  "](x.md)",
  '](y.md "t")',
  "](",
  ")",
  "[[w]]",
  "![[e.png]]",
  "]",
  " ",
  "a",
  "(b)",
  "!",
]

/** Tokens dense in markdown link syntax, with `[x](` and `)` weighted up so
 *  that many documents hold a link. */
const LINK_TOKENS = [
  "[x](",
  "[x](",
  "[x](",
  "[x](",
  "[x](",
  "](",
  "<",
  ">",
  "(",
  ")",
  ")",
  ")",
  ")",
  "\\",
  '"',
  "'",
  " ",
  " ",
  "\t",
  "\u00a0",
  "%20",
  "%",
  "&amp;",
  "&",
  ";",
  ":",
  "h:",
  "#",
  "a",
  "a.md",
  "Note",
  "b c",
]

/** A linear congruential generator drawing integers below `limit`. A fixed
 *  seed makes every failing document reproducible across runtimes. */
const createDraw = (seed: number): ((limit: number) => number) => {
  // The generator's state advances on every draw.
  let state = seed

  return (limit) => {
    state = (Math.imul(state, 1664525) + 1013904223) >>> 0
    return Math.floor((state / 0x1_0000_0000) * limit)
  }
}

/** Seeded one-line documents of 2 to `maxTokens` tokens. Each starts with "x "
 *  so no document opens a block construct. */
const createTokenDocuments = (params: {
  tokens: readonly string[]
  maxTokens: number
  count: number
}): string[] => {
  const { tokens, maxTokens, count } = params
  const draw = createDraw(0x5eed_0004)

  return Array.from({ length: count }, () => {
    const length = 2 + draw(maxTokens - 1)
    const drawnTokens = Array.from({ length }, () => tokens[draw(tokens.length)])
    return `x ${drawnTokens.join("")}`
  })
}

export const createLinkTokenDocuments = (count: number): string[] => {
  return createTokenDocuments({ tokens: LINK_TOKENS, maxTokens: 19, count })
}

export const createLinkTextDocuments = (count: number): string[] => {
  return createTokenDocuments({ tokens: LINK_TEXT_TOKENS, maxTokens: 10, count })
}

export const legacyPlaintext = (text: string): string => {
  return text
    .replace(/\[\[([^|\]]+)\|([^\]]+)\]\]/g, "$2")
    .replace(/\[\[([^\]]+)\]\]/g, "$1")
    .replace(/\[([^\]]+)\]\([^)]+\)/g, "$1")
    .replace(/%%[^]*?%%/g, "")
    .replace(/^ {0,3}#{1,6}(?:[ \t]+|$)/gm, "")
    .replace(/^ {0,3}(?:=+|-+)[ \t]*$/gm, "")
    .replace(/\*{1,3}([^*]+)\*{1,3}/g, "$1")
    .replace(/_{1,3}([^_]+)_{1,3}/g, "$1")
    .replace(/^>\s*\[![^\]]*\]\s*/gm, "")
    .replace(/^>\s?/gm, "")
}

export const scannerCorpora = [
  { label: "wikilinks", alphabet: ["[", "[", "]", "#", "|", "!", "a", " ", "\\", "😀", "\n"] },
  {
    label: "Templater",
    alphabet: [
      "<",
      "%",
      "%",
      ">",
      "-",
      "+",
      "*",
      "_",
      "~",
      "[",
      "]",
      "a",
      "\r",
      "\u2028",
      "\u2029",
      "\n",
    ],
  },
  { label: "plaintext aliases", alphabet: ["[", "[", "]", "|", "|", "a", "#", " ", "😀", "\n"] },
  { label: "plaintext wikilinks", alphabet: ["[", "[", "]", "a", "#", " ", "😀", "\n"] },
  { label: "plaintext Markdown", alphabet: ["[", "[", "]", "(", ")", "a", " ", "\n"] },
  {
    label: "plaintext callouts",
    alphabet: [">", ">", "[", "!", "]", " ", "\t", "\n", "\r", "\u2028", "\u2029", "a"],
  },
]

export const createScannerDocuments = (
  alphabet: ReadonlyArray<string>,
  count: number,
): string[] => {
  const draw = createDraw(0x51ca77e2)
  const documents: string[] = []

  for (let index = 0; index < count; index++) {
    const length = draw(160)
    const characters = Array.from({ length }, () => {
      const character = alphabet[draw(alphabet.length)]

      if (character === undefined) throw new Error("random character is out of bounds")
      return character
    })
    documents.push(characters.join(""))
  }
  return documents
}
