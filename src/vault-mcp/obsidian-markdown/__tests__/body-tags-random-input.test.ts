import * as fc from "fast-check"
import { describe, expect, it } from "vitest"
import { applyTextEdits } from "../../../utils/apply-text-edits.js"
import { locateBodyTags, parseBodyTags } from "../body-tags.js"
import { fixedRuns } from "./helpers/property-test-settings.js"
import { lineBreak, markdownLines } from "./helpers/random-markdown.js"

describe("locateBodyTags on random Markdown", () => {
  it("gives places where a new name replaces the tag and nothing else", async () => {
    // Counted because a run whose notes held no tags would check nothing
    let locatedTagCount = 0

    await fc.assert(
      fc.property(markdownLines, lineBreak, (lines, lineEnding) => {
        // The random lines alone rarely hold a tag. The lines in between keep
        // their own text, because a code fence or a comment opens only on a line
        // that ends where its marker does.
        const taggedLines = lines.map((line, lineIndex) => {
          return lineIndex % 2 === 0 ? line : `${line} #tag`
        })
        const body = taggedLines.join(lineEnding)
        const tags = locateBodyTags(body)
        locatedTagCount += tags.length

        const textAtPlaces = tags.map(({ name, nameStart }) => {
          return body.slice(nameStart - 1, nameStart + name.length)
        })
        expect(textAtPlaces).toEqual(tags.map(({ name }) => `#${name}`))

        const newNames = tags.map((_tag, tagIndex) => `new${tagIndex}`)
        const edits = tags.map(({ name, nameStart }, tagIndex) => {
          return { start: nameStart, end: nameStart + name.length, replacement: `new${tagIndex}` }
        })
        expect(parseBodyTags(applyTextEdits(body, edits))).toEqual(newNames)
      }),
      fixedRuns(1_000),
    )

    expect(locatedTagCount).toBeGreaterThan(1_000)
  })
})
