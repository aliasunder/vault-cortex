import { describe, expect, it } from "vitest"
import { applyTextEdits } from "../apply-text-edits.js"

describe("applyTextEdits", () => {
  it("returns the text itself when there are no edits", () => {
    expect(applyTextEdits("one two", [])).toBe("one two")
  })

  it("applies edits given out of order at their offsets in the original text", () => {
    const edits = [
      { start: 8, end: 13, replacement: "3" },
      { start: 0, end: 3, replacement: "first" },
    ]

    expect(applyTextEdits("one two three four", edits)).toBe("first two 3 four")
  })

  it("inserts where an edit covers no characters and deletes where it has no replacement", () => {
    const edits = [
      { start: 3, end: 3, replacement: "!" },
      { start: 3, end: 7, replacement: "" },
    ]

    expect(applyTextEdits("one two", edits)).toBe("one!")
  })
})
