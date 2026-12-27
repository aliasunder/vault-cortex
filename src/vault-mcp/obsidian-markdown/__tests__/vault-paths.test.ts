import { describe, expect, it } from "vitest"
import {
  hasHiddenPathSegment,
  isHiddenName,
  normalizePathSetting,
  toCanonicalVaultPath,
  toForwardSlashes,
  toPlainSpaces,
} from "../vault-paths.js"

describe("toForwardSlashes", () => {
  it("turns every backslash into a forward slash and leaves the rest as written", () => {
    expect(toForwardSlashes("Area\\Journal\\./x.md")).toBe("Area/Journal/./x.md")
  })
})

describe("toCanonicalVaultPath", () => {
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
    { label: "a trailing slash", input: "Journal/", expected: "Journal/" },
  ])("spells $label as $expected", ({ input, expected }) => {
    expect(toCanonicalVaultPath(input)).toBe(expected)
  })
})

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

describe("normalizePathSetting", () => {
  it.each([
    { label: "Obsidian's vault-root setting", setting: "/", expected: "" },
    { label: "a setting that collapses to .", setting: "./", expected: "" },
    { label: "leading and trailing slashes", setting: "/Journal/", expected: "Journal" },
    {
      label: "runs of either slash",
      setting: "Area\\\\Journal//Log",
      expected: "Area/Journal/Log",
    },
    { label: "a /./ segment", setting: "Area/./Journal", expected: "Area/Journal" },
    { label: "a .. that a folder cancels", setting: "Area/../Journal", expected: "Journal" },
    { label: "a .. with no folder to cancel", setting: "../Journal", expected: "../Journal" },
    { label: "a leading slash before ..", setting: "/../Journal", expected: "../Journal" },
    { label: "no-break spaces", setting: "Daily\u00A0Notes\u202FLog", expected: "Daily Notes Log" },
    { label: "a decomposed letter", setting: "Cafe\u0301", expected: "Caf\u00E9" },
  ])("normalizes $label", ({ setting, expected }) => {
    expect(normalizePathSetting(setting)).toBe(expected)
  })

  it("leaves a setting longer than any path as written", () => {
    // Each "e" and accent would become one "é", and each "x/.." would go
    const accents = "e\u0301".repeat(1_366)
    const dotSegments = "x/../".repeat(820)

    expect(Buffer.byteLength(accents)).toBe(4_098)
    expect(normalizePathSetting(accents)).toBe(accents)
    expect(normalizePathSetting(accents.slice(0, -2))).toBe("\u00e9".repeat(1_365))
    expect(normalizePathSetting(dotSegments)).toBe(dotSegments)
  })
})

describe("hasHiddenPathSegment", () => {
  it.each([
    { label: "a hidden top folder", relativePath: ".obsidian/app.json", expected: true },
    { label: "a hidden inner folder", relativePath: "notes/.trash/x.md", expected: true },
    { label: "a hidden file", relativePath: ".hidden.md", expected: true },
    { label: "a hidden path of one name", relativePath: ".obsidian", expected: true },
    { label: "a hidden middle segment", relativePath: "a/.b/c", expected: true },
    { label: "a visible path", relativePath: "notes/plan.md", expected: false },
    { label: "a dot inside a folder name", relativePath: "a.b/c.md", expected: false },
    { label: "a dot ending a folder name", relativePath: "dir./file", expected: false },
    { label: "an empty path", relativePath: "", expected: false },
  ])("returns $expected for $label", ({ relativePath, expected }) => {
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
