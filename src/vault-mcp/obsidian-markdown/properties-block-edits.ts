/** Edits to a properties block made in its own text. Only the properties an edit
 *  names change; every other line keeps its comments, number forms (`007`, `1.0`,
 *  a 20-digit ID) and formatting, which a block dumped from parsed values loses.
 *
 *  - A block text is a text value written with `|` or `>`. "The block" alone is
 *    the properties block.
 *  - An anchor (`&b`) names a value, and an alias (`*b`) uses that value again. */

import { isDeepStrictEqual } from "node:util"
import { CST, isMap, isNode, isScalar, stringify as stringifyYaml, visit } from "yaml"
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
 * Splits the text `splitNoteKeepingBlock` returns before a body, which always
 * holds a closer unless it is empty:
 * - `blockLines`: the line break that ends the opener, then the block's lines,
 *   each with its own line break, so line N of it is line N of the note. A read
 *   of the note leaves out the last of those line breaks;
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

/** The offset just past the last content in `tokens`, or undefined when they hold none. */
const findContentEnd = (
  tokens: ReadonlyArray<CST.Token | null | undefined>,
): number | undefined => {
  // Tokens are in source order, so the last one with content ends last
  for (const token of tokens.toReversed()) {
    const contentEnd = token ? findTokenContentEnd(token) : undefined

    if (contentEnd !== undefined) return contentEnd
  }
  return undefined
}

const findTokenContentEnd = (token: CST.Token): number | undefined => {
  switch (token.type) {
    case "block-map":
    case "block-seq":
      return findContentEnd(token.items.flatMap(getItemTokens))
    case "flow-collection":
      // The closing bracket is in `end`, after every item
      return findContentEnd(token.end)
    case "block-scalar":
      return token.offset + CST.stringify(token).length
    // These hold no part of a key or a value. A document is never inside one.
    case "space":
    case "newline":
    case "comment":
    case "document":
      return undefined
    default:
      return token.offset + token.source.length
  }
}

/** A mapping or list item's tokens in source order. */
const getItemTokens = (item: CST.CollectionItem): Array<CST.Token | null | undefined> => {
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
  const contentEnd = item ? findContentEnd(getItemTokens(item)) : undefined

  if (!colon || contentEnd === undefined || !isNode(pair.key) || !pair.key.range) return undefined

  const keyOffset = pair.key.range[0]
  return {
    start: blockLines.lastIndexOf("\n", keyOffset - 1) + 1,
    // Every line ends in a line break. A block text's last content is its own
    // line break, so the search starts on it.
    end: blockLines.indexOf("\n", contentEnd - 1) + 1,
    colonOffset: colon.offset,
  }
}

/**
 * The first comment after a property's colon on its own lines, or `""`. Later
 * comments inside a replaced value go with that value. The comment can follow:
 * - a one-line value (`status: draft  # or done`);
 * - the colon of a list or mapping, on the same line or the next;
 * - a block text's `|` or `>`.
 *
 * The returned text starts with the spaces before the comment, or with a line
 * break when the comment starts its line.
 */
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

/** The name a pair's key has in the parsed properties, or undefined when the key
 *  is not a single value: a list, a mapping or an alias (`*a : 1`). */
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
    // No `|` or `>`
    blockQuote: false,
    singleQuote: false,
    // No line break inside the quotes, however long the text is
    doubleQuotedMinMultiLineLength: Infinity,
  },
] as const

type ValueStyle = (typeof VALUE_STYLES)[number]

/** Matches the blank and comment lines a text starts with. */
const LEADING_COMMENT_LINES = /^(?:[ \t]*(?:#.*)?\n)+/

/** Matches the spaces of a blank line, and those before a comment that has a line
 *  of its own. */
const BLANK_OR_COMMENT_INDENT = /^[ \t]+(?=#|$)/gm

/** Dumps one property, with every line after its first indented by `blockIndent`. */
const dumpProperty = (params: {
  name: string
  value: unknown
  valueStyle: ValueStyle
  blockIndent: string
}): string => {
  const { name, value, valueStyle, blockIndent } = params
  return stringifyYaml({ [name]: value }, valueStyle).replaceAll(/\n(?=.)/g, `\n${blockIndent}`)
}

const buildRemovalEdit = (params: {
  blockLines: string
  ownLines: OwnLines
  blockIndent: string
}): TextEdit => {
  const { blockLines, ownLines, blockIndent } = params
  const { start, end } = ownLines

  // An indented comment or blank line below the removed lines moves to the
  // block's own indentation. Left indented, it would become the next line of a
  // block text above them.
  const commentLines = LEADING_COMMENT_LINES.exec(blockLines.slice(end))?.[0] ?? ""
  const replacement = commentLines.replaceAll(BLANK_OR_COMMENT_INDENT, blockIndent)
  return { start, end: end + commentLines.length, replacement }
}

const buildReplacementEdit = (params: {
  blockLines: string
  pair: Pair
  ownLines: OwnLines
  newColonAndValue: string
}): TextEdit => {
  const { blockLines, pair, ownLines, newColonAndValue } = params
  const { start, end, colonOffset } = ownLines
  const keyText = blockLines.slice(start, colonOffset)
  const comment = findOwnComment(pair, ownLines)
  const firstLineEnd = newColonAndValue.indexOf("\n")
  const firstLine = newColonAndValue.slice(0, firstLineEnd)
  const laterLines = newColonAndValue.slice(firstLineEnd)
  return { start, end, replacement: `${keyText}${firstLine}${comment}${laterLines}` }
}

/** Writes `changes` into the block's lines: a changed property in its place, a
 *  new one at the end. Undefined when a changed property cannot be found by its
 *  name (see findPropertyName) or has no lines (see findOwnLines). */
const editPropertyLines = (params: {
  blockLines: string
  document: Document
  currentData: Readonly<Record<string, unknown>>
  changes: PropertyChanges
  valueStyle: ValueStyle
}): string | undefined => {
  const { blockLines, document, currentData, changes, valueStyle } = params
  const map = isMap(document.contents) ? document.contents : undefined
  const namedPairs = (map?.items ?? []).map((pair) => {
    return { pair, name: findPropertyName(pair) }
  })
  const foundNames = new Set(namedPairs.map(({ name }) => name))
  const addedNames = [...changes.keys()].filter((name) => !foundNames.has(name))

  // The block has this property under a key with no name of its own, so adding
  // it would leave the old one in the block too
  if (addedNames.some((name) => Object.hasOwn(currentData, name))) return undefined

  // A block can be indented as a whole, and every line of a value has to be too
  const mapToken = map?.srcToken
  const blockIndent = " ".repeat(mapToken && "indent" in mapToken ? mapToken.indent : 0)

  const edits: TextEdit[] = []
  for (const { pair, name } of namedPairs) {
    if (name === undefined || !changes.has(name)) continue
    const ownLines = findOwnLines(pair, blockLines)

    if (!ownLines) return undefined
    const value = changes.get(name)

    if (value === null) {
      edits.push(buildRemovalEdit({ blockLines, ownLines, blockIndent }))
      continue
    }

    // Dumped under a one-letter key, so the text after it starts at the colon
    const dumpedProperty = dumpProperty({ name: "k", value, valueStyle, blockIndent })
    const newColonAndValue = dumpedProperty.slice(1)
    edits.push(buildReplacementEdit({ blockLines, pair, ownLines, newColonAndValue }))
  }

  const addedLines = addedNames.map((name) => {
    return `${blockIndent}${dumpProperty({ name, value: changes.get(name), valueStyle, blockIndent })}`
  })

  return `${applyTextEdits(blockLines, edits)}${addedLines.join("")}`
}

/** Matches the line break and the spaces of a last line that holds only spaces. */
const LAST_LINE_SPACES = /\n[ \t]+$/

/** Rewrites a block written as one `{…}` mapping, such as JSON properties, with
 *  each property on its own line, because editPropertyLines edits whole lines.
 *  Keys, values and the lines around the mapping keep their source text. A
 *  comment inside the braces, which JSON has none of, is dropped. */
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

  // The spaces before an indented `{` go, or only the first property would have them
  const textBeforeMap = blockLines.slice(0, mapStart).replace(LAST_LINE_SPACES, "\n")
  return `${textBeforeMap}${propertyLines.join("\n")}${blockLines.slice(mapEnd)}`
}

/** The block's lines with `changes` written into them, or undefined when
 *  editPropertyLines cannot write them or no style reads back as `mergedData`. */
const findEditThatReadsBack = (params: {
  blockLines: string
  changes: PropertyChanges
  mergedData: Readonly<Record<string, unknown>>
}): string | undefined => {
  const { blockLines, changes, mergedData } = params

  // Read again, because splitFlowMapIntoLines can have moved every offset
  const reading = readPropertiesBlock(blockLines)

  if (reading.status !== "properties") return undefined
  const { document, data: currentData } = reading

  for (const valueStyle of VALUE_STYLES) {
    const editedLines = editPropertyLines({
      blockLines,
      document,
      currentData,
      changes,
      valueStyle,
    })

    if (editedLines === undefined) return undefined
    const editedReading = readPropertiesBlock(editedLines)
    const readsBack =
      editedReading.status === "properties" && isDeepStrictEqual(editedReading.data, mergedData)

    if (!readsBack) continue

    // A read of the note leaves out the line break before the closer, and a last
    // line that holds only tabs can make the block unreadable without it
    const noteReading = readPropertiesBlock(editedLines.slice(0, -1))

    if (noteReading.status === "properties") return editedLines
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
 * A few blocks cannot be edited in their text. Those are written again from
 * their merged values, which loses their comments and number forms, and a tag
 * on any property they keep is refused. Examples are a block where:
 * - another property uses the anchor of a removed one;
 * - a changed property's name is an alias, a list or a mapping (`*a : 1`);
 * - a changed property has no colon (`? key`).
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
  const noteReading = readPropertiesBlock(blockLines.slice(0, -1))

  if (noteReading.status !== "properties") throw noteReading.error
  const changes = findPropertyChanges({ currentData: noteReading.data, updates })

  if (changes.size === 0) return textBeforeBody

  // With that line break, a text that keeps its trailing blank lines (`|+`)
  // reads the same whether or not another property follows it, so the edited
  // block can be compared with this reading
  const baselineReading = readPropertiesBlock(blockLines)

  if (baselineReading.status !== "properties") throw baselineReading.error
  const { document } = baselineReading
  const map = isMap(document.contents) ? document.contents : undefined

  for (const pair of map?.items ?? []) {
    const name = findPropertyName(pair)
    const isReplaced = name !== undefined && changes.has(name) && changes.get(name) !== null

    if (isReplaced && isNode(pair.value)) assertNoExplicitTag(pair.value)
  }

  const isRemoved = (pair: Pair): boolean => {
    const name = findPropertyName(pair)
    return name !== undefined && changes.get(name) === null
  }
  const mergedData = mergeFrontmatter(baselineReading.data, Object.fromEntries(changes))
  const linesToEdit = map?.flow ? splitFlowMapIntoLines(map, blockLines) : blockLines
  const editedLines = findEditThatReadsBack({ blockLines: linesToEdit, changes, mergedData })

  if (editedLines === undefined) {
    // A removed property is not written again, so its own tag is no reason to
    // refuse. Removing it is also the repair that a refused tag asks for.
    if (map) map.items = map.items.filter((pair) => !isRemoved(pair))

    assertNoExplicitTag(document)
    return serializePropertiesBlock(mergedData)
  }

  // Removing the last property leaves no block, unless a comment is left in it
  if (!editedLines.trim()) return ""
  return `${FENCE}${editedLines}${closer}`
}

// ── Rewriting text values ───────────────────────────────────────

/**
 * Whether a block text the library wrote reads as `expectedText` above the
 * block's next lines. It reads as another text when:
 * - the note had indented the text deeper than the library does, and a blank or
 *   comment line below now reaches the text's indentation;
 * - the library wrote `|+`, which takes the blank lines below into the text;
 * - the library added a line break to a `>` text.
 */
const blockTextReadsAs = (params: {
  blockText: CST.BlockScalar
  textBelow: string
  expectedText: string
}): boolean => {
  const { blockText, textBelow, expectedText } = params
  const linesBelow = LEADING_COMMENT_LINES.exec(textBelow)?.[0] ?? ""
  const keyIndent = " ".repeat(blockText.indent)
  const reading = readPropertiesBlock(`${keyIndent}k: ${CST.stringify(blockText)}${linesBelow}`)
  return reading.status === "properties" && reading.data.k === expectedText
}

/**
 * Replaces text values in the block in the text before a note's body, as
 * `splitNoteKeepingBlock` returns it. `rewriteText` gets every text value, also
 * inside lists and mappings, and returns it changed or as it was; property names
 * are not passed to it. A changed value keeps its place, and its quoting style
 * when the new text can be written in it. Every other character of the block
 * stays. A value that other properties refer to through an alias is passed once.
 * A block with no readable properties is returned as it is.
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

      // Changes the token in place. The token's text runs on through the comment
      // and the line break after the value, so the edit keeps them. afterKey
      // indents a block text one level below its parent, which a list item needs
      // as much as a property.
      CST.setScalarValue(srcToken, rewrittenText, { afterKey: true })
      const needsQuotes =
        srcToken.type === "block-scalar" &&
        !blockTextReadsAs({
          blockText: srcToken,
          textBelow: blockLines.slice(end),
          expectedText: rewrittenText,
        })

      if (needsQuotes) {
        CST.setScalarValue(srcToken, rewrittenText, { afterKey: true, type: "QUOTE_DOUBLE" })
      }

      // The library splits a double-quoted text over several lines at its line
      // breaks, and adds a backslash to a line that holds one space. A JSON
      // string is valid YAML and stays on one line.
      if (srcToken.type === "double-quoted-scalar") srcToken.source = JSON.stringify(rewrittenText)
      edits.push({ start, end, replacement: CST.stringify(srcToken) })
      return undefined
    },
  })
  return `${FENCE}${applyTextEdits(blockLines, edits)}${closer}`
}
