/** Edits to a properties block made in its own text. Only the properties an edit
 *  names change; every other line keeps its comments, number forms (`007`, `1.0`)
 *  and formatting, which a block written again from its values loses.
 *
 *  - A block text is a text value written with `|` or `>`. "The block" alone is
 *    the properties block.
 *  - An anchor (`&b`) names a value, and an alias (`*b`) uses that value again. */

import { isDeepStrictEqual } from "node:util"
import {
  CST,
  isCollection,
  isMap,
  isNode,
  isPair,
  isScalar,
  stringify as stringifyYaml,
  visit,
} from "yaml"
import type { Document, Node, Pair, YAMLMap } from "yaml"
import { applyTextEdits, type TextEdit } from "../../utils/apply-text-edits.js"
import { findAliasesKey } from "./aliases.js"
import {
  mergeFrontmatter,
  readPropertiesBlock,
  serializePropertiesBlock,
  UnsupportedPropertiesBlockError,
  YAML_DUMP_OPTIONS,
} from "./frontmatter.js"
import { findTagsKey } from "./tags.js"

const FENCE = "---"

/**
 * Splits the text `splitNoteKeepingBlock` returns before a body, which always
 * holds a closer unless it is empty. `---\na: 1\n---\n` gives `\na: 1\n` and
 * `---\n`:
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

/**
 * The offset just past a value's last content. A list or a mapping of several
 * lines ends with its last item's value, because its own range runs on through
 * the comment and blank lines below it.
 */
const findContentEnd = (node: unknown): number | undefined => {
  if (isCollection(node) && !node.flow) {
    const lastItem: unknown = node.items.at(-1)
    return findContentEnd(isPair(lastItem) ? (lastItem.value ?? lastItem.key) : lastItem)
  }

  if (!isNode(node) || !node.range) return undefined
  const [, valueEnd] = node.range
  return valueEnd
}

/** A property's lines in the block, and where its colon is. */
type OwnLines = { start: number; end: number; colonOffset: number }

/**
 * Finds the lines a property owns: from the line its key is on to the line its
 * last content is on. Comment and blank lines before and after those belong to
 * the block, and an edit leaves them. Undefined for a key with no colon (`? key`).
 */
const findOwnLines = (pair: Pair, blockLines: string): OwnLines | undefined => {
  const colon = pair.srcToken?.sep?.find((token) => token.type === "map-value-ind")
  const contentEnd = findContentEnd(pair.value)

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

type Properties = Readonly<Record<string, unknown>>

/** One function for each property the server reads in any letter case. It returns
 *  the first key so spelled, the only one the server reads. */
const ANY_CASE_KEY_FINDERS = [findTagsKey, findAliasesKey]

type SpellingParams = {
  currentData: Properties
  updates: Properties
  findKey: (properties: Properties) => string | undefined
}

/**
 * Refuses an update of a property the note spells in two or more ways, unless it
 * does one of these:
 * - it sets a value for the first spelling, the one the server reads;
 * - it names every spelling the note has, so the caller knows of all of them.
 *
 * Without the refusal:
 * - an update that leaves out the first spelling would be given its name
 *   (renameUpdateToNoteKey), and so change a value the call does not name;
 * - a null for the first spelling alone would remove it, and the same call sent
 *   again would match the next spelling and remove that too.
 */
const assertSpellingIsClear = (params: SpellingParams): void => {
  const { currentData, updates, findKey } = params
  const isSpelling = (name: string): boolean => Boolean(findKey({ [name]: null }))
  const noteSpellings = Object.keys(currentData).filter(isSpelling)
  const [firstSpelling, ...otherSpellings] = noteSpellings
  const namesProperty = Object.keys(updates).some(isSpelling)

  if (!firstSpelling || otherSpellings.length === 0 || !namesProperty) return

  const setsFirstSpelling = Object.hasOwn(updates, firstSpelling) && updates[firstSpelling] !== null
  const namesEverySpelling = noteSpellings.every((name) => Object.hasOwn(updates, name))

  if (setsFirstSpelling || namesEverySpelling) return

  const quotedSpellings = noteSpellings.map((name) => `"${name}"`).join(", ")
  throw new UnsupportedPropertiesBlockError({
    kind: "two-spellings",
    message: `note spells one property in more than one way (${quotedSpellings}), and only "${firstSpelling}" is read`,
  })
}

/**
 * Gives an update the name the note has for that property (`tags` becomes
 * `Tags`). Under its own name, a new value would go to a second key that the
 * server does not read, and a null would remove nothing. The updates stay as
 * given when they name the note's own key too, as `{ Tags: null, tags: ["a"] }`
 * does to rename `Tags`.
 */
const renameUpdateToNoteKey = (params: SpellingParams): Properties => {
  const { currentData, updates, findKey } = params
  const noteKey = findKey(currentData)
  const updateKey = findKey(updates)

  if (!noteKey || !updateKey || Object.hasOwn(updates, noteKey)) return updates

  const { [updateKey]: newValue, ...otherUpdates } = updates
  return { ...otherUpdates, [noteKey]: newValue }
}

/** The properties a merge changes, by name: a new value, or null to remove it. */
type PropertyChanges = ReadonlyMap<string, unknown>

/** All the updates, with those of `tags` and `aliases` under the names the note
 *  has for them. Throws for an unclear update (assertSpellingIsClear). */
const renameUpdatesToNoteKeys = (params: {
  currentData: Properties
  updates: Properties
}): Properties => {
  const { currentData, updates } = params

  for (const findKey of ANY_CASE_KEY_FINDERS) {
    assertSpellingIsClear({ currentData, updates, findKey })
  }

  return ANY_CASE_KEY_FINDERS.reduce((updatesSoFar, findKey) => {
    return renameUpdateToNoteKey({ currentData, updates: updatesSoFar, findKey })
  }, updates)
}

/**
 * Finds the updates that change something in the block. A null removes a
 * property that exists, whatever its value. Any other update is dropped when it
 * equals the value the block reads as, so a number sent back as it was read (a
 * 20-digit ID comes back rounded) leaves its text alone.
 */
const findPropertyChanges = (params: {
  blockLines: string
  updates: Properties
}): PropertyChanges => {
  const { blockLines, updates } = params

  // Read without the line break before the closer, as every read splits it, so
  // a refusal gives the same line and column as a read of the note
  const noteReading = readPropertiesBlock(blockLines.slice(0, -1))

  if (noteReading.status !== "properties") throw noteReading.error
  const { data: currentData } = noteReading

  const updatesUnderNoteKeys = renameUpdatesToNoteKeys({ currentData, updates })
  const changedEntries = Object.entries(updatesUnderNoteKeys).filter(([name, value]) => {
    const exists = Object.hasOwn(currentData, name)

    if (value === null) return exists
    return !exists || !isDeepStrictEqual(value, currentData[name])
  })
  return new Map(changedEntries)
}

// ── Editing the changed properties' lines ───────────────────────

/** The name a pair's key has in the parsed properties, or undefined when the key
 *  is not a single value: a list, a mapping or an alias (`*a : 1`). */
const findPropertyName = (pair: Pair): string | undefined => {
  const key: unknown = isScalar(pair.key) ? pair.key.value : pair.key

  if (typeof key === "object" && key !== null) return undefined

  // An empty key (`: 1`) reads as a property named `""`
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

/** Matches a line break with text on the line after it, so an empty line and the
 *  end of a text are left without an indent. */
const LINE_BREAK_BEFORE_TEXT = /\n(?=.)/g

/** Dumps one property, with every line after its first indented by `blockIndent`. */
const dumpProperty = (params: {
  name: string
  value: unknown
  valueStyle: ValueStyle
  blockIndent: string
}): string => {
  const { name, value, valueStyle, blockIndent } = params
  const dumpedProperty = stringifyYaml({ [name]: value }, valueStyle)
  return dumpedProperty.replaceAll(LINE_BREAK_BEFORE_TEXT, `\n${blockIndent}`)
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
  // Dumped text always ends in a line break, so this finds one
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
  currentData: Properties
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

const isJson = (text: string): boolean => {
  try {
    JSON.parse(text)
    return true
  } catch {
    return false
  }
}

/**
 * Puts each property of a JSON block on its own line, because editPropertyLines
 * edits whole lines. Undefined for any other `{…}` block. In JSON every name is in
 * quotes, and no comment, tag or anchor stands beside a name or a value, so their
 * source text is all there is to keep.
 */
const splitJsonIntoLines = (map: YAMLMap, blockLines: string): string | undefined => {
  if (!isJson(blockLines)) return undefined

  const getSource = (node: unknown): string => {
    return isNode(node) && node.range ? blockLines.slice(node.range[0], node.range[1]) : ""
  }
  const propertyLines = map.items.map(({ key, value }) => {
    // A value's later lines have to be indented deeper than its name
    return `${getSource(key)}: ${getSource(value).replaceAll("\n", "\n  ")}\n`
  })
  return `\n${propertyLines.join("")}`
}

/** The block's lines with `changes` written into them, or undefined when
 *  editPropertyLines cannot write them or no style reads back as `mergedData`. */
const findEditThatReadsBack = (params: {
  blockLines: string
  changes: PropertyChanges
  mergedData: Properties
}): string | undefined => {
  const { blockLines, changes, mergedData } = params

  // Read again, because splitJsonIntoLines can have moved every offset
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

    // The cause is the changed property's key or lines, so the next style would
    // fail too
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

/** The block with the changed properties edited in their own lines, `""` when no
 *  line is left, or undefined for a block this cannot do. Other lines stay, with
 *  two exceptions:
 *  - a JSON block gets one line for each property;
 *  - a comment or a blank line below a removed property can lose its indent. */
const editOnlyChangedProperties = (params: {
  blockLines: string
  closer: string
  changes: PropertyChanges
}): string | undefined => {
  const { blockLines, closer, changes } = params

  // Read with the line break before the closer. A text that keeps its trailing
  // blank lines (`|+`) then reads the same whether or not another property
  // follows it, so the edited block can be compared with this reading.
  const reading = readPropertiesBlock(blockLines)

  if (reading.status !== "properties") throw reading.error
  const { document, data: currentData } = reading
  const map = isMap(document.contents) ? document.contents : undefined

  const isReplaced = (pair: Pair): boolean => {
    const name = findPropertyName(pair)
    return name !== undefined && changes.has(name) && changes.get(name) !== null
  }

  for (const pair of map?.items ?? []) {
    if (isReplaced(pair) && isNode(pair.value)) assertNoExplicitTag(pair.value)
  }

  const linesToEdit = map?.flow ? splitJsonIntoLines(map, blockLines) : blockLines

  if (linesToEdit === undefined) return undefined

  const mergedData = mergeFrontmatter(currentData, Object.fromEntries(changes))
  const editedLines = findEditThatReadsBack({ blockLines: linesToEdit, changes, mergedData })

  if (editedLines === undefined) return undefined

  // Removing the last property leaves no block, unless a comment is left in it
  return editedLines.trim() ? `${FENCE}${editedLines}${closer}` : ""
}

// ── Writing the whole block again ───────────────────────────────

/** Matches a whole number as YAML writes it, in decimal, octal or hexadecimal. */
const WHOLE_NUMBER = /^(?:[-+]?\d+|0o[0-7]+|0x[\da-fA-F]+)$/

/**
 * The block's properties, with a BigInt for each value that a number would round,
 * such as a 20-digit ID. Property names stay as every read gives them, because an
 * update finds its property by that name. Two values stay numbers:
 * - one with an anchor, because an alias of it can be a name (`*a : 1`);
 * - one of over 308 digits, which no ID has and which is slow to print.
 */
const readDataWithAllDigits = (blockLines: string): Record<string, unknown> => {
  const reading = readPropertiesBlock(blockLines)

  if (reading.status !== "properties") throw reading.error
  const { document } = reading
  visit(document, {
    Node: (position, node) => {
      if (position === "key") return visit.SKIP
      if (!isScalar(node) || typeof node.value !== "number" || !node.source) return undefined
      const isRounded = !Number.isSafeInteger(node.value) && WHOLE_NUMBER.test(node.source)

      // A number of over 308 digits reads as infinity
      const staysNumber = Boolean(node.anchor) || !Number.isFinite(node.value)

      if (isRounded && !staysNumber) node.value = BigInt(node.source)
      return undefined
    },
  })

  // toJS() gives null for a block that holds no properties
  return Object.fromEntries(Object.entries(document.toJS() ?? {}))
}

/** The whole block written again from its merged values, which loses its comments
 *  and number forms. */
const rewriteWholeBlock = (params: { blockLines: string; changes: PropertyChanges }): string => {
  const { blockLines, changes } = params
  const reading = readPropertiesBlock(blockLines)

  if (reading.status !== "properties") throw reading.error
  const { document } = reading
  const map = isMap(document.contents) ? document.contents : undefined

  const isRemoved = (pair: Pair): boolean => {
    const name = findPropertyName(pair)
    return name !== undefined && changes.get(name) === null
  }

  // A removed property is not written again, so its own tag is no reason to
  // refuse. Removing it is also the repair that a refused tag asks for.
  if (map) map.items = map.items.filter((pair) => !isRemoved(pair))
  assertNoExplicitTag(document)

  return serializePropertiesBlock(
    mergeFrontmatter(readDataWithAllDigits(blockLines), Object.fromEntries(changes)),
  )
}

// ── The merge ───────────────────────────────────────────────────

type MergeParams = {
  textBeforeBody: string
  updates: Properties
}

/**
 * Merges like `mergePropertiesIntoBlock`, but returns undefined for a block that
 * function would write again whole. Its docstring names those blocks, and what
 * both functions throw. The note must have a block, so `textBeforeBody` is never
 * empty.
 */
export const mergePropertiesWithoutRewritingBlock = (params: MergeParams): string | undefined => {
  const { textBeforeBody, updates } = params
  const { blockLines, closer } = splitTextBeforeBody(textBeforeBody)
  const changes = findPropertyChanges({ blockLines, updates })

  if (changes.size === 0) return textBeforeBody
  return editOnlyChangedProperties({ blockLines, closer, changes })
}

/**
 * Merges `updates` into the block in the text before a note's body, as
 * `splitNoteKeepingBlock` returns it, and returns that text for
 * `joinNoteKeepingBlock`. A null removes the property. The lines of every
 * property the merge does not change stay as written. An update of `tags` or
 * `aliases` changes the note's own key for it in any letter case
 * (renameUpdateToNoteKey). Every other name is matched exactly.
 *
 * Throws `UnsupportedPropertiesBlockError` for a block that is not valid YAML
 * or not key-value properties, when the merge would replace a value that has an
 * explicit YAML tag, and for an unclear update of a property the note spells in
 * two ways (assertSpellingIsClear).
 *
 * A few blocks cannot be edited in their text. Those are written again from
 * their merged values, which loses their comments and number forms (`007`
 * becomes `7`), and a tag on any property they keep is refused. Examples are a
 * block where:
 * - the properties are in braces and are not JSON (`{id: 007}`);
 * - another property uses the anchor of a removed or replaced one;
 * - a changed property's name is an alias, a list or a mapping (`*a : 1`);
 * - a changed property has no colon (`? key`).
 */
export const mergePropertiesIntoBlock = (params: MergeParams): string => {
  const { textBeforeBody, updates } = params

  if (!textBeforeBody) return serializePropertiesBlock(mergeFrontmatter({}, updates))
  const { blockLines, closer } = splitTextBeforeBody(textBeforeBody)
  const changes = findPropertyChanges({ blockLines, updates })

  if (changes.size === 0) return textBeforeBody
  return (
    editOnlyChangedProperties({ blockLines, closer, changes }) ??
    rewriteWholeBlock({ blockLines, changes })
  )
}

// ── Rewriting text values ───────────────────────────────────────

/**
 * Whether a block text that the `yaml` library wrote still reads as
 * `expectedText` with the block's next lines (`textBelow`) below it. It reads as
 * another text when:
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
