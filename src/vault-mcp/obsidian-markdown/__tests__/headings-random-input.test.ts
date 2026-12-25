import * as fc from "fast-check"
import { describe, expect, it } from "vitest"
import { parseHeadings } from "../headings.js"
import { fixedRuns, markdownLines } from "./helpers/random-markdown.js"

describe("parseHeadings on random Markdown", () => {
  it("gives every heading a section inside the note, in order, and never throws", async () => {
    await fc.assert(
      fc.property(markdownLines, (lines) => {
        const headings = parseHeadings(lines)

        for (const [headingIndex, heading] of headings.entries()) {
          const previousBodyStart = headings[headingIndex - 1]?.bodyStartLine ?? 0

          expect(heading.startLine).toBeGreaterThanOrEqual(previousBodyStart)
          expect(heading.bodyStartLine).toBeGreaterThan(heading.startLine)
          expect(heading.bodyEndLine).toBeGreaterThanOrEqual(heading.bodyStartLine)
          expect(heading.bodyEndLine).toBeLessThanOrEqual(lines.length)
        }
      }),
      fixedRuns(1_000),
    )
  })
})
