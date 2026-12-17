import { describe, it } from "vitest"
import { parseObsidianMarkdown } from "../obsidian-remark-parser.js"
import { assertLinearGrowth, measureCpuMedians, TIMING_FLOOR_MS } from "./helpers/linear-timing.js"

/** An unclosed code fence holding `length` dashes. The parser reads it fast, so
 *  it costs little unless an earlier block copies the rest of the note. An em
 *  dash takes two bytes a character, which doubles the cost of a copy. */
const createLongTail = (length: number): string => `\`\`\`\n${"—".repeat(length)}`

describe("parseObsidianMarkdown growth", () => {
  it.each([
    {
      label: "a long table with a long block after it",
      sizes: [1_500, 9_000],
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
