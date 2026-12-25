/** Random Markdown for the property tests, built from the pieces of syntax the
 *  parsers look for. Random characters alone almost never form a code fence, a
 *  comment or a heading, so they would test little. */

import * as fc from "fast-check"

/** The settings of every property test. The fixed seed gives each run the same
 *  inputs, so a pull request fails only when it changes what they lead to. To
 *  search for new failures, change the seed or raise a test's run count locally. */
export const fixedRuns = (numRuns: number): { seed: number; numRuns: number } => {
  return { seed: 12_252_026, numRuns }
}

/** Generous, because the time is not what a property test checks. A property that
 *  writes files takes about a second, and longer on a busy machine. */
export const DISK_PROPERTY_TIMEOUT_MS = 30_000

const WORDS = ["alpha", "beta", "x", "7", "café", "日本", "👩‍💻"] as const

const INLINE_PIECES = [
  ...WORDS,
  " ",
  "  ",
  "\t",
  "%%",
  "%",
  "`",
  "```",
  "~~~",
  "$$",
  "#",
  "#tag",
  "##",
  "**",
  "**2026-01-02**:",
  "- ",
  "- [ ] ",
  "> ",
  "[[Note]]",
  "[[Note|alias]]",
  "![[image.png]]",
  "[text](Note.md)",
  "note ^id",
  "[",
  "]",
  "(",
  ")",
  "|",
  "\\",
  "<!--",
  "-->",
  "<div>",
] as const

/** Text for part of one line, with no line break in it. */
export const inlineText = fc
  .array(fc.oneof({ weight: 5, arbitrary: fc.constantFrom(...INLINE_PIECES) }, fc.string()), {
    maxLength: 5,
  })
  .map((pieces) => pieces.join("").replaceAll(/[\r\n]/g, ""))

/** One to four plain words, which no parser reads as syntax. */
export const plainWords = fc
  .array(fc.constantFrom(...WORDS), { minLength: 1, maxLength: 4 })
  .map((words) => words.join(" "))

/** What can stand before a line's own text: indentation, quotes and list markers. */
const LINE_PREFIXES = [
  "",
  "",
  "",
  " ",
  "  ",
  "   ",
  "    ",
  "\t",
  "> ",
  ">",
  "> > ",
  "- ",
  "  - ",
  "* ",
  "1. ",
  "- [ ] ",
  "  - [x] ",
  "> - [ ] ",
] as const

/** Text that opens, closes or underlines a block when it stands alone on a line. */
const BLOCK_MARKERS = [
  "",
  "```",
  "````",
  "```ts",
  "~~~",
  "%%",
  "%% note",
  "%% note %%",
  "note %%",
  "$$",
  "---",
  "===",
  "***",
  "- - -",
  "=",
  "-",
  "#",
  "# Title",
  "## Section",
  "### Part ###",
  "> [!note] Title",
  "%% kanban:settings",
  "**Complete**",
] as const

const prefixedLine = (text: fc.Arbitrary<string>): fc.Arbitrary<string> => {
  return fc.tuple(fc.constantFrom(...LINE_PREFIXES), text).map((parts) => parts.join(""))
}

/** One line of a note, without its line break. */
const markdownLine = fc.oneof(
  { weight: 3, arbitrary: prefixedLine(fc.constantFrom(...BLOCK_MARKERS)) },
  { weight: 2, arbitrary: prefixedLine(inlineText) },
  { weight: 1, arbitrary: plainWords },
)

/** One line of a note whose `%%`, if it has one, starts the line. A `%%` further
 *  in belongs to the quote or list item around it, so a list item written above
 *  the line changes which lines that comment holds. */
export const lineWithTopLevelComment = markdownLine.filter((line) => {
  return !line.includes("%%") || line.startsWith("%%")
})

/** The lines of a note's body. */
export const markdownLines = fc.array(markdownLine, { maxLength: 30 })

/** The line break a note was saved with. */
export const lineBreak = fc.constantFrom("\n", "\r\n")
