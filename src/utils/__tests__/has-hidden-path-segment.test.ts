import { describe, expect, it } from "vitest"

import { hasHiddenPathSegment, isHiddenName } from "../has-hidden-path-segment.js"

describe("hasHiddenPathSegment", () => {
  it.each([
    [".obsidian/app.json", true],
    ["notes/.trash/x.md", true],
    [".hidden.md", true],
    [".obsidian", true],
    ["a/.b/c", true],
    ["notes/plan.md", false],
    ["a.b/c.md", false],
    ["dir./file", false],
    ["", false],
  ])("returns %s → %s", (relativePath, expected) => {
    expect(hasHiddenPathSegment(relativePath)).toBe(expected)
  })

  it("treats a segment whose first visible character is a dot as hidden", () => {
    const relativePath = `notes/${String.fromCodePoint(0xfeff)}.probe/new.md`

    expect(hasHiddenPathSegment(relativePath)).toBe(true)
  })
})

describe("isHiddenName", () => {
  it("treats a plain dot name as hidden", () => {
    expect(isHiddenName(".obsidian")).toBe(true)
  })

  it("treats a name whose first visible character is a dot as hidden", () => {
    const names = [`${String.fromCodePoint(0xfeff)}.probe`, `${String.fromCodePoint(0x200d)}.probe`]

    expect(names.map(isHiddenName)).toEqual([true, true])
  })

  it("treats a name whose first visible character is not a dot as visible", () => {
    expect(isHiddenName(`a${String.fromCodePoint(0x200d)}.md`)).toBe(false)
  })

  it("treats an empty name as visible", () => {
    expect(isHiddenName("")).toBe(false)
  })
})
