import * as fc from "fast-check"
import { describe, expect, it } from "vitest"
import { parseHeadings } from "../headings.js"
import { fixedRuns } from "./helpers/property-test-settings.js"
import { markdownLines } from "./helpers/random-markdown.js"

describe("parseHeadings on random Markdown", () => {
  it("gives every heading a section inside the note, in order, and never throws", async () => {
    const headingCounts = new Set<number>()

    await fc.assert(
      fc.property(markdownLines, (lines) => {
        const headings = parseHeadings(lines)
        headingCounts.add(Math.min(headings.length, 2))

        for (const [headingIndex, heading] of headings.entries()) {
          const previousBodyStart = headings[headingIndex - 1]?.bodyStartLine ?? 0

          expect(heading.startLine).toBeGreaterThanOrEqual(previousBodyStart)
          expect(heading.bodyStartLine).toBeGreaterThan(heading.startLine)
          expect(heading.bodyEndLine).toBeGreaterThanOrEqual(heading.bodyStartLine)
          expect(heading.bodyEndLine).toBeLessThanOrEqual(lines.length)

          const closingHeading = headings.slice(headingIndex + 1).find(({ level }) => {
            return level <= heading.level
          })

          if (closingHeading) expect(heading.bodyEndLine).toBe(closingHeading.startLine)
        }
      }),
      fixedRuns(1_000),
    )

    // Some notes held no heading, some one, and some several
    expect(headingCounts).toEqual(new Set([0, 1, 2]))
  })
})
