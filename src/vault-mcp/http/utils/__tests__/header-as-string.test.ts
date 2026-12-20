import { describe, expect, it } from "vitest"
import { headerAsString } from "../header-as-string.js"

describe("headerAsString", () => {
  it.each([
    { label: "a single value as it is", value: "session-1", expected: "session-1" },
    {
      label: "the first of repeated values",
      value: ["session-1", "session-2"],
      expected: "session-1",
    },
    { label: "undefined for an absent header", value: undefined, expected: undefined },
    { label: "undefined for an empty list", value: [], expected: undefined },
  ])("returns $label", ({ value, expected }) => {
    expect(headerAsString(value)).toBe(expected)
  })
})
