import matter from "gray-matter"
import {
  isMap,
  isNode,
  isScalar,
  isSeq,
  LineCounter,
  parseDocument,
  stringify as stringifyYaml,
  visit,
  YAMLParseError,
} from "yaml"
import type { Document, Pair } from "yaml"
import { splitIntoLines } from "./lines.js"

/** A parsed note, with its properties in `data` and its body in `content`. */
export type ParsedNote = {
  data: Record<string, unknown>
  content: string
}

/** Which kind of properties block a read or write refused, so a caller can pick the remedy. */
type UnsupportedPropertiesBlockKind = "invalid-yaml" | "not-key-value" | "explicit-tag"

/**
 * A properties block the server cannot read, or cannot keep through a
 * rewrite. The default `name` is kept, so `describeError` prints it as
 * `[Error]: …` like every other domain error a client receives.
 */
export class UnsupportedPropertiesBlockError extends Error {
  readonly kind: UnsupportedPropertiesBlockKind

  constructor(params: { message: string; kind: UnsupportedPropertiesBlockKind; cause?: unknown }) {
    super(params.message, { cause: params.cause })
    this.kind = params.kind
  }
}

/**
 * An overwrite refused because the note's existing properties block cannot
 * be read or kept. Its own class lets the tool layer pick the overwrite's
 * repair steps: the overwrite replaces the body anyway, so the repair is a
 * block replace and a second try. The not-key-value repair, which moves
 * the block's text into the body, does not apply.
 */
export class OverwriteBlockedError extends UnsupportedPropertiesBlockError {}

/**
 * A write whose result would open with `---` lines the server cannot read
 * or keep as a properties block. Separate from UnsupportedPropertiesBlockError
 * because no block in the vault is broken: the write would turn body lines
 * into the opening block, so the repair steps for a broken block do not apply.
 */
export class UnkeepableOpeningBlockError extends Error {}

/**
 * Matches the frontmatter opener, which is `---` alone on the first line
 * after an optional BOM, ending in LF, CRLF or the end of the note. That is
 * the only form Obsidian starts a properties block on, so the regex rejects:
 * - an opener with trailing spaces or tabs, which Obsidian shows as body text;
 * - `--- <text>`, which gray-matter alone would read as a parser-engine name,
 *   throwing on unregistered names (Multi Column Markdown's
 *   `--- start-multi-column: <name>` syntax).
 */
const FRONTMATTER_OPENER = /^\uFEFF?---(\r?\n|$)/

/**
 * Matches a frontmatter closer, which is a line after the first that starts
 * with `---`. It is tested against the whole note, and the leading `\n`
 * keeps it off the opener on the first line. Loose on purpose — Obsidian's
 * metadata cache accepts closers like `----` or `---,` (its properties panel
 * merely skips rendering such a block), and gray-matter closes on the same
 * prefix, so the two parsers agree.
 */
const FRONTMATTER_CLOSER = /\n---/

/**
 * Lets gray-matter split a note without reading its YAML. The engine
 * returns `{}` without parsing, so a block that would not parse still
 * splits, at the same boundaries gray-matter finds in any note.
 */
const SPLIT_ONLY_OPTIONS = {
  engines: { yaml: { parse: (): Record<string, unknown> => ({}) } },
}

export const stripLeadingBom = (content: string): string => {
  return content.startsWith("\uFEFF") ? content.slice(1) : content
}

/**
 * Splits a note into its raw properties block and the body after it,
 * without parsing the YAML. A properties block exists only when the first
 * line is a bare `---` AND a later line starts with `---` — the rule
 * Obsidian's metadata cache follows. Otherwise `blockText` is null and the
 * body is the whole note. A leading BOM is stripped on both paths, as
 * gray-matter does. The body keeps its bytes, line endings included.
 */
export const splitPropertiesBlock = (
  content: string,
): {
  /** The text between the `---` lines. It starts with the opener's line
   *  break, so its first line is empty and its line numbers match the note's
   *  (`---\na: 1\n---` gives `\na: 1`). Its lines keep the note's line
   *  breaks, `\r\n` included; only the `\r` before the closer is dropped, so
   *  the last line reads as in an LF note. */
  blockText: string | null
  body: string
} => {
  const hasFrontmatterFences = FRONTMATTER_OPENER.test(content) && FRONTMATTER_CLOSER.test(content)

  if (hasFrontmatterFences) {
    const file = matter(content, SPLIT_ONLY_OPTIONS)

    // gray-matter closes the block at `\n---`, which splits the last line's
    // `\r\n` break in two and leaves its `\r` at the end of the block:
    // - earlier lines need nothing, because the YAML parser reads `\r\n` as a
    //   line break;
    // - this `\r` has no `\n` after it, so the parser would read it as part of
    //   the last value (`title: "C\r"`), or refuse the block when that value
    //   is quoted.
    // A `\r` here is always half of that break, whatever line endings the
    // rest of the note uses, so it is dropped in every note.
    const blockText = file.matter.endsWith("\r") ? file.matter.slice(0, -1) : file.matter
    return { blockText, body: file.content }
  }

  // gray-matter strips the BOM on the path above; this path does it here
  return { blockText: null, body: stripLeadingBom(content) }
}

/**
 * The 0-based index of the line the body starts on, which is the number of
 * line breaks before its first character. After a closer with trailing text
 * (`----`), the rest of the closer line is the start of the body, so the body
 * starts on the closer line, as does an empty body after a closer with no
 * final line break.
 */
export const findBodyStartLine = (content: string): number => {
  const { body } = splitPropertiesBlock(content)

  // The body is a suffix of the note, so the lines above it are the note's
  // lines minus the body's. A BOM is no line break, and a `\r` that ends the
  // note right after the closer (`---\r`) is the closer's line break, and
  // splitIntoLines counts a final `\r` as one.
  return splitIntoLines(content).length - splitIntoLines(body).length
}

/**
 * The result of reading a properties block:
 * - `unreadable`: the parser cannot read the YAML.
 * - `unkeepable`: readable, but a rewrite would lose it (a list, a single value, an explicit tag).
 * - `keepable`: a rewrite keeps its keys and values.
 *
 * `data` holds the block's top-level properties, or `{}` when the block is
 * not a key-value mapping.
 */
type PropertiesBlockReading =
  | { status: "unreadable"; error: UnsupportedPropertiesBlockError }
  | { status: "unkeepable"; data: Record<string, unknown>; error: UnsupportedPropertiesBlockError }
  | { status: "keepable"; data: Record<string, unknown> }

const YAML_CORE_TAG_PREFIX = "tag:yaml.org,2002:"

/** Shows a resolved tag as YAML spells it, writing the core prefix as `!!` (`!!str`). */
const formatTagAsWritten = (tag: string): string => {
  if (tag.startsWith(YAML_CORE_TAG_PREFIX)) return `!!${tag.slice(YAML_CORE_TAG_PREFIX.length)}`
  return tag
}

/** The first tag written in the block's source, in document order. Implicit values carry no tag. */
const findFirstExplicitTag = (document: Document): string | null => {
  // visit() reports nodes through a callback, so the first tag is kept in a
  // local the callback assigns before it stops the walk
  let firstTag: string | null = null
  visit(document, {
    Node: (_key, node) => {
      if (!node.tag) return undefined

      firstTag = node.tag
      return visit.BREAK
    },
  })
  return firstTag
}

/** True for the plain object toJS() builds from a YAML mapping. A tagged
 *  single value can convert to another object (`!!timestamp` to a Date,
 *  `!!binary` to bytes), and that object holds no properties. */
const isYamlMappingValue = (value: unknown): value is object => {
  return (
    typeof value === "object" && value !== null && Object.getPrototypeOf(value) === Object.prototype
  )
}

/** A YAML mapping's top-level entries as properties. Any other value (a
 *  list, a single value, null) holds no properties, so it becomes `{}`. */
const yamlValueToProperties = (value: unknown): Record<string, unknown> => {
  if (!isYamlMappingValue(value)) return {}
  // Rebuilding from entries types the mapping as Record<string, unknown> without a cast
  return Object.fromEntries(Object.entries(value))
}

const unreadableReading = (params: {
  message: string
  cause?: unknown
}): PropertiesBlockReading => ({
  status: "unreadable",
  error: new UnsupportedPropertiesBlockError({ ...params, kind: "invalid-yaml" }),
})

const unkeepableReading = (params: {
  value: unknown
  message: string
  kind: UnsupportedPropertiesBlockKind
}): PropertiesBlockReading => ({
  status: "unkeepable",
  data: yamlValueToProperties(params.value),
  error: new UnsupportedPropertiesBlockError({ message: params.message, kind: params.kind }),
})

/**
 * Runs toJS(), which throws on an alias it cannot expand: one naming an
 * anchor the block never sets (`title: *bold*` reads as an alias to an
 * anchor named `bold*`), or one past the parser's alias-count limit.
 */
const convertDocumentToValue = (
  document: Document,
):
  | { status: "converted"; value: unknown }
  | { status: "failed"; reading: PropertiesBlockReading } => {
  try {
    return { status: "converted", value: document.toJS() }
  } catch (error) {
    const reason = error instanceof Error ? error.message : String(error)
    return {
      status: "failed",
      reading: unreadableReading({
        message: `properties block is not valid YAML: ${reason}`,
        cause: error,
      }),
    }
  }
}

/** One unit of findFirstDuplicateKey's work: visit a node, or check one
 *  pair's key against the keys its map has shown so far. The check repeats
 *  the two tests in the library's `mapIncludes`: `nodes` by identity,
 *  `values` by scalar value. */
type DuplicateKeyStep =
  | { kind: "node"; node: unknown }
  | { kind: "key"; pair: Pair; nodes: Set<unknown>; values: Set<unknown> }

/** The offset where the `yaml` library places a duplicate-key error for
 *  `pair`, its `keyStart` in `compose/resolve-block-map.js` and
 *  `compose/resolve-flow-collection.js`, rebuilt from the first of these that
 *  exists:
 *  1. the end of the pair's last prefix token;
 *  2. the key token's offset;
 *  3. the start of the key node's range;
 *  4. the first separator token's offset, else 0. */
const duplicateKeyOffset = (pair: Pair): number => {
  const lastPrefixToken = pair.srcToken?.start.at(-1)

  // For `?\n: value`, the prefix ends at the colon; the empty key's range starts earlier.
  if (lastPrefixToken) return lastPrefixToken.offset + lastPrefixToken.source.length
  if (pair.srcToken?.key) return pair.srcToken.key.offset
  if (isNode(pair.key) && pair.key.range) return pair.key.range[0]
  return pair.srcToken?.sep?.[0]?.offset ?? 0
}

/** The first duplicate map key in `document`, as the error the `yaml`
 *  library's own duplicate check reports for it (same message, same
 *  position), or undefined. Keys are checked in the order the library
 *  composes them, so the first duplicate found is the library's first. */
const findFirstDuplicateKey = (document: Document): YAMLParseError | undefined => {
  // A stack of pending steps; the last one pushed runs next.
  const steps: DuplicateKeyStep[] = [{ kind: "node", node: document.contents }]

  for (let step = steps.pop(); step; step = steps.pop()) {
    if (step.kind === "key") {
      const { pair, nodes, values } = step
      const key = pair.key

      // YAML compares scalar values with ===; unlike Set equality, that keeps NaN keys distinct.
      const hasScalarValue = isScalar(key) && !Number.isNaN(key.value)
      const repeated = nodes.has(key) || (hasScalarValue && values.has(key.value))

      if (repeated) {
        const offset = duplicateKeyOffset(pair)
        return new YAMLParseError([offset, offset + 1], "DUPLICATE_KEY", "Map keys must be unique")
      }
      nodes.add(key)
      if (hasScalarValue) values.add(key.value)
      continue
    }
    const { node } = step

    if (isMap(node)) {
      const nodes = new Set<unknown>()
      const values = new Set<unknown>()
      for (const pair of node.items.toReversed()) {
        const keyCheck: DuplicateKeyStep = { kind: "key", pair, nodes, values }
        const valueVisit: DuplicateKeyStep = { kind: "node", node: pair.value }

        // The library checks a flow-map key after composing its value, and a
        // block-map key before. Pushed in reverse, the steps run as key node,
        // value, key check (flow) or key node, key check, value (block).
        if (node.flow) {
          steps.push(keyCheck, valueVisit)
        } else {
          steps.push(valueVisit, keyCheck)
        }
        steps.push({ kind: "node", node: pair.key })
      }
      continue
    }
    if (isSeq(node)) {
      for (const item of node.items.toReversed()) steps.push({ kind: "node", node: item })
    }
  }
  return undefined
}

type FirstYamlError = Readonly<{ error: YAMLParseError; line: number; column: number }>

/**
 * Parses YAML text and finds its first error, with that error's 1-based line
 * and column. A syntax error is reported ahead of any duplicate key, wherever
 * each sits; a text whose only problem is a duplicate key gets the error the
 * library's own duplicate check reports for it.
 */
export const parseYamlWithFirstError = (
  yamlText: string,
): { document: Document; firstError: FirstYamlError | undefined } => {
  // Each call gets its own counter, because a shared one keeps counting
  // across parses and reports later errors on the wrong line.
  const lineCounter = new LineCounter()

  // - prettyErrors would append its own position and a multi-line excerpt of
  //   the text to each message; callers state the position themselves.
  // - uniqueKeys: false turns off the library's duplicate-key check, which
  //   compares each key with every earlier key in its map; findFirstDuplicateKey
  //   finds the same first duplicate in one pass.
  // - keepSourceTokens keeps the source tokens duplicateKeyOffset reads to
  //   place that error where the library would.
  const document = parseDocument(yamlText, {
    prettyErrors: false,
    lineCounter,
    uniqueKeys: false,
    keepSourceTokens: true,
  })
  const error = document.errors[0] ?? findFirstDuplicateKey(document)

  if (!error) return { document, firstError: undefined }

  const { line, col } = lineCounter.linePos(error.pos[0])
  return { document, firstError: { error, line, column: col } }
}

/**
 * Reads a raw properties block with the `yaml` package (YAML 1.2 core
 * schema). That schema reads no untagged value as a timestamp, so datetime
 * properties like `created` stay plain strings instead of becoming Dates
 * that would stringify back as UTC-Z.
 */
const readPropertiesBlock = (blockText: string): PropertiesBlockReading => {
  // The block text from splitPropertiesBlock starts with the end of the opener
  // line, line break included, and keeps the note's line breaks, so line N of
  // the block is line N of the note.
  const { document, firstError } = parseYamlWithFirstError(blockText)

  if (firstError) {
    return unreadableReading({
      message: `properties block is not valid YAML at line ${firstError.line}, column ${firstError.column}: ${firstError.error.message}`,
      cause: firstError.error,
    })
  }

  const conversion = convertDocumentToValue(document)

  if (conversion.status === "failed") return conversion.reading

  const { value } = conversion

  // The shape checks run before the tag check, so a tagged list or single
  // value reports not-key-value: it holds no properties to keep, and its
  // remedy (carry the text over to the body) fits better than the tag's
  if (Array.isArray(value)) {
    return unkeepableReading({
      value,
      kind: "not-key-value",
      message:
        "properties block holds a list, not key-value pairs, so rewriting the note would delete it",
    })
  }

  // A null value passes this check on purpose, because an empty block, or
  // one holding only `null` or `~`, has no properties: Obsidian reads it as
  // none, and a rewrite writes none
  if (value !== null && !isYamlMappingValue(value)) {
    return unkeepableReading({
      value,
      kind: "not-key-value",
      message:
        "properties block holds a single value, not key-value pairs (a --- line at the top and a later --- line make a properties block), so rewriting the note would delete it",
    })
  }

  const explicitTag = findFirstExplicitTag(document)

  // A tagged value comes back from a rewrite changed or empty (`!done`
  // loses its value, `!!timestamp` becomes an ISO string), so any tag the
  // source spells out makes the block one a rewrite cannot keep
  if (explicitTag) {
    return unkeepableReading({
      value,
      kind: "explicit-tag",
      message: `properties block uses the YAML tag ${formatTagAsWritten(explicitTag)}, which rewriting the note would drop`,
    })
  }
  return { status: "keepable", data: yamlValueToProperties(value) }
}

/**
 * Parses a note for reading: frontmatter `data` + body `content`.
 *
 * Only YAML the parser cannot read throws (`UnsupportedPropertiesBlockError`,
 * kind `invalid-yaml`). A list or a single value reads as no properties
 * (`{}`), and a tagged value reads as the parser resolves its tag. Rewrites
 * of the properties use `parseNoteForRewrite`, which also refuses the blocks
 * a rewrite would lose; edits that keep the block use `splitNoteKeepingBlock`.
 */
export const parseNote = (content: string): ParsedNote => {
  const { blockText, body } = splitPropertiesBlock(content)

  if (blockText === null) return { data: {}, content: body }

  const reading = readPropertiesBlock(blockText)

  // A read refuses only YAML the parser cannot read
  if (reading.status === "unreadable") throw reading.error
  return { data: reading.data, content: body }
}

/**
 * Parses a note that is about to be rewritten. Beyond `parseNote`'s
 * refusal of unreadable YAML, it throws `UnsupportedPropertiesBlockError`
 * for a block the rewrite would delete or change — a list, a single value,
 * or a value with an explicit tag — so a write never silently drops it.
 */
export const parseNoteForRewrite = (content: string): ParsedNote => {
  const { blockText, body } = splitPropertiesBlock(content)

  if (blockText === null) return { data: {}, content: body }

  const reading = readPropertiesBlock(blockText)

  // The one difference from parseNote: an unkeepable block is refused too
  if (reading.status !== "keepable") throw reading.error
  return { data: reading.data, content: body }
}

/**
 * Parses a note the way Obsidian's metadata cache reads it.
 * - A properties block the YAML parser cannot read is dropped: the note reads
 *   as its body with no properties, so its text, tasks and links stay usable.
 * - `unreadableBlockError` carries the parser's refusal for the caller to log,
 *   or null when the block was read.
 */
export const parseNoteSkippingUnreadableBlock = (
  rawContent: string,
): ParsedNote & { unreadableBlockError: UnsupportedPropertiesBlockError | null } => {
  const { blockText, body } = splitPropertiesBlock(rawContent)

  if (blockText === null) return { data: {}, content: body, unreadableBlockError: null }

  const reading = readPropertiesBlock(blockText)

  if (reading.status === "unreadable") {
    return { data: {}, content: body, unreadableBlockError: reading.error }
  }
  return { data: reading.data, content: body, unreadableBlockError: null }
}

/**
 * Serializes properties as a frontmatter block, `""` when there are none.
 * It writes gray-matter's format, trimmed YAML between `---` lines.
 *
 * `lineWidth: 0` disables the dumper's 80-column folding of long values.
 * `nullStr: ""` dumps null values as empty properties (`due:`), matching
 * how Obsidian writes them, instead of a literal `due: null`.
 */
export const serializePropertiesBlock = (data: object): string => {
  const dumpedYaml = stringifyYaml(data, { lineWidth: 0, nullStr: "" }).trim()

  // The dumper writes `{}` for an object with no keys, and for one whose
  // values are all undefined (it drops those keys), so there is no block to write
  if (dumpedYaml === "{}") return ""
  return `---\n${dumpedYaml}\n---\n`
}

/**
 * Refuses a serialized note whose opening block the server could not read
 * or keep. With no properties to write, the body goes out verbatim, so a
 * body opening with `---` lines becomes the properties block; a block
 * dumped from properties reads back as a mapping and passes.
 */
const assertOpeningBlockIsKeepable = (serialized: string): void => {
  const { blockText } = splitPropertiesBlock(serialized)

  if (blockText === null) return

  const reading = readPropertiesBlock(blockText)

  if (reading.status === "keepable") return
  throw new UnkeepableOpeningBlockError(
    `the note would open with a properties block the server cannot keep: ${reading.error.message}`,
    { cause: reading.error },
  )
}

/**
 * Serializes a body + frontmatter object into a note string, ending with
 * a newline, and refuses a result whose opening properties block could
 * not be read or kept on the next write.
 */
export const stringifyNote = (body: string, data: object): string => {
  const bodyWithTrailingNewline = body.endsWith("\n") ? body : `${body}\n`
  const serialized = `${serializePropertiesBlock(data)}${bodyWithTrailingNewline}`

  assertOpeningBlockIsKeepable(serialized)
  return serialized
}

/**
 * Matches a CRLF that follows no other CR. The YAML parser reads a CR before a
 * CRLF as text (`a: x\r\r\n` holds `x\r`). Writing that CRLF as LF would give
 * `a: x\r\n`, where the CR becomes part of a line break and the value loses it.
 */
const CRLF_NOT_AFTER_CR = /(?<!\r)\r\n/g

/**
 * Splits a note for an edit that leaves its properties unchanged, without
 * parsing the YAML, so a block the server cannot read or keep still splits.
 * - `textBeforeBody`: the opener, the block and the closer as the note holds
 *   them, with line breaks made LF except a CRLF after another CR; `""` when
 *   the note has no properties block. A leading BOM is dropped, as on every split.
 * - `body`: the body `splitPropertiesBlock` finds, the boundary every read uses.
 */
export const splitNoteKeepingBlock = (
  content: string,
): { textBeforeBody: string; body: string } => {
  const { body } = splitPropertiesBlock(content)
  const contentWithoutBom = stripLeadingBom(content)

  // The body is a suffix of the note (findBodyStartLine relies on the same),
  // so the text before it is the block exactly as the note holds it
  const blockAsWritten = contentWithoutBom.slice(0, contentWithoutBom.length - body.length)

  // A CR inside a line stays, because the YAML parser reads it as text, not a line break
  const blockWithCrlfAsLf = blockAsWritten.replace(CRLF_NOT_AFTER_CR, "\n")

  // gray-matter, which splitPropertiesBlock calls, starts the body after a
  // lone CR that follows the closer (`---\r`), reading that CR as the closer's
  // line break
  const textBeforeBody = blockWithCrlfAsLf.endsWith("\r")
    ? `${blockWithCrlfAsLf.slice(0, -1)}\n`
    : blockWithCrlfAsLf

  return { textBeforeBody, body }
}

/**
 * Joins the text from `splitNoteKeepingBlock` with an edited body, ending the
 * note with a line break as `stringifyNote` does. A note with no properties
 * block is refused when its body would open with a block the server cannot keep.
 */
export const joinNoteKeepingBlock = (params: { textBeforeBody: string; body: string }): string => {
  const { textBeforeBody, body } = params
  const bodyWithTrailingNewline = body.endsWith("\n") ? body : `${body}\n`

  // A kept block was already in the note and the edit leaves it unchanged, so
  // only a note without one can gain a new opening block from its body
  if (!textBeforeBody) {
    assertOpeningBlockIsKeepable(bodyWithTrailingNewline)
    return bodyWithTrailingNewline
  }

  // A line break goes before the body when the text ends without one, so the body
  // never joins the closer line. The text ends that way in two cases:
  // - a closer at the end of the note;
  // - a closer with text past its `---` (`----`): that text is body text, as
  //   Obsidian reads it, and it moves to its own line.
  const separator = textBeforeBody.endsWith("\n") ? "" : "\n"
  return `${textBeforeBody}${separator}${bodyWithTrailingNewline}`
}

/**
 * The 0-based index of the line the body starts on in the note
 * `joinNoteKeepingBlock` writes: the number of lines in the text before the
 * body, 0 when there is none. It can be one more than `findBodyStartLine`
 * gives for the note as read, because the join moves the body off a closer
 * line with text past its `---` (`----`).
 */
export const findJoinedBodyStartLine = (textBeforeBody: string): number => {
  if (!textBeforeBody) return 0

  // Splitting text that ends in a line break yields one empty element past its
  // last line; the join ends any other text with a line break of its own
  const lineCount = splitIntoLines(textBeforeBody).length
  return textBeforeBody.endsWith("\n") ? lineCount - 1 : lineCount
}

/**
 * Replaces a note's whole properties block with `properties` and keeps the
 * body's bytes exactly, adding no newline; only a leading BOM is dropped,
 * as on every split. The old block is never parsed, so a block the server
 * cannot read or keep can still be replaced. `{}` removes the block. The new
 * block always uses LF, so a CRLF note comes back with mixed line endings.
 */
export const replacePropertiesBlock = (content: string, properties: object): string => {
  const { body } = splitPropertiesBlock(content)
  const replaced = `${serializePropertiesBlock(properties)}${body}`

  assertOpeningBlockIsKeepable(replaced)
  return replaced
}

/**
 * Merges `updates` into `existing` frontmatter. A key explicitly set to
 * null in `updates` is removed. Nulls already present in `existing`
 * (e.g. Obsidian empty properties like `due:`) are preserved — only the
 * caller's nulls are deletions.
 */
export const mergeFrontmatter = (
  existing: Record<string, unknown>,
  updates: Record<string, unknown>,
): Record<string, unknown> => {
  // Keys the caller explicitly nulled are deletions, not values
  const deletedKeys = new Set(
    Object.entries(updates)
      .filter(([, updateValue]) => updateValue === null)
      .map(([updateKey]) => updateKey),
  )
  return Object.fromEntries(
    Object.entries({ ...existing, ...updates }).filter(
      ([mergedKey]) => !deletedKeys.has(mergedKey),
    ),
  )
}
