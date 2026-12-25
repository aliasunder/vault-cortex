import * as fc from "fast-check"
import { describe, expect, it } from "vitest"
import { parseNote, stringifyNote } from "../frontmatter.js"
import { fixedRuns } from "./helpers/property-test-settings.js"
import { markdownLines } from "./helpers/random-markdown.js"
import { noteProperties } from "./helpers/random-properties.js"

describe("stringifyNote on random properties", () => {
  it("writes a note that reads back as the same properties and body", async () => {
    await fc.assert(
      fc.property(noteProperties, markdownLines, (properties, bodyLines) => {
        const body = `${bodyLines.join("\n")}\n`

        const readBack = parseNote(stringifyNote(body, properties))

        expect(readBack).toEqual({ data: properties, content: body })
        // toEqual ignores the order of an object's keys
        expect(Object.keys(readBack.data)).toEqual(Object.keys(properties))
      }),
      fixedRuns(300),
    )
  })
})
