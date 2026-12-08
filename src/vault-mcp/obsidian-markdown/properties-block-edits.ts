/** Edits to a properties block made in its own text. Only the properties an edit
 *  names change; every other line keeps its comments, number forms (`007`, `1.0`,
 *  a 20-digit ID) and formatting, which a block dumped from parsed values loses. */

import { isDeepStrictEqual } from "node:util"
import { CST, isAlias, isMap, isNode, isScalar, stringify as stringifyYaml, visit } from "yaml"
import type { Document, Node, Pair, YAMLMap } from "yaml"
import { applyTextEdits, type TextEdit } from "../../utils/apply-text-edits.js"
import {
  mergeFrontmatter,
  readPropertiesBlock,
  serializePropertiesBlock,
  UnsupportedPropertiesBlockError,
  YAML_DUMP_OPTIONS,
} from "./frontmatter.js"

const FENCE = "---"

/**
 * Splits the text `splitNoteKeepingBlock` returns before a body:
 * - `blockLines`: the line break that ends the opener, then the block's lines,
 *   each with its own line break, so line N of it is line N of the note;
 * - `closer`: the rest, from the closer's `---`.
 */
const splitTextBeforeBody = (textBeforeBody: string): { blockLines: string; closer: string } => {
  const closerStart = textBeforeBody.indexOf(`\n${FENCE}`, FENCE.length) + 1
  return {
    blockLines: textBeforeBody.slice(FENCE.length, closerStart),
    closer: textBeforeBody.slice(closerStart),
  }
}

// ── Explicit tags ───────────────────────────────────────────────

const YAML_CORE_TAG_PREFIX = "tag:yaml.org,2002:"

/** Shows a resolved tag as YAML spells it, writing the core prefix as `!!` (`!!str`). */
const formatTagAsWritten = (tag: string): string => {
  if (tag.startsWith(YAML_CORE_TAG_PREFIX)) return `!!${tag.slice(YAML_CORE_TAG_PREFIX.length)}`
  return tag
}

/**
 * Refuses to write a value again when its source spells out a tag, anywhere in
 * it. The written value would come back changed or empty (`!done` loses its
 * value, `!!timestamp` becomes an ISO string). Implicit values carry no tag.
 */
const assertNoExplicitTag = (nodeOrDocument: Node | Document): void => {
  visit(nodeOrDocument, {
    Node: (_key, node) => {
      if (!node.tag) return

      throw new UnsupportedPropertiesBlockError({
        kind: "explicit-tag",
        message: `properties block uses the YAML tag ${formatTagAsWritten(node.tag)}, which rewriting the note would drop`,
      })
    },
  })
}

// ── A property's own lines ──────────────────────────────────────

/** The tokens that hold no part of a key or a value. */
const NON_CONTENT_TOKENS: ReadonlySet<CST.Token["type"]> = new Set(["space", "newline", "comment"])

/** The offset just past the last content in `tokens`, or 0 when they hold none. */
const findContentEnd = (tokens: ReadonlyArray<CST.Token | null | undefined>): number => {
  // Tokens are in source order, so the last one with content ends last
  for (const token of tokens.toReversed()) {
    const contentEnd = token ? findTokenContentEnd(token) : 0

    if (contentEnd > 0) return contentEnd
  }
  return 0
}

const findTokenContentEnd = (token: CST.Token): number => {
  switch (token.type) {
    case "block-map":
    case "block-seq":
      return findContentEnd(token.items.flatMap(listItemTokens))
    case "flow-collection":
      return findContentEnd(token.end)
    case "block-scalar":
      return token.offset + CST.stringify(token).length
    default:
      if (NON_CONTENT_TOKENS.has(token.type) || !("source" in token)) return 0
      return token.offset + token.source.length
  }
}

/** A mapping or list item's tokens in source order. */
const listItemTokens = (item: CST.CollectionItem): Array<CST.Token | null | undefined> => {
  return [...item.start, item.key, ...(item.sep ?? []), item.value]
}

/** A property's lines in the block, and where its colon is. */
type OwnLines = { start: number; end: number; colonOffset: number }

/**
 * Finds the lines a property owns: from the line its key is on to the line its
 * last content is on. Comment and blank lines before and after those belong to
 * the block, and an edit leaves them. The library's own grouping is no guide,
 * because it files the comment below an empty property (`due:`) under it.
 * Undefined for a key with no colon (`? key`).
 */
const findOwnLines = (pair: Pair, blockLines: string): OwnLines | undefined => {
  const item = pair.srcToken
  const colon = item?.sep?.find((token) => token.type === "map-value-ind")

  if (!item || !colon || !isNode(pair.key) || !pair.key.range) return undefined

  const keyOffset = pair.key.range[0]
  const lastContentOffset = findContentEnd(listItemTokens(item)) - 1
  return {
    start: blockLines.lastIndexOf("\n", keyOffset - 1) + 1,
    // Every line ends in a line break. A block text's last content is its own.
    end: blockLines.indexOf("\n", lastContentOffset) + 1,
    colonOffset: colon.offset,
  }
}

/** The first comment after a property's colon on its own lines, or `""`. It can
 *  follow a one-line value (`status: draft  # or done`), the colon of a list or
 *  mapping, or a block text's `|` or `>`. The text starts with what separates
 *  the comment from them: a space, or a line break at the block's first column. */
const findOwnComment = (pair: Pair, ownLines: OwnLines): string => {
  const { sep = [], value } = pair.srcToken ?? {}
  const headerTokens = value?.type === "block-scalar" ? value.props : []
  const trailingTokens = value && "end" in value ? (value.end ?? []) : []
  const tokens = [...sep, ...headerTokens, ...trailingTokens]
  const commentIndex = tokens.findIndex(({ type, offset }) => {
    return type === "comment" && offset > ownLines.colonOffset && offset < ownLines.end
  })

  if (commentIndex === -1) return ""

  // The colon's own token comes first, so the comment has one before it
  return tokens
    .slice(commentIndex - 1, commentIndex + 1)
    .map((token) => CST.stringify(token))
    .join("")
}

// ── Merging properties ──────────────────────────────────────────

/** The properties a merge changes, by name: a new value, or null to remove it. */
type PropertyChanges = ReadonlyMap<string, unknown>

/**
 * Keeps the updates that change something. A null removes a property that
 * exists, whatever its value. Any other update is dropped when it equals the
 * value the block reads as, so a number sent back as it was read (a 20-digit ID
 * comes back rounded) leaves its text alone.
 */
const findPropertyChanges = (params: {
  currentData: Readonly<Record<string, unknown>>
  updates: Readonly<Record<string, unknown>>
}): PropertyChanges => {
  const { currentData, updates } = params
  const changedEntries = Object.entries(updates).filter(([name, value]) => {
    const exists = Object.hasOwn(currentData, name)

    if (value === null) return exists
    return !exists || !isDeepStrictEqual(value, currentData[name])
  })
  return new Map(changedEntries)
}

/** The name a pair's key has in the parsed properties, or undefined for a key
 *  that is itself a list or a mapping, or an alias (`*a : 1`). */
const findPropertyName = (pair: Pair): string | undefined => {
  const key: unknown = isScalar(pair.key) ? pair.key.value : pair.key

  if (typeof key === "object" && key !== null) return undefined
  return String(key ?? "")
}

/** How a new value is dumped, tried in order. A text of several lines goes in
 *  block style, where a comment or a blank line below can become part of it;
 *  the second style writes it in double quotes on one line, where none can. */
const VALUE_STYLES = [
  YAML_DUMP_OPTIONS,
  {
    ...YAML_DUMP_OPTIONS,
    blockQuote: false,
    singleQuote: false,
    doubleQuotedMinMultiLineLength: Infinity,
  },
] as const

type ValueStyle = (typeof VALUE_STYLES)[number]

/** Matches the blank and comment lines a text starts with. */
const LEADING_COMMENT_LINES = /^(?:[ \t]*(?:#.*)?\n)+/

/** Matches the spaces before a comment that has a line of its own. */
const COMMENT_INDENT = /^[ \t]+(?=#)/gm

/** Writes `changes` into the block's lines: a changed property in its place, a
 *  new one at the end. */
const editPropertyLines = (params: {
  blockLines: string
  document: Document
  changes: PropertyChanges
  valueStyle: ValueStyle
}): string => {
  const { blockLines, document, changes, valueStyle } = params
  const map = isMap(document.contents) ? document.contents : undefined
  const namedPairs = (map?.items ?? []).map((pair) => {
    return { pair, name: findPropertyName(pair) }
  })

  // A block can be indented as a whole, and every line of a value has to be too
  const mapToken = map?.srcToken
  const blockIndent = " ".repeat(mapToken && "indent" in mapToken ? mapToken.indent : 0)
  const indentLaterLines = (text: string): string => {
    return text.replaceAll(/\n(?=.)/g, `\n${blockIndent}`)
  }

  const edits = namedPairs.flatMap(({ pair, name }): TextEdit[] => {
    if (name === undefined || !changes.has(name)) return []
    const ownLines = findOwnLines(pair, blockLines)

    if (!ownLines) return []
    const { start, end, colonOffset } = ownLines
    const newValue = changes.get(name)

    if (newValue === null) {
      // An indented comment below the removed lines would become part of a block
      // text above them, so it moves to the block's own indentation
      const commentLines = LEADING_COMMENT_LINES.exec(blockLines.slice(end))?.[0] ?? ""
      const replacement = commentLines.replaceAll(COMMENT_INDENT, blockIndent)
      return [{ start, end: end + commentLines.length, replacement }]
    }

    // Dumped under a one-letter key, so the text after it starts at the colon
    const colonAndValue = stringifyYaml({ k: newValue }, valueStyle).slice(1)
    const firstLineEnd = colonAndValue.indexOf("\n")
    const firstLine = colonAndValue.slice(0, firstLineEnd)
    const laterLines = indentLaterLines(colonAndValue.slice(firstLineEnd))
    const keyText = blockLines.slice(start, colonOffset)
    const comment = findOwnComment(pair, ownLines)
    return [{ start, end, replacement: `${keyText}${firstLine}${comment}${laterLines}` }]
  })

  const existingNames = new Set(namedPairs.map(({ name }) => name))
  const newPropertyLines = [...changes]
    .filter(([name, value]) => value !== null && !existingNames.has(name))
    .map(([name, value]) => stringifyYaml({ [name]: value }, valueStyle))
    .map((propertyText) => `${blockIndent}${indentLaterLines(propertyText)}`)

  return `${applyTextEdits(blockLines, edits)}${newPropertyLines.join("")}`
}

/** Rewrites a block written as one `{…}` mapping, such as JSON properties, with
 *  each property on its own line. Keys, values and the lines around the mapping
 *  keep their source text. A comment inside the braces, which JSON has none of,
 *  is dropped. */
const splitFlowMapIntoLines = (map: YAMLMap, blockLines: string): string => {
  if (!map.range) return blockLines
  const [mapStart, mapEnd] = map.range
  const propertyLines = map.items.map((pair) => {
    const keyRange = isNode(pair.key) ? pair.key.range : undefined
    const valueRange = isNode(pair.value) ? pair.value.range : undefined
    const colon = pair.srcToken?.sep?.find((token) => token.type === "map-value-ind")
    const keyText = keyRange ? blockLines.slice(keyRange[0], keyRange[1]) : ""

    // From the colon, so an anchor or a tag before the value comes along
    const valueText =
      colon && valueRange ? blockLines.slice(colon.offset + 1, valueRange[1]).trim() : ""

    // A value's later lines have to be indented deeper than its key
    return `${keyText}: ${valueText.replaceAll("\n", "\n  ")}`
  })
  return `${blockLines.slice(0, mapStart)}${propertyLines.join("\n")}${blockLines.slice(mapEnd)}`
}

/** The block's lines with `changes` written into them, or undefined when no
 *  style reads back as `mergedData`. */
const findEditThatReadsBack = (params: {
  blockLines: string
  changes: PropertyChanges
  mergedData: Readonly<Record<string, unknown>>
}): string | undefined => {
  const { blockLines, changes, mergedData } = params
  const reading = readPropertiesBlock(blockLines)

  if (reading.status !== "properties") return undefined
  const { document } = reading

  // findPropertyName gives an alias key no name, so a change to its property
  // would be added as a second property with that name
  if (isMap(document.contents) && document.contents.items.some(({ key }) => isAlias(key))) {
    return undefined
  }

  for (const valueStyle of VALUE_STYLES) {
    const editedLines = editPropertyLines({
      blockLines,
      document,
      changes,
      valueStyle,
    })
    const editedReading = readPropertiesBlock(editedLines)
    const readsBack =
      editedReading.status === "properties" && isDeepStrictEqual(editedReading.data, mergedData)

    if (readsBack) return editedLines
  }
  return undefined
}

/**
 * Merges `updates` into the block in the text before a note's body, as
 * `splitNoteKeepingBlock` returns it, and returns that text for
 * `joinNoteKeepingBlock`. A null removes the property. The lines of every
 * property the merge does not change stay as written.
 *
 * Throws `UnsupportedPropertiesBlockError` for a block that is not valid YAML
 * or not key-value properties, and when the merge would replace a value that
 * has an explicit YAML tag.
 *
 * A few blocks cannot be edited in their text, such as one where another
 * property refers to the anchor of a removed one. Those are written again from
 * their merged values, and a tag anywhere in them is refused.
 */
export const mergePropertiesIntoBlock = (params: {
  textBeforeBody: string
  updates: Readonly<Record<string, unknown>>
}): string => {
  const { textBeforeBody, updates } = params

  if (!textBeforeBody) return serializePropertiesBlock(mergeFrontmatter({}, updates))

  const { blockLines, closer } = splitTextBeforeBody(textBeforeBody)

  // Read without the line break before the closer, as every read splits it, so
  // a refusal gives the same line and column as a read of the note
  const reading = readPropertiesBlock(blockLines.slice(0, -1))

  if (reading.status !== "properties") throw reading.error
  const changes = findPropertyChanges({ currentData: reading.data, updates })

  if (changes.size === 0) return textBeforeBody

  // With that line break, a text that keeps its trailing blank lines (`|+`)
  // reads the same whether or not another property follows it, so the edited
  // block can be compared with this reading
  const fullReading = readPropertiesBlock(blockLines)

  if (fullReading.status !== "properties") throw fullReading.error
  const { document } = fullReading
  const map = isMap(document.contents) ? document.contents : undefined

  for (const pair of map?.items ?? []) {
    const name = findPropertyName(pair)
    const isReplaced = name !== undefined && changes.has(name) && changes.get(name) !== null

    if (isReplaced && isNode(pair.value)) assertNoExplicitTag(pair.value)
  }

  const mergedData = mergeFrontmatter(fullReading.data, Object.fromEntries(changes))
  const editedLines = findEditThatReadsBack({
    blockLines: map?.flow ? splitFlowMapIntoLines(map, blockLines) : blockLines,
    changes,
    mergedData,
  })

  if (editedLines === undefined) {
    assertNoExplicitTag(document)
    return serializePropertiesBlock(mergedData)
  }

  // Removing the last property leaves no block, unless a comment is left in it
  if (!editedLines.trim()) return ""
  return `${FENCE}${editedLines}${closer}`
}

// ── Rewriting text values ───────────────────────────────────────

/** Matches up to a comment that only blank lines come before, capturing its indentation. */
const NEXT_COMMENT_INDENT = /^(?:[ \t]*\n)*( *)#/

/**
 * Replaces text values in the block in the text before a note's body, as
 * `splitNoteKeepingBlock` returns it. `rewriteText` gets every text value, also
 * inside lists and mappings, and returns it changed or as it was; property names
 * are not passed to it. A changed value keeps its place and its quoting style,
 * and every other character of the block stays. A value that other properties
 * refer to through an alias is passed once. A block with no readable properties
 * is returned as it is.
 */
export const rewritePropertyTexts = (
  textBeforeBody: string,
  rewriteText: (text: string) => string,
): string => {
  if (!textBeforeBody) return textBeforeBody
  const { blockLines, closer } = splitTextBeforeBody(textBeforeBody)
  const reading = readPropertiesBlock(blockLines)

  if (reading.status !== "properties") return textBeforeBody

  // visit() reports nodes through a callback, so the edits are collected here
  const edits: TextEdit[] = []
  visit(reading.document, {
    Node: (position, node) => {
      if (position === "key") return visit.SKIP
      if (!isScalar(node) || typeof node.value !== "string" || !node.srcToken) return undefined
      const rewrittenText = rewriteText(node.value)

      if (rewrittenText === node.value) return undefined

      const { srcToken } = node
      const start = srcToken.offset
      const end = start + CST.stringify(srcToken).length

      // Changes the token in place. afterKey indents a block text one level
      // below its parent, which a list item needs as much as a property.
      CST.setScalarValue(srcToken, rewrittenText, { afterKey: true })
      const commentIndent = NEXT_COMMENT_INDENT.exec(blockLines.slice(end))?.[1]?.length ?? 0

      // The text can have been indented deeper before. A comment below it that is
      // indented at least as far as the new text would become part of it, so the
      // text goes in double quotes.
      if (srcToken.type === "block-scalar" && commentIndent >= srcToken.indent + 2) {
        CST.setScalarValue(srcToken, rewrittenText, { afterKey: true, type: "QUOTE_DOUBLE" })
      }
      edits.push({ start, end, replacement: CST.stringify(srcToken) })
      return undefined
    },
  })
  return `${FENCE}${applyTextEdits(blockLines, edits)}${closer}`
}
