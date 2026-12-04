import { describe, expect, it } from "vitest"
import {
  normalizeFolderSetting,
  toForwardSlashes,
  toCanonicalVaultPath,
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

describe("normalizeFolderSetting", () => {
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
    expect(normalizeFolderSetting(setting)).toBe(expected)
  })
})
