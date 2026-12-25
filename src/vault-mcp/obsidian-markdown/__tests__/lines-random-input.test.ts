import * as fc from "fast-check"
import { describe, expect, it } from "vitest"
import { classifyLines, findLineKinds, splitIntoLines } from "../lines.js"
import { fixedRuns, lineBreak, markdownLines } from "./helpers/random-markdown.js"

describe("findLineKinds on random Markdown", () => {
  it("gives every line one kind and never throws", async () => {
    await fc.assert(
      fc.property(markdownLines, (lines) => {
        expect(findLineKinds(lines)).toHaveLength(lines.length)
      }),
      fixedRuns(1_000),
    )
  })
})

describe("classifyLines on random Markdown", () => {
  it("keeps every character of the note and never throws", async () => {
    await fc.assert(
      fc.property(markdownLines, lineBreak, (lines, noteLineBreak) => {
        const content = lines.join(noteLineBreak)
        const classifiedLines = [...classifyLines(content)]

        expect(classifiedLines.map(({ text }) => text).join("\n")).toBe(content)
      }),
      fixedRuns(1_000),
    )
  })
})

describe("splitIntoLines on random Markdown", () => {
  it("gives the same lines whichever line break the note was saved with", async () => {
    await fc.assert(
      fc.property(markdownLines, lineBreak, (lines, noteLineBreak) => {
        // Splitting an empty note gives one empty line
        const expectedLines = lines.length === 0 ? [""] : lines

        expect(splitIntoLines(lines.join(noteLineBreak))).toEqual(expectedLines)
      }),
      fixedRuns(1_000),
    )
  })
})
