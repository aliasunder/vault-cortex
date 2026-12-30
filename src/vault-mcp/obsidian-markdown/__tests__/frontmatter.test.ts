import matter from "gray-matter"
import { DateTime } from "luxon"
import { parseDocument, stringify as stringifyYaml } from "yaml"
import { describe, it, expect, vi } from "vitest"
import { readParserComplexityReport } from "./helpers/frontmatter-canvas-adversary.js"
import { createRandomSource, generatePropertiesBlock } from "./helpers/random-properties-blocks.js"
import {
  findBodyStartLine,
  findJoinedBodyStartLine,
  joinNoteKeepingBlock,
  parseNote,
  parseNoteSkippingUnreadableBlock,
  readPropertiesBlock,
  splitNoteKeepingBlock,
  splitPropertiesBlock,
  serializePropertiesBlock,
  stringifyNote,
  mergeFrontmatter,
  UnkeepableOpeningBlockError,
  UnsupportedPropertiesBlockError,
} from "../frontmatter.js"

/** Written as code points so no invisible literal hides in the source. */
const BOM = String.fromCharCode(0xfeff)
const NO_BREAK_SPACE = String.fromCharCode(0xa0)

/** Matches the opening line accepted before invoking the reference library. */
const REFERENCE_FRONTMATTER_OPENER = /^\uFEFF?---(?:\r?\n|$)/

// Spied, not replaced, so one test can make the YAML parser fail in a way that
// is not an unreadable block
vi.mock("yaml", { spy: true })

/**
 * Multi Column Markdown template — a `--- <text>` first line that
 * gray-matter alone reads as an unregistered parser-engine name and throws
 * on. Obsidian treats the file as plain text with no properties.
 */
const MULTI_COLUMN_NOTE = [
  "--- start-multi-column: ExampleRegion1",
  "```column-settings",
  "number of columns: 2",
  "largest column: left",
  "```",
  ">[!info] First Column",
  "",
  "Text displayed in column 1.",
  "",
  "--- end-column ---",
  "",
  ">[!example] Column 2",
  "",
  "Text displayed in column 2.",
  "",
  "--- end-multi-column",
  "",
].join("\n")

const SINGLE_VALUE_MESSAGE =
  "properties block holds a single value, not key-value pairs (a --- line at the top and a later --- line make a properties block), so rewriting the note would delete it"

const LIST_MESSAGE =
  "properties block holds a list, not key-value pairs, so rewriting the note would delete it"

const UNCLOSED_FLOW_MESSAGE =
  "properties block is not valid YAML at line 2, column 17: Flow sequence in block collection must be sufficiently indented and end with a ]"

/** Runs a call that must throw and returns what it threw. */
const catchThrown = (run: () => unknown): unknown => {
  try {
    run()
  } catch (error) {
    return error
  }
  throw new Error("expected the call to throw, but it returned")
}

/** The parts of a properties-block refusal callers rely on, or null when the throw is anything else. */
const describeRefusal = (thrown: unknown): { kind: string; message: string } | null => {
  if (!(thrown instanceof UnsupportedPropertiesBlockError)) return null
  return { kind: thrown.kind, message: thrown.message }
}

/** The parts of stringifyNote's output refusal, an UnkeepableOpeningBlockError whose cause is the block refusal. */
const describeOutputRefusal = (
  thrown: unknown,
): { message: string; causeIsBlockRefusal: boolean } | null => {
  if (!(thrown instanceof UnkeepableOpeningBlockError)) return null
  return {
    message: thrown.message,
    causeIsBlockRefusal: thrown.cause instanceof UnsupportedPropertiesBlockError,
  }
}

// ── parseNote ────────────────────────────────────────────────────

describe("parseNote", () => {
  it("returns the Multi Column template as body with no frontmatter", () => {
    expect(parseNote(MULTI_COLUMN_NOTE)).toEqual({
      data: {},
      content: MULTI_COLUMN_NOTE,
    })
  })

  it("treats a `--- text` first line as body, not a parser-engine name", () => {
    expect(parseNote("--- some text\nbody line\n")).toEqual({
      data: {},
      content: "--- some text\nbody line\n",
    })
  })

  it("treats a `----` first line as body", () => {
    expect(parseNote("----\nbody line\n")).toEqual({
      data: {},
      content: "----\nbody line\n",
    })
  })

  it("treats an opener with no closing dash line as body — Obsidian parses no properties from an unclosed fence", () => {
    const unclosedFence = "---\ntags:\n  - hello\n# Title\nsome text after, no closing dashes\n"
    expect(parseNote(unclosedFence)).toEqual({
      data: {},
      content: unclosedFence,
    })
  })

  it("parses a block closed by `----`, matching Obsidian's metadata cache", () => {
    // The fourth dash leaks into content — gray-matter and Obsidian's
    // cache both close on the `---` prefix
    expect(parseNote("---\ntags:\n  - hello\n----\n")).toEqual({
      data: { tags: ["hello"] },
      content: "-\n",
    })
  })

  it("parses a block closed by `---,`, matching Obsidian's metadata cache", () => {
    expect(parseNote("---\ntags:\n  - hello\n---,\n# Title\nsome text\n")).toEqual({
      data: { tags: ["hello"] },
      content: ",\n# Title\nsome text\n",
    })
  })

  it("parses an ordinary frontmatter block", () => {
    expect(parseNote("---\ntitle: x\n---\nbody\n")).toEqual({
      data: { title: "x" },
      content: "body\n",
    })
  })

  // Obsidian starts no properties block on these openers and shows the lines as body
  it.each([
    { label: "trailing spaces", note: "---  \ntitle: x\n---\nbody\n" },
    { label: "a trailing tab", note: "---\t\ntitle: x\n---\nbody\n" },
    { label: "a trailing space before CRLF", note: "--- \r\ntitle: x\r\n---\r\nbody\r\n" },
  ])("treats an opener with $label as body", ({ note }) => {
    expect(parseNote(note)).toEqual({ data: {}, content: note })
  })

  it("treats a BOM before an opener with a trailing space as body, dropping the BOM", () => {
    expect(parseNote(BOM + "--- \ntitle: x\n---\nbody\n")).toEqual({
      data: {},
      content: "--- \ntitle: x\n---\nbody\n",
    })
  })

  it.each([
    { label: "a plain value", block: "title: C", data: { title: "C" } },
    { label: "a quoted value", block: 'title: "C"', data: { title: "C" } },
    { label: "a flow list", block: "tags: [a, b]", data: { tags: ["a", "b"] } },
    { label: "a block list", block: "tags:\r\n  - a\r\n  - b", data: { tags: ["a", "b"] } },
    { label: "an empty value", block: "due:", data: { due: null } },
    {
      label: "the second of two properties",
      block: "title: C\r\ntype: x",
      data: { title: "C", type: "x" },
    },
  ])("reads $label last in a CRLF block as the LF block reads it", ({ block, data }) => {
    expect(parseNote(`---\r\n${block}\r\n---\r\nbody\r\n`)).toEqual({ data, content: "body\r\n" })
  })

  it("strips a BOM before an ordinary frontmatter block", () => {
    expect(parseNote(BOM + "---\ntitle: x\n---\nbody\n")).toEqual({
      data: { title: "x" },
      content: "body\n",
    })
  })

  it("strips a BOM from a note with no frontmatter", () => {
    expect(parseNote(BOM + "plain body\n")).toEqual({
      data: {},
      content: "plain body\n",
    })
  })

  it("treats a whole-file `---` as body", () => {
    expect(parseNote("---")).toEqual({ data: {}, content: "---" })
  })

  it("returns empty data for an empty fence pair", () => {
    expect(parseNote("---\n---\n")).toEqual({ data: {}, content: "" })
  })

  it.each([
    {
      label: "an unclosed flow sequence",
      note: "---\ntitle: [unclosed\n---\nbody\n",
      message: UNCLOSED_FLOW_MESSAGE,
    },
    {
      label: "a duplicate key",
      note: "---\na: 1\na: 2\n---\nbody\n",
      message: "properties block is not valid YAML at line 3, column 1: Map keys must be unique",
    },
    {
      label: "tab indentation",
      note: "---\na:\n\tb: 1\n---\nbody\n",
      message:
        "properties block is not valid YAML at line 3, column 1: Tabs are not allowed as indentation",
    },
    {
      label: "a nested implicit key",
      note: "---\ntitle: a: b\n---\nbody\n",
      message:
        "properties block is not valid YAML at line 2, column 8: Nested mappings are not allowed in compact mappings",
    },
    {
      label: "an unbalanced quote",
      note: '---\ntitle: "abc\n---\nbody\n',
      message: 'properties block is not valid YAML at line 2, column 12: Missing closing "quote',
    },
    {
      label: "an unbalanced quote on the last line of a CRLF block",
      note: '---\r\ntitle: "abc\r\n---\r\nbody\r\n',
      message: 'properties block is not valid YAML at line 2, column 12: Missing closing "quote',
    },
    {
      label: "an alias with no anchor, which has no position",
      note: "---\nsummary: *bold*\n---\nbody\n",
      message:
        "properties block is not valid YAML: Unresolved alias (the anchor must be set before the alias): bold*",
    },
  ])("refuses $label with the server's own message", ({ note, message }) => {
    expect(describeRefusal(catchThrown(() => parseNote(note)))).toEqual({
      kind: "invalid-yaml",
      message,
    })
  })

  it("reports the same position when the same note is parsed again", () => {
    const note = "---\ntitle: [unclosed\n---\nbody\n"

    expect(describeRefusal(catchThrown(() => parseNote(note)))).toEqual({
      kind: "invalid-yaml",
      message: UNCLOSED_FLOW_MESSAGE,
    })
    expect(describeRefusal(catchThrown(() => parseNote(note)))).toEqual({
      kind: "invalid-yaml",
      message: UNCLOSED_FLOW_MESSAGE,
    })
  })

  it("reports the note's own line when the note starts with a BOM", () => {
    expect(
      describeRefusal(catchThrown(() => parseNote(BOM + "---\ntitle: [unclosed\n---\nbody\n"))),
    ).toEqual({ kind: "invalid-yaml", message: UNCLOSED_FLOW_MESSAGE })
  })

  it("reports the note's own line in a CRLF note", () => {
    expect(
      describeRefusal(catchThrown(() => parseNote("---\r\na: 1\r\na: 2\r\n---\r\nbody\r\n"))),
    ).toEqual({
      kind: "invalid-yaml",
      message: "properties block is not valid YAML at line 3, column 1: Map keys must be unique",
    })
  })

  it.each([
    { label: "a list block", note: "---\n- a\n- b\n---\nbody\n", data: {} },
    { label: "a false block", note: "---\nfalse\n---\nbody\n", data: {} },
    { label: "a zero block", note: "---\n0\n---\nbody\n", data: {} },
    { label: 'a "" block', note: '---\n""\n---\nbody\n', data: {} },
    { label: "a prose block", note: "---\nJust a paragraph.\n---\nbody\n", data: {} },
    { label: "a null block", note: "---\nnull\n---\nbody\n", data: {} },
    { label: "a ~ block", note: "---\n~\n---\nbody\n", data: {} },
    { label: "a comment-only block", note: "---\n# a comment\n---\nbody\n", data: {} },
    { label: "a custom tag", note: "---\nstatus: !done\n---\nbody\n", data: { status: "" } },
    {
      label: "a !!timestamp tag",
      note: "---\nq: !!timestamp 2024-01-01\n---\nbody\n",
      // The yaml library hands back a JS Date for this tag, so the expected value is one
      data: { q: DateTime.fromISO("2024-01-01", { zone: "utc" }).toJSDate() },
    },
  ])("reads $label as it always has", ({ note, data }) => {
    expect(parseNote(note)).toEqual({ data, content: "body\n" })
  })

  it("reads a block holding only a !!binary value as no properties, not as its bytes", () => {
    expect(parseNote("---\n!!binary aGVsbG8=\n---\nbody\n")).toEqual({
      data: {},
      content: "body\n",
    })
  })
})

// ── readPropertiesBlock ──────────────────────────────────────────

describe("readPropertiesBlock", () => {
  /** Reads a note's block, which every case here has. */
  const readNoteBlock = (note: string): ReturnType<typeof readPropertiesBlock> => {
    const { blockText } = splitPropertiesBlock(note)

    if (blockText === null) throw new Error("expected the note to have a properties block")
    return readPropertiesBlock(blockText)
  }

  it.each([
    { label: "a list block", note: "---\n- a\n- b\n---\nbody\n", message: LIST_MESSAGE },
    { label: "a false block", note: "---\nfalse\n---\nbody\n", message: SINGLE_VALUE_MESSAGE },
    { label: "a zero block", note: "---\n0\n---\nbody\n", message: SINGLE_VALUE_MESSAGE },
    { label: 'a "" block', note: '---\n""\n---\nbody\n', message: SINGLE_VALUE_MESSAGE },
    {
      label: "a prose block between --- lines",
      note: "---\nJust a paragraph.\n---\nbody\n",
      message: SINGLE_VALUE_MESSAGE,
    },
    {
      label: "a tagged list",
      note: "---\n!!seq\n- a\n- b\n---\nbody\n",
      message: LIST_MESSAGE,
    },
    {
      label: "a tagged single value",
      note: "---\n!!str hello\n---\nbody\n",
      message: SINGLE_VALUE_MESSAGE,
    },
    {
      label: "a tagged single value the parser reads as a Date",
      note: "---\n!!timestamp 2024-01-01\n---\nbody\n",
      message: SINGLE_VALUE_MESSAGE,
    },
  ])("reads $label as not key-value", ({ note, message }) => {
    const reading = readNoteBlock(note)

    if (reading.status !== "not-key-value") throw new Error(`read as ${reading.status}`)
    expect(describeRefusal(reading.error)).toEqual({ kind: "not-key-value", message })
  })

  it("reads YAML the parser cannot read as unreadable", () => {
    const reading = readNoteBlock("---\ntitle: [unclosed\n---\nbody\n")

    if (reading.status !== "unreadable") throw new Error(`read as ${reading.status}`)
    expect(describeRefusal(reading.error)).toEqual({
      kind: "invalid-yaml",
      message: UNCLOSED_FLOW_MESSAGE,
    })
  })

  it.each([
    { label: "a null block", note: "---\nnull\n---\nbody\n", data: {} },
    { label: "a ~ block", note: "---\n~\n---\nbody\n", data: {} },
    { label: "an empty block", note: "---\n---\nbody\n", data: {} },
    { label: "an empty CRLF block", note: "---\r\n---\r\nbody\r\n", data: {} },
    { label: "a comment-only block", note: "---\n# a comment\n---\nbody\n", data: {} },
    {
      label: "a mapping of every implicit scalar type",
      note: "---\na: 1\nb: 2.5\nc: true\nd: null\ne: ~\nf: 2024-01-01\ng: text\nh: [x, y]\nj: {k: v}\n---\nbody\n",
      data: {
        a: 1,
        b: 2.5,
        c: true,
        d: null,
        e: null,
        f: "2024-01-01",
        g: "text",
        h: ["x", "y"],
        j: { k: "v" },
      },
    },
    { label: "a tagged value", note: "---\nn: !!str 123\n---\nbody\n", data: { n: "123" } },
  ])("reads $label as properties", ({ note, data }) => {
    const reading = readNoteBlock(note)

    if (reading.status !== "properties") throw new Error(`read as ${reading.status}`)
    expect(reading.data).toEqual(data)
  })
})

// ── splitPropertiesBlock ─────────────────────────────────────────

describe("splitPropertiesBlock", () => {
  it.each([
    {
      label: "a --- closer",
      note: "---\ntitle: x\n---\nbody\n",
      blockText: "\ntitle: x",
      body: "body\n",
    },
    {
      label: "a ---- closer, whose last dash stays in the body",
      note: "---\ntitle: x\n----\nbody\n",
      blockText: "\ntitle: x",
      body: "-\nbody\n",
    },
    {
      label: "a ---, closer",
      note: "---\ntitle: x\n---,\nbody\n",
      blockText: "\ntitle: x",
      body: ",\nbody\n",
    },
    {
      label: "a closer with trailing spaces",
      note: "---\ntitle: x\n---   \nbody\n",
      blockText: "\ntitle: x",
      body: "   \nbody\n",
    },
    {
      label: "a ---text closer",
      note: "---\ntitle: x\n---text\nbody\n",
      blockText: "\ntitle: x",
      body: "text\nbody\n",
    },
    {
      label: "a Multi Column opener, which is no block",
      note: "--- start-multi-column: X\ntext\n--- end-multi-column\n",
      blockText: null,
      body: "--- start-multi-column: X\ntext\n--- end-multi-column\n",
    },
    {
      label: "an opener with a trailing space, which is no block",
      note: "--- \ntitle: x\n---\nbody\n",
      blockText: null,
      body: "--- \ntitle: x\n---\nbody\n",
    },
    {
      label: "a ---text first line, which is no block",
      note: "---text\ntitle: x\n---\nbody\n",
      blockText: null,
      body: "---text\ntitle: x\n---\nbody\n",
    },
    {
      label: "CRLF line endings, without the carriage return before the closer",
      note: "---\r\ntitle: x\r\n---\r\nbody\r\n",
      blockText: "\r\ntitle: x",
      body: "body\r\n",
    },
    {
      label: "an empty CRLF block",
      note: "---\r\n---\r\nbody\r\n",
      blockText: "",
      body: "body\r\n",
    },
    {
      label: "a BOM before a block",
      note: BOM + "---\ntitle: x\n---\nbody\n",
      blockText: "\ntitle: x",
      body: "body\n",
    },
    {
      label: "a BOM with no block",
      note: BOM + "plain body\n",
      blockText: null,
      body: "plain body\n",
    },
    {
      label: "a closer at the end of the file",
      note: "---\ntitle: x\n---",
      blockText: "\ntitle: x",
      body: "",
    },
    { label: "an empty block", note: "---\n---\nbody\n", blockText: "", body: "body\n" },
    { label: "an empty body", note: "---\ntitle: x\n---\n", blockText: "\ntitle: x", body: "" },
    {
      label: "a body with no trailing newline",
      note: "---\ntitle: x\n---\nbody",
      blockText: "\ntitle: x",
      body: "body",
    },
    {
      label: "an opener with no closer",
      note: "---\ntitle: x\nbody\n",
      blockText: null,
      body: "---\ntitle: x\nbody\n",
    },
    {
      label: "two leading BOMs, which leave no opening fence",
      note: BOM + BOM + "---\ntitle: x\n---\nbody",
      blockText: null,
      body: BOM + "---\ntitle: x\n---\nbody",
    },
    {
      label: "mixed line endings",
      note: "---\r\ntitle: x\nstatus: active\r\n---\r\nbody\n",
      blockText: "\r\ntitle: x\nstatus: active",
      body: "body\n",
    },
    {
      label: "the first of several closers",
      note: "---\ntitle: x\n---\nbody\n---\ntail",
      blockText: "\ntitle: x",
      body: "body\n---\ntail",
    },
    {
      label: "a closer followed by a lone CR",
      note: "---\ntitle: x\n---\r",
      blockText: "\ntitle: x",
      body: "",
    },
    {
      label: "two CRs after the closer, keeping the second",
      note: "---\ntitle: x\n---\r\r\nbody",
      blockText: "\ntitle: x",
      body: "\r\nbody",
    },
    {
      label: "an LF followed by CR after the closer",
      note: "---\ntitle: x\n---\n\rbody",
      blockText: "\ntitle: x",
      body: "\rbody",
    },
    {
      label: "two CRs before the closer, keeping the first",
      note: "---\ntitle: x\r\r\n---\nbody",
      blockText: "\ntitle: x\r",
      body: "body",
    },
    {
      label: "an earlier CRLF blank line before the closing LF",
      note: "---\ntitle: x\r\n\n---\nbody",
      blockText: "\ntitle: x\r\n",
      body: "body",
    },
  ])("splits $label without parsing the YAML", ({ note, blockText, body }) => {
    expect(splitPropertiesBlock(note)).toEqual({ blockText, body })
  })

  it("splits a block that would not parse", () => {
    expect(splitPropertiesBlock("---\ntitle: [unclosed\n---\nbody\n")).toEqual({
      blockText: "\ntitle: [unclosed",
      body: "body\n",
    })
  })

  it("matches gray-matter's raw boundaries on bounded fixed-seed notes", () => {
    const random = createRandomSource(0xb183af01)
    const referenceFence = "---"
    const referenceCloserWithNewline = `${referenceFence}\n`
    const splitOptions = {
      engines: { yaml: { parse: (): Record<string, unknown> => ({}) } },
    }

    for (let sampleIndex = 0; sampleIndex < 2_000; sampleIndex++) {
      const { textBeforeBody } = generatePropertiesBlock(random)
      const prefix = random.pick(["", BOM, BOM + BOM])
      const opener = random.pick(["---", "---", "--- ", "----", "---text"])
      const closer = random.pick(["---", "----", "---,", "--- ", "---text", ""])
      const afterCloser = random.pick(["\n", "\r\n", "\r", "\r\r\n", ""])
      const body = random.pick(["body", "# Body\ntext\n", "---\nbody\n", "é 🎉", ""])
      const block = textBeforeBody.slice(referenceFence.length, -referenceCloserWithNewline.length)
      const rawNote = `${prefix}${opener}${block}${closer}${afterCloser}${body}`
      const note = rawNote.replaceAll("\n", random.pick(["\n", "\r\n"]))
      const expected = (() => {
        // The reference applies the server's fence rule before invoking the library.
        const hasFences = REFERENCE_FRONTMATTER_OPENER.test(note) && note.includes("\n---")

        if (!hasFences)
          return { blockText: null, body: note.startsWith(BOM) ? note.slice(1) : note }

        const reference = matter(note, splitOptions)
        const blockText = reference.matter.endsWith("\r")
          ? reference.matter.slice(0, -1)
          : reference.matter
        return { blockText, body: reference.content }
      })()
      expect(splitPropertiesBlock(note), JSON.stringify(note)).toEqual(expected)
    }
  })
})

// ── findBodyStartLine ────────────────────────────────────────────

describe("findBodyStartLine", () => {
  it.each([
    { label: "a note with no block", note: "plain body\n", bodyStartLine: 0 },
    { label: "an opener with no closer", note: "---\ntitle: x\nbody\n", bodyStartLine: 0 },
    { label: "a whole-file ---", note: "---", bodyStartLine: 0 },
    {
      label: "a spaced opener, which starts no block",
      note: "--- \na: 1\n---\nbody\n",
      bodyStartLine: 0,
    },
    { label: "a closed block", note: "---\na: 1\n---\nbody\n", bodyStartLine: 3 },
    { label: "a BOM before the block", note: `${BOM}---\na: 1\n---\nbody\n`, bodyStartLine: 3 },
    { label: "CRLF line endings", note: "---\r\na: 1\r\n---\r\nbody\r\n", bodyStartLine: 3 },
    { label: "blank lines after the closer", note: "---\na: 1\n---\n\n\nbody\n", bodyStartLine: 3 },
    {
      label: "a ---- closer, whose last dash is body",
      note: "---\na: 1\n----\nbody\n",
      bodyStartLine: 2,
    },
    { label: "a ---, closer", note: "---\na: 1\n---,\nbody\n", bodyStartLine: 2 },
    { label: "a closer with a trailing space", note: "---\na: 1\n--- \nbody\n", bodyStartLine: 2 },
    { label: "an empty body after a final line break", note: "---\na: 1\n---\n", bodyStartLine: 3 },
    { label: "an empty body with no final line break", note: "---\na: 1\n---", bodyStartLine: 2 },
    { label: "an empty block and no body", note: "---\n---", bodyStartLine: 1 },
  ])("finds the body's first line in $label", ({ note, bodyStartLine }) => {
    expect(findBodyStartLine(note)).toBe(bodyStartLine)
  })
})

// ── serializePropertiesBlock ─────────────────────────────────────

describe("serializePropertiesBlock", () => {
  it.each([
    {
      label: "a mapping",
      data: { title: "x", tags: ["a", "b"] },
      block: "---\ntitle: x\ntags:\n  - a\n  - b\n---\n",
    },
    { label: "no properties", data: {}, block: "" },
    { label: "a null value as an empty property", data: { due: null }, block: "---\ndue:\n---\n" },
    {
      label: "a value longer than 80 characters on one line",
      data: { summary: `${"word ".repeat(20)}end` },
      block: `---\nsummary: ${"word ".repeat(20)}end\n---\n`,
    },
    {
      label: "a value ending in blank lines, trimmed like gray-matter",
      data: { note: "line\n\n" },
      block: "---\nnote: |+\n  line\n---\n",
    },
    // Without its no-break space the line would be `summary: Contents:`, which
    // is not valid YAML
    {
      label: "a last value ending in a no-break space, which stays",
      data: { summary: `Contents:${NO_BREAK_SPACE}` },
      block: `---\nsummary: Contents:${NO_BREAK_SPACE}\n---\n`,
    },
    {
      label: "a first name starting with a no-break space, which stays",
      data: { [`${NO_BREAK_SPACE}title`]: "x" },
      block: `---\n${NO_BREAK_SPACE}title: x\n---\n`,
    },
  ])("serializes $label", ({ data, block }) => {
    expect(serializePropertiesBlock(data)).toBe(block)
  })
})

// ── stringifyNote ────────────────────────────────────────────────

/**
 * gray-matter's stringify with the YAML options the server has always
 * used — the implementation stringifyNote replaced, kept here as an
 * independent check that every write's bytes are unchanged.
 */
const GRAY_MATTER_STRINGIFY_OPTIONS = {
  engines: {
    yaml: {
      parse: (): Record<string, unknown> => ({}),
      stringify: (data: object): string => stringifyYaml(data, { lineWidth: 0, nullStr: "" }),
    },
  },
}

describe("stringifyNote", () => {
  it("prepends a frontmatter block above a body that opens with plugin syntax", () => {
    const pluginBody = "--- start-multi-column: ExampleRegion1\ntext in column\n"
    expect(stringifyNote(pluginBody, { title: "x" })).toBe(
      "---\ntitle: x\n---\n--- start-multi-column: ExampleRegion1\ntext in column\n",
    )
  })

  it("preserves a body that opens with a horizontal rule", () => {
    // gray-matter's string form re-parses the body and consumes an
    // HR-leading body as an unclosed fence, erasing it — the object
    // form passed by stringifyNote must keep it verbatim
    expect(stringifyNote("---\nrest of body\n", { title: "x" })).toBe(
      "---\ntitle: x\n---\n---\nrest of body\n",
    )
  })

  it("wraps an ordinary body", () => {
    expect(stringifyNote("plain body\n", { title: "x" })).toBe("---\ntitle: x\n---\nplain body\n")
  })

  it("writes no frontmatter block for empty properties", () => {
    expect(stringifyNote("plain body\n", {})).toBe("plain body\n")
  })

  it("round-trips a plugin-syntax body through parseNote", () => {
    const pluginBody = "--- start-multi-column: ExampleRegion1\ntext in column\n"
    expect(parseNote(stringifyNote(pluginBody, { title: "x" }))).toEqual({
      data: { title: "x" },
      content: pluginBody,
    })
  })

  it.each([
    { label: "a null first", body: "body\n", data: { due: null, title: "x" } },
    { label: "a null last", body: "body\n", data: { title: "x", due: null } },
    { label: "a null alone", body: "body\n", data: { due: null } },
    { label: "nested values", body: "body\n", data: { meta: { a: [1, { b: "c" }] } } },
    { label: "a multi-line string", body: "body\n", data: { text: "one\ntwo\nthree" } },
    { label: "--- inside a string", body: "body\n", data: { text: "a\n---\nb" } },
    { label: "a value ending in blank lines", body: "body\n", data: { note: "line\n\n" } },
    { label: "no properties", body: "body\n", data: {} },
    { label: "a body with no trailing newline", body: "body", data: { title: "x" } },
    { label: "an empty body", body: "", data: { title: "x" } },
  ])("writes the same bytes as gray-matter for $label", ({ body, data }) => {
    expect(stringifyNote(body, data)).toBe(
      matter.stringify({ content: body }, data, GRAY_MATTER_STRINGIFY_OPTIONS),
    )
  })

  it("refuses an empty-data body that would open the note with a prose block", () => {
    const thrown = catchThrown(() => stringifyNote("---\n\nSome text\n\n---\nbody\n", {}))

    expect(describeOutputRefusal(thrown)).toEqual({
      message: `the note would open with a properties block the server cannot keep: ${SINGLE_VALUE_MESSAGE}`,
      causeIsBlockRefusal: true,
    })
  })

  it("refuses removing the last property when a broken second block would then open the note", () => {
    const { content } = parseNote("---\na: 1\n---\n---\ntitle: [unclosed\n---\nbody\n")
    const thrown = catchThrown(() => stringifyNote(content, {}))

    expect(describeOutputRefusal(thrown)).toEqual({
      message: `the note would open with a properties block the server cannot keep: ${UNCLOSED_FLOW_MESSAGE}`,
      causeIsBlockRefusal: true,
    })
  })

  it("writes a body that opens with a broken block when a property goes above it", () => {
    const body = "---\ntitle: [unclosed\n---\nbody\n"

    // With no properties this body is refused, so the property is what lets it through
    expect(describeOutputRefusal(catchThrown(() => stringifyNote(body, {})))).toEqual({
      message: `the note would open with a properties block the server cannot keep: ${UNCLOSED_FLOW_MESSAGE}`,
      causeIsBlockRefusal: true,
    })
    expect(stringifyNote(body, { title: "x" })).toBe(`---\ntitle: x\n---\n${body}`)
  })

  it.each([
    { label: "a valid block", body: "---\ntitle: ok\n---\nbody\n" },
    { label: "a block with a tagged value", body: "---\na: !!str x\n---\nbody\n" },
    { label: "a CRLF block", body: "---\r\ntitle: ok\r\n---\r\nbody\r\n" },
    {
      label: "a CRLF block ending in a quoted value",
      body: '---\r\ntitle: "ok"\r\n---\r\nbody\r\n',
    },
    {
      label: "a CRLF block ending in a list of quoted links",
      body: '---\r\ntitle: ok\r\nrelated:\r\n  - "[[Note]]"\r\n---\r\nbody\r\n',
    },
    { label: "a Multi Column opener", body: "--- start-multi-column: X\ntext\n" },
    { label: "a horizontal rule with no closer", body: "---\nno closer here\n" },
    // A spaced opener starts no block, so the lines under it are body whatever they hold
    { label: "a spaced opener over a list", body: "--- \n- a\n- b\n---\nbody\n" },
    { label: "a spaced opener over a single value", body: "--- \nJust a paragraph.\n---\nbody\n" },
    { label: "a spaced opener over a tagged value", body: "--- \na: !!str x\n---\nbody\n" },
    { label: "a spaced opener over invalid YAML", body: "--- \ntitle: [unclosed\n---\nbody\n" },
  ])("writes an empty-data body that opens with $label verbatim", ({ body }) => {
    expect(stringifyNote(body, {})).toBe(body)
  })
})

// ── parseNoteSkippingUnreadableBlock ─────────────────────────────

describe("parseNoteSkippingUnreadableBlock", () => {
  it("reads a note whose block is readable with its properties and body", () => {
    expect(
      parseNoteSkippingUnreadableBlock("---\ntitle: Plan\ntags: [plan]\n---\nBody line\n"),
    ).toEqual({
      data: { title: "Plan", tags: ["plan"] },
      content: "Body line\n",
      unreadableBlockError: null,
    })
  })

  it("drops a block that is not valid YAML and reads the body with no properties", () => {
    const parsed = parseNoteSkippingUnreadableBlock(
      "---\ntitle: Meeting: Q3 plan\n---\nBody line\n",
    )

    expect(parsed).toEqual({
      data: {},
      content: "Body line\n",
      unreadableBlockError: expect.any(UnsupportedPropertiesBlockError),
    })
    expect({
      kind: parsed.unreadableBlockError?.kind,
      message: parsed.unreadableBlockError?.message,
    }).toEqual({
      kind: "invalid-yaml",
      message:
        "properties block is not valid YAML at line 2, column 8: Nested mappings are not allowed in compact mappings",
    })
  })

  it("rethrows a parser failure that is not an unreadable block", () => {
    const parserFailure = new Error("unexpected parser failure")
    vi.mocked(parseDocument).mockImplementationOnce(() => {
      throw parserFailure
    })

    expect(() => parseNoteSkippingUnreadableBlock("---\ntitle: Plan\n---\nBody line\n")).toThrow(
      parserFailure,
    )
  })

  it("reads a list block as no properties without reporting it", () => {
    expect(parseNoteSkippingUnreadableBlock("---\n- a\n- b\n---\nBody line\n")).toEqual({
      data: {},
      content: "Body line\n",
      unreadableBlockError: null,
    })
  })

  it("drops a block whose alias names no anchor and reads the body with no properties", () => {
    const parsed = parseNoteSkippingUnreadableBlock("---\ntitle: *bold*\n---\nBody line\n")

    expect(parsed).toEqual({
      data: {},
      content: "Body line\n",
      unreadableBlockError: expect.any(UnsupportedPropertiesBlockError),
    })
    expect({
      kind: parsed.unreadableBlockError?.kind,
      message: parsed.unreadableBlockError?.message,
    }).toEqual({
      kind: "invalid-yaml",
      message:
        "properties block is not valid YAML: Unresolved alias (the anchor must be set before the alias): bold*",
    })
  })

  it("reads a single-value block as no properties without reporting it", () => {
    expect(parseNoteSkippingUnreadableBlock("---\njust text\n---\nBody line\n")).toEqual({
      data: {},
      content: "Body line\n",
      unreadableBlockError: null,
    })
  })

  it("reads a tagged value as the parser resolves its tag without reporting it", () => {
    expect(parseNoteSkippingUnreadableBlock("---\ndone: !!str 1\n---\nBody line\n")).toEqual({
      data: { done: "1" },
      content: "Body line\n",
      unreadableBlockError: null,
    })
  })

  it("reads an empty block as no properties without reporting it", () => {
    expect(parseNoteSkippingUnreadableBlock("---\n---\nBody line\n")).toEqual({
      data: {},
      content: "Body line\n",
      unreadableBlockError: null,
    })
  })

  it("reads a note without a block as its whole content", () => {
    expect(parseNoteSkippingUnreadableBlock("Body line\n")).toEqual({
      data: {},
      content: "Body line\n",
      unreadableBlockError: null,
    })
  })
})

// ── splitNoteKeepingBlock / joinNoteKeepingBlock ─────────────────

describe("splitNoteKeepingBlock", () => {
  it("returns the block as written, comments and flow style included, and the body after it", () => {
    const note = "---\n# keep me\ntags: [a, b]   # inline\ntitle: 'Quoted'\n---\nbody\n"

    expect(splitNoteKeepingBlock(note)).toEqual({
      textBeforeBody: "---\n# keep me\ntags: [a, b]   # inline\ntitle: 'Quoted'\n---\n",
      body: "body\n",
    })
  })

  it("splits a block that is not valid YAML without reading it", () => {
    expect(splitNoteKeepingBlock("---\ntitle: [unclosed\n---\nbody\n")).toEqual({
      textBeforeBody: "---\ntitle: [unclosed\n---\n",
      body: "body\n",
    })
  })

  // The repo's YAML parser reads a CR inside a line as text, so turning it into
  // a line break could turn a comment's text into a property
  it("keeps a CR inside a block line as written", () => {
    expect(splitNoteKeepingBlock("---\n# scope\rnote: kept\r\na: 1\n---\nbody\n")).toEqual({
      textBeforeBody: "---\n# scope\rnote: kept\na: 1\n---\n",
      body: "body\n",
    })
  })

  it("writes the block's CRLF line breaks as LF and leaves the body's as they are", () => {
    expect(splitNoteKeepingBlock("---\r\na: 1\r\n---\r\nbody\r\n")).toEqual({
      textBeforeBody: "---\na: 1\n---\n",
      body: "body\r\n",
    })
  })

  it("writes a CR ending the closer at the note's end as LF", () => {
    expect(splitNoteKeepingBlock("---\r\na: 1\r\n---\r")).toEqual({
      textBeforeBody: "---\na: 1\n---\n",
      body: "",
    })
  })

  // Every read starts the body after this CR, reading it as the closer's line break
  it("writes a lone CR between the closer and the body as LF", () => {
    expect(splitNoteKeepingBlock("---\na: 1\n---\rbody\n")).toEqual({
      textBeforeBody: "---\na: 1\n---\n",
      body: "body\n",
    })
  })

  it("drops a leading BOM", () => {
    expect(splitNoteKeepingBlock(`${BOM}---\na: 1\n---\nbody\n`)).toEqual({
      textBeforeBody: "---\na: 1\n---\n",
      body: "body\n",
    })
    expect(splitNoteKeepingBlock(`${BOM}body\n`)).toEqual({ textBeforeBody: "", body: "body\n" })
  })

  it("returns no block for a note without one", () => {
    expect(splitNoteKeepingBlock("body\n")).toEqual({ textBeforeBody: "", body: "body\n" })
  })

  it("leaves a loose closer's trailing text in the body, as every read splits it", () => {
    expect(splitNoteKeepingBlock("---\na: 1\n--- suffix\nbody")).toEqual({
      textBeforeBody: "---\na: 1\n---\n",
      body: " suffix\nbody",
    })
  })
})

describe("joinNoteKeepingBlock", () => {
  // Each case splits a note, replaces its body, and joins the two again
  it.each([
    {
      label: "a commented block",
      note: "---\n# keep me\ntags: [a, b]   # inline\n---\nold\n",
      body: "new\n",
      expected: "---\n# keep me\ntags: [a, b]   # inline\n---\nnew\n",
    },
    {
      label: "a block that is not valid YAML",
      note: "---\ntitle: [unclosed\n---\nold\n",
      body: "new\n",
      expected: "---\ntitle: [unclosed\n---\nnew\n",
    },
    {
      label: "a list block",
      note: "---\n- a\n- b\n---\nold\n",
      body: "new\n",
      expected: "---\n- a\n- b\n---\nnew\n",
    },
    {
      label: "a single-value block",
      note: "---\nJust a paragraph.\n---\nold\n",
      body: "new\n",
      expected: "---\nJust a paragraph.\n---\nnew\n",
    },
    {
      label: "a value with an explicit tag",
      note: "---\ncreated: !!timestamp 2026-01-01\n---\nold\n",
      body: "new\n",
      expected: "---\ncreated: !!timestamp 2026-01-01\n---\nnew\n",
    },
    {
      label: "a comment-only block",
      note: "---\n# keep\n---\nold\n",
      body: "new\n",
      expected: "---\n# keep\n---\nnew\n",
    },
    {
      label: "a null-only block",
      note: "---\ndue:\n---\nold\n",
      body: "new\n",
      expected: "---\ndue:\n---\nnew\n",
    },
    {
      label: "an empty block",
      note: "---\n---\nold\n",
      body: "new\n",
      expected: "---\n---\nnew\n",
    },
    {
      label: "a CRLF note",
      note: "---\r\na: 1\r\n---\r\nold\r\n",
      body: "new\n",
      expected: "---\na: 1\n---\nnew\n",
    },
    {
      label: "a closer at the end of the note",
      note: "---\na: 1\n---",
      body: "NEW",
      expected: "---\na: 1\n---\nNEW\n",
    },
    {
      label: "a lone CR after a closer at the end of the note",
      note: "---\r\na: 1\r\n---\r",
      body: "NEW",
      expected: "---\na: 1\n---\nNEW\n",
    },
    {
      label: "a CR inside a block line above a lone CR after a closer at the end of the note",
      note: "---\n# scope\rnote: kept\n---\r",
      body: "NEW",
      expected: "---\n# scope\rnote: kept\n---\nNEW\n",
    },
    {
      label: "a closer with text after its dashes",
      note: "---\na: 1\n--- suffix\nold",
      body: "NEW\n suffix\nold",
      expected: "---\na: 1\n---\nNEW\n suffix\nold\n",
    },
    {
      label: "a ---- closer",
      note: "---\na: 1\n----\nold",
      body: "NEW\n-\nold",
      expected: "---\na: 1\n---\nNEW\n-\nold\n",
    },
    {
      label: "a ---, closer",
      note: "---\na: 1\n---,\nold",
      body: "NEW\n,\nold",
      expected: "---\na: 1\n---\nNEW\n,\nold\n",
    },
    {
      label: "an empty body",
      note: "---\na: 1\n---\nold\n",
      body: "",
      expected: "---\na: 1\n---\n\n",
    },
    {
      label: "a body without a final line break",
      note: "---\na: 1\n---\nold",
      body: "new",
      expected: "---\na: 1\n---\nnew\n",
    },
    {
      label: "a note without a block",
      note: "old",
      body: "new",
      expected: "new\n",
    },
  ])("keeps $label and ends the note with a line break", ({ note, body, expected }) => {
    const { textBeforeBody } = splitNoteKeepingBlock(note)

    expect(joinNoteKeepingBlock({ textBeforeBody, body })).toBe(expected)
  })

  it("writes the same note as stringifyNote when the block is already in its serialized form", () => {
    const note = "---\ntitle: Plan\ntags:\n  - a\n  - b\n---\nbody\n"
    const { textBeforeBody, body } = splitNoteKeepingBlock(note)
    const { data, content } = parseNote(note)

    expect(joinNoteKeepingBlock({ textBeforeBody, body: `${body}more\n` })).toBe(
      stringifyNote(`${content}more\n`, data),
    )
  })

  it("refuses a note without a block whose new body would open with a block the server cannot keep", () => {
    const thrown = catchThrown(() => {
      return joinNoteKeepingBlock({ textBeforeBody: "", body: "---\n\nSome text\n\n---\nbody\n" })
    })

    expect(describeOutputRefusal(thrown)).toEqual({
      message: `the note would open with a properties block the server cannot keep: ${SINGLE_VALUE_MESSAGE}`,
      causeIsBlockRefusal: true,
    })
  })

  it("writes a body that opens with --- lines below a kept block without refusing", () => {
    expect(
      joinNoteKeepingBlock({
        textBeforeBody: "---\na: 1\n---\n",
        body: "---\ntitle: [unclosed\n---\n",
      }),
    ).toBe("---\na: 1\n---\n---\ntitle: [unclosed\n---\n")
  })
})

// ── findJoinedBodyStartLine ──────────────────────────────────────

describe("findJoinedBodyStartLine", () => {
  it.each([
    { label: "no block", note: "body\n", bodyStartLine: 0 },
    { label: "an empty block", note: "---\n---\nbody\n", bodyStartLine: 2 },
    {
      label: "a commented block",
      note: "---\n# note\ntags: [a, b]\n---\nbody\n",
      bodyStartLine: 4,
    },
    {
      label: "a block ending in blank lines",
      note: "---\ntext: |+\n  A\n\n\n---\nbody\n",
      bodyStartLine: 6,
    },
    { label: "a CRLF block", note: "---\r\na: 1\r\n---\r\nbody\r\n", bodyStartLine: 3 },
    {
      label: "a carriage return inside a block line",
      note: "---\na: x\r\r\nb: 1\n---\nbody\n",
      bodyStartLine: 4,
    },
    { label: "a ---- closer", note: "---\na: 1\n----\nbody\n", bodyStartLine: 3 },
    { label: "a closer at the end of the note", note: "---\na: 1\n---", bodyStartLine: 3 },
    { label: "a lone CR after the closer", note: "---\na: 1\n---\rbody\n", bodyStartLine: 3 },
  ])("finds the joined body's first line below $label", ({ note, bodyStartLine }) => {
    const { textBeforeBody } = splitNoteKeepingBlock(note)

    expect(findJoinedBodyStartLine(textBeforeBody)).toBe(bodyStartLine)
    // The count is the physical line joinNoteKeepingBlock writes the body on
    const joined = joinNoteKeepingBlock({ textBeforeBody, body: "sentinel\n" })
    expect(joined.split("\n")[bodyStartLine]).toBe("sentinel")
  })
})

// ── mergeFrontmatter ─────────────────────────────────────────────

describe("mergeFrontmatter", () => {
  it("adds new keys and overwrites matching ones", () => {
    expect(mergeFrontmatter({ title: "old", type: "note" }, { title: "new" })).toEqual({
      title: "new",
      type: "note",
    })
  })

  it("removes keys explicitly set to null in updates", () => {
    expect(mergeFrontmatter({ title: "old", draft: true }, { draft: null })).toEqual({
      title: "old",
    })
  })

  it("preserves nulls already present in existing frontmatter", () => {
    expect(mergeFrontmatter({ due: null }, { title: "x" })).toEqual({
      due: null,
      title: "x",
    })
  })
})

describe("linear duplicate-key checking", () => {
  const snapshot = (note: string): unknown => {
    const strictReading = (read: (source: string) => unknown): unknown => {
      try {
        return { value: read(note) }
      } catch (error) {
        if (!(error instanceof UnsupportedPropertiesBlockError)) throw error
        return { error: { kind: error.kind, message: error.message } }
      }
    }
    const tolerant = parseNoteSkippingUnreadableBlock(note)
    return {
      strict: strictReading(parseNote),
      tolerant: {
        data: tolerant.data,
        content: tolerant.content,
        error: tolerant.unreadableBlockError
          ? {
              kind: tolerant.unreadableBlockError.kind,
              message: tolerant.unreadableBlockError.message,
            }
          : null,
      },
    }
  }

  it.each([
    { label: "unique keys", fixture: "yaml-unique" },
    { label: "late duplicates", fixture: "yaml-duplicate" },
  ])(
    "bounds 100,000 $label with a parent watchdog and exact semantic checks",
    ({ fixture }) => {
      expect(readParserComplexityReport(fixture)).toEqual({
        fixture,
        node: process.version,
        sizes: [25_000, 50_000, 100_000],
        mediansMs: [expect.any(Number), expect.any(Number), expect.any(Number)],
        semantics: "exact",
      })
    },
    35_000,
  )

  it.each([
    {
      label: "malformed flow",
      yaml: "{a: 1, a: [unclosed}",
      reason:
        "at line 2, column 20: Flow sequence in block collection must be sufficiently indented and end with a ]",
    },
    {
      label: "unclosed quote",
      yaml: 'a: 1\na: "unclosed',
      reason: 'at line 3, column 13: Missing closing "quote',
    },
    {
      label: "tab indentation",
      yaml: "a: 1\na:\n\tb: 2",
      reason: "at line 4, column 1: Tabs are not allowed as indentation",
    },
    {
      label: "missing value",
      yaml: "a: 1\na: 2\nb",
      reason: "at line 4, column 1: Implicit map keys need to be followed by map values",
    },
  ])(
    "refuses mixed duplicate and $label errors with the syntax-first message",
    ({ yaml, reason }) => {
      const error = {
        kind: "invalid-yaml",
        message: `properties block is not valid YAML ${reason}`,
      }
      expect(snapshot(`---\n${yaml}\n---\nbody`)).toEqual({
        strict: { error },
        tolerant: { data: {}, content: "body", error },
      })
    },
  )

  it.each(
    [
      { label: "ordinary", yaml: "a: 1\na: 2", line: 3, column: 1 },
      { label: "quoted", yaml: 'a: 1\n"a": 2', line: 3, column: 1 },
      { label: "tagged", yaml: "a: 1\n!!str a: 2", line: 3, column: 7 },
      { label: "anchored", yaml: "a: 1\n&key a: 2", line: 3, column: 6 },
      { label: "explicit empty", yaml: "?\n: a\n?\n: b", line: 5, column: 1 },
      {
        label: "nested before root",
        yaml: "x: 1\nouter:\n  a: 1\n  a: 2\nx: 2",
        line: 5,
        column: 3,
      },
      { label: "block before value", yaml: "a: 1\na: {b: 1, b: 2}", line: 3, column: 1 },
      {
        label: "duplicate pair with a nested block duplicate",
        yaml: "a: 1\na:\n  b: 1\n  b: 2",
        line: 3,
        column: 1,
      },
      { label: "flow after value", yaml: "{a: 1, a: {b: 1, b: 2}}", line: 2, column: 18 },
      { label: "collection key first", yaml: "? {a: 1, a: 2}\n: value", line: 2, column: 10 },
      { label: "numeric equivalents", yaml: "1: first\n1.0: second", line: 3, column: 1 },
      { label: "null equivalents", yaml: "null: first\n~: second", line: 3, column: 1 },
      { label: "boolean equivalents", yaml: "true: first\nTrue: second", line: 3, column: 1 },
      { label: "default merge keys", yaml: "<<: first\n<<: second", line: 3, column: 1 },
      { label: "duplicate before alias conversion", yaml: "a: 1\na: *absent", line: 3, column: 1 },
      { label: "duplicate before shape", yaml: "- {a: 1, a: 2}", line: 2, column: 10 },
    ].flatMap((testCase) => [
      { ...testCase, newline: "LF", separator: "\n" },
      { ...testCase, newline: "CRLF", separator: "\r\n" },
    ]),
  )("keeps the exact $label refusal with $newline", ({ yaml, line, column, separator }) => {
    const note = `---\n${yaml}\n---\nbody`.replaceAll("\n", separator)
    const error = {
      kind: "invalid-yaml",
      message: `properties block is not valid YAML at line ${line}, column ${column}: Map keys must be unique`,
    }
    expect(snapshot(note)).toEqual({
      strict: { error },
      tolerant: { data: {}, content: "body", error },
    })
  })

  it("retains distinct numeric/string, NaN, alias-node and collection-node keys", () => {
    const note =
      '---\n1: numeric\n"1": string\n.nan: first\n.nan: second\nsource: &key value\n*key : first alias\n*key : second alias\n? [a, b]\n: first collection\n? [a, b]\n: second collection\n---\nbody'
    expect(parseNote(note)).toEqual({
      data: {
        "1": "string",
        NaN: "second",
        source: "value",
        value: "second alias",
        "[ a, b ]": "second collection",
      },
      content: "body",
    })
  })

  it.each([
    { label: "LF", separator: "\n", offset: 9 },
    { label: "CRLF", separator: "\r\n", offset: 13 },
  ])("retains the native explicit-empty-key offset with $label", ({ separator, offset }) => {
    const note = ["---", "?", ": a", "?", ": b", "---", "body"].join(separator)
    const thrown = catchThrown(() => parseNote(note))

    if (!(thrown instanceof UnsupportedPropertiesBlockError))
      throw new Error("missing properties refusal")
    const { cause } = thrown

    if (!(cause instanceof Error) || !("pos" in cause))
      throw new Error("missing YAML error position")
    expect(cause.pos).toEqual([offset, offset + 1])
  })

  it("matches the native duplicate checker on 10,000 bounded fixed-seed documents", async () => {
    const nativeYaml = await vi.importActual<typeof import("yaml")>("yaml")
    const nativeParseDocument = nativeYaml.parseDocument
    // Seed 0x739afb02; each map has at most 12 pairs, and nesting is at most three maps.
    let seed = 0x739afb02
    const random = (bound: number): number => {
      seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0
      return (seed >>> 8) % bound
    }
    const spellings = [
      "a",
      '"a"',
      "b",
      "null",
      "~",
      "true",
      "True",
      "1",
      "1.0",
      '"1"',
      ".nan",
      "!!str a",
      "&key a",
    ]
    const warning = vi.spyOn(process, "emitWarning").mockImplementation(() => undefined)
    try {
      for (let i = 0; i < 10_000; i++) {
        const pairs = Array.from(
          { length: 1 + random(12) },
          () => `${spellings[random(spellings.length)]}: ${random(10)}`,
        )
        // Keep anchors unique while retaining tagged and anchored key positions.
        const anchoredPairs = pairs.map((pair, index) => pair.replace("&key ", `&key${index} `))
        const block = anchoredPairs.join("\n")
        const flow = `{${anchoredPairs.join(", ")}}`
        const templates = [
          block,
          flow,
          `outer:\n  ${block.replaceAll("\n", "\n  ")}\nx: 1\nx: 2`,
          `{x: 1, outer: ${flow}, x: 2}`,
          `outer: 1\nouter:\n  ${block.replaceAll("\n", "\n  ")}`,
          `{outer: 1, outer: ${flow}}`,
          `? ${flow}\n: value`,
          `?\n: a\n?\n: b`,
          `source: &source value\n*source : 1\n*source : 2`,
          `? [a, b]\n: first\n? [a, b]\n: second`,
        ]
        const yaml = templates[random(templates.length)] ?? ""
        const note = `---\n${yaml}\n---\nbody`.replaceAll("\n", random(2) ? "\r\n" : "\n")
        const { blockText } = splitPropertiesBlock(note)
        const nativeErrors = nativeParseDocument(blockText ?? "").errors
        expect(
          nativeErrors.filter((error) => error.code !== "DUPLICATE_KEY"),
          note,
        ).toEqual([])
        const actual = snapshot(note)
        vi.mocked(parseDocument).mockImplementation((source, options) =>
          nativeParseDocument(source, { ...options, uniqueKeys: true }),
        )
        try {
          expect(actual, note).toEqual(snapshot(note))
        } finally {
          vi.mocked(parseDocument).mockRestore()
          // Parser call histories retain entire documents; the differential needs only this case.
          vi.clearAllMocks()
        }
      }
    } finally {
      warning.mockRestore()
    }
    // 10,000 documents take about 10 s on a laptop and over 30 s on a loaded CI runner.
  }, 120_000)
})
