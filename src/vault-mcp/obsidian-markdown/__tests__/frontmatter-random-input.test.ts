import * as fc from "fast-check"
import { describe, expect, it } from "vitest"
import { parseNote, stringifyNote } from "../frontmatter.js"
import { fixedRuns, markdownLines } from "./helpers/random-markdown.js"
import { noteProperties } from "./helpers/random-properties.js"

describe("stringifyNote on random properties", () => {
  it("writes a note that reads back as the same properties and body", async () => {
    await fc.assert(
      fc.property(noteProperties, markdownLines, (properties, bodyLines) => {
        const body = `${bodyLines.join("\n")}\n`

        expect(parseNote(stringifyNote(body, properties))).toEqual({
          data: properties,
          content: body,
        })
      }),
      fixedRuns(300),
    )
  })
})
