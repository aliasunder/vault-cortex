import { describe, expect, it } from "vitest"
import { toPlainSpaces } from "../plain-spaces.js"

describe("toPlainSpaces", () => {
  it.each([
    { label: "a no-break space", input: "Journal\u00A0Log", expected: "Journal Log" },
    { label: "a narrow no-break space", input: "Journal\u202FLog", expected: "Journal Log" },
    { label: "every no-break space", input: "\u00A0A\u202FB\u00A0", expected: " A B " },
    { label: "a name with none", input: "Journal Log", expected: "Journal Log" },
  ])("turns $label into plain spaces", ({ input, expected }) => {
    expect(toPlainSpaces(input)).toBe(expected)
  })

  it("leaves other space characters as they are", () => {
    expect(toPlainSpaces("Journal\u2007Log\tB")).toBe("Journal\u2007Log\tB")
  })
})
