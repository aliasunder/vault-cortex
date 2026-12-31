import { describe, expect, it } from "vitest"
import { toPlainSpaces } from "../to-plain-spaces.js"

describe("toPlainSpaces", () => {
  it.each([
    { label: "a no-break space", input: "Journal\u00A0Log", expected: "Journal Log" },
    { label: "a narrow no-break space", input: "Journal\u202FLog", expected: "Journal Log" },
    { label: "every no-break space", input: "\u00A0A\u202FB\u00A0", expected: " A B " },
  ])("turns $label into plain spaces", ({ input, expected }) => {
    expect(toPlainSpaces(input)).toBe(expected)
  })

  it("leaves a name without no-break spaces as it is", () => {
    expect(toPlainSpaces("Journal Log")).toBe("Journal Log")
  })

  it("leaves other space characters as they are", () => {
    expect(toPlainSpaces("Journal\u2007Log\tB")).toBe("Journal\u2007Log\tB")
  })
})
