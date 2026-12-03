import { describe, expect, it } from "vitest"
import { toForwardSlashes, toNormalizedPosixPath } from "../to-normalized-posix-path.js"

describe("toForwardSlashes", () => {
  it("turns every backslash into a forward slash and leaves the rest as written", () => {
    expect(toForwardSlashes("Area\\Journal\\./x.md")).toBe("Area/Journal/./x.md")
  })
})

describe("toNormalizedPosixPath", () => {
  it.each([
    { label: "a backslash separator", input: "Area\\Journal", expected: "Area/Journal" },
    { label: "a leading ./", input: "./About Me", expected: "About Me" },
    { label: "repeated slashes", input: "Area//Journal", expected: "Area/Journal" },
    { label: "a /./ segment", input: "Area/./Journal", expected: "Area/Journal" },
    { label: "a trailing /.", input: "Journal/.", expected: "Journal" },
    { label: "a .. segment inside the path", input: "Area/../Journal", expected: "Journal" },
    { label: "a .. that leaves the start", input: "Area/../../x", expected: "../x" },
    { label: "an absolute path", input: "/etc/x", expected: "/etc/x" },
    { label: "an empty path", input: "", expected: "." },
  ])("spells $label one way", ({ input, expected }) => {
    expect(toNormalizedPosixPath(input)).toBe(expected)
  })
})
