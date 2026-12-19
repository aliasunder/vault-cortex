import { describe, expect, it } from "vitest"
import { parseObsidianMarkdown } from "../obsidian-remark-parser.js"
import type { ParsedNode } from "../remark-parse-types.js"
import { assertLinearGrowth, measureCpuMedians, TIMING_FLOOR_MS } from "./helpers/linear-timing.js"

/** An unclosed code fence holding `length` dashes. The parser reads it fast, so
 *  it costs little unless an earlier block copies the rest of the note. An em
 *  dash takes two bytes a character, which doubles the cost of a copy. */
const createLongTail = (length: number): string => `\`\`\`\n${"—".repeat(length)}`

/** The tag nodes in the tree, in document order. */
const findTags = (node: ParsedNode): ParsedNode[] => {
  if (node.type === "tag") return [node]

  return (node.children ?? []).flatMap(findTags)
}

describe("parseObsidianMarkdown positions", () => {
  it.each([
    { label: "an inline footnote", body: "ab ^[x #t] c", start: { line: 1, column: 8, offset: 7 } },
    { label: "an inline comment", body: "ab %%x #t%% c", start: { line: 1, column: 8, offset: 7 } },
    { label: "a comment block", body: "%%\nx #t\n%%", start: { line: 2, column: 3, offset: 5 } },
    {
      label: "a comment block's opening line",
      body: "%%x #t\n%%",
      start: { line: 1, column: 5, offset: 4 },
    },
  ])("gives a tag inside $label its place in the note", ({ body, start }) => {
    const tags = findTags(parseObsidianMarkdown(body))

    expect(tags.map((tag) => ({ value: tag.value, start: tag.position?.start }))).toEqual([
      { value: "t", start },
    ])
  })
})

describe("parseObsidianMarkdown tables", () => {
  it.each([
    {
      label: "a row without the header's leading pipe",
      body: "| h | i |\n|---|---|\n| a | b |\nc | d",
    },
    {
      label: "a row with a leading pipe the header lacks",
      body: "h | i\n---|---\na | b\n| c | d |",
    },
    {
      label: "a row whose only pipe is its first character",
      body: "| h | i |\n|---|---|\n| a | b |\n|c",
    },
  ])("ends a table at $label", ({ body }) => {
    const blocks = parseObsidianMarkdown(body).children ?? []

    expect(
      blocks.map((block) => ({ type: block.type, startLine: block.position?.start.line })),
    ).toEqual([
      { type: "table", startLine: 1 },
      { type: "paragraph", startLine: 4 },
    ])
  })

  it.each([
    { label: "only the alignment row starts with a pipe", body: "h | i\n|---|---|\n| a | b |" },
    { label: "only the header row starts with a pipe", body: "| h | i |\n---|---\na | b" },
  ])("reads no table when $label", ({ body }) => {
    const blocks = parseObsidianMarkdown(body).children ?? []

    expect(blocks.map((block) => block.type)).toEqual(["paragraph"])
  })
})

describe("parseObsidianMarkdown footnote definitions", () => {
  it.each([
    {
      label: "ends a definition at an unindented line after a blank one",
      body: "[^1]: a\n\nb\n\n    #t",
      expectedBlocks: [
        // The line feed after a definition's last line belongs to it, so it
        // ends at the start of the next line
        { type: "footnoteDefinition", startLine: 1, endLine: 3 },
        { type: "paragraph", startLine: 3, endLine: 3 },
        { type: "code", startLine: 5, endLine: 5 },
      ],
    },
    {
      label: "keeps an unindented line right after indented content that follows a blank line",
      body: "[^1]: a\n\n    b\nc",
      expectedBlocks: [{ type: "footnoteDefinition", startLine: 1, endLine: 4 }],
    },
    {
      label: "ends a definition at an unindented table",
      body: "[^1]: a\n| h | i |\n|---|---|",
      expectedBlocks: [
        { type: "footnoteDefinition", startLine: 1, endLine: 2 },
        { type: "table", startLine: 2, endLine: 3 },
      ],
    },
  ])("$label", ({ body, expectedBlocks }) => {
    const blocks = parseObsidianMarkdown(body).children ?? []

    expect(
      blocks.map((block) => ({
        type: block.type,
        startLine: block.position?.start.line,
        endLine: block.position?.end.line,
      })),
    ).toEqual(expectedBlocks)
  })
})

/** More lines than one call can take as arguments. */
const LINES_PAST_ARGUMENT_LIMIT = 200_000

describe("parseObsidianMarkdown on very long blocks", () => {
  it.each([
    {
      label: "a footnote definition whose content continues after a very long blank run",
      body: `[^1]: a${"\n".repeat(LINES_PAST_ARGUMENT_LIMIT)}    #t`,
      blockType: "footnoteDefinition",
    },
    {
      label: "a list item with a very long code block",
      body: `- \`\`\`\n${"  x\n".repeat(LINES_PAST_ARGUMENT_LIMIT)}  \`\`\`\n  #t`,
      blockType: "list",
    },
  ])("reads the tag at the end of $label", ({ body, blockType }) => {
    const tree = parseObsidianMarkdown(body)

    expect(tree.children?.map((block) => block.type)).toEqual([blockType])
    expect(findTags(tree).map((tag) => tag.value)).toEqual(["t"])
  })
})

describe("parseObsidianMarkdown growth", () => {
  it.each([
    {
      label: "a long table with a long block after it",
      sizes: [2_000, 8_000],
      createBody: (rows: number) => {
        return `| h | i |\n|---|---|\n${"| a | b |\n".repeat(rows)}\n${createLongTail(rows * 50)}`
      },
    },
    {
      label: "many small lists with a long block after them",
      sizes: [600, 3_600],
      createBody: (lists: number) => {
        return `${"- a\n- b\n\ntext\n\n".repeat(lists)}${createLongTail(lists * 120)}`
      },
    },
    {
      label: "one long flat list",
      sizes: [8_000, 32_000],
      createBody: (items: number) => "-\n".repeat(items),
    },
    {
      // The lines are thematic breaks, which hold no inline text, because
      // remark decodes each text node of a long item in time that grows with
      // the lines after it
      label: "one list item with many continuation lines",
      sizes: [8_000, 32_000],
      createBody: (lines: number) => `- a\n${"  ___\n".repeat(lines)}`,
    },
    {
      label: "many paragraphs with no pipe",
      sizes: [2_500, 10_000],
      createBody: (paragraphs: number) => "text\n\n".repeat(paragraphs),
    },
  ])(
    "reads $label in time that grows with the note",
    ({ label, sizes, createBody }) => {
      const medians = measureCpuMedians({
        sizes,
        prepareRun: (size) => {
          const body = createBody(size)
          return () => {
            parseObsidianMarkdown(body)
          }
        },
      })

      assertLinearGrowth({ label, sizes, medians, floorMs: TIMING_FLOOR_MS })
    },
    60_000,
  )
})
