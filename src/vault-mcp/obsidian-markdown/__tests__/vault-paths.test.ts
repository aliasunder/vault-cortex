import { describe, expect, it } from "vitest"
import {
  foldPathAsAnyDevice,
  hasHiddenPathSegment,
  isHiddenName,
  normalizePathSetting,
  toCanonicalVaultPath,
  toForwardSlashes,
  toPlainSpaces,
} from "../vault-paths.js"
import { assertLinearGrowth, measureCpuMedians, TIMING_FLOOR_MS } from "./helpers/linear-timing.js"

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

describe("foldPathAsAnyDevice", () => {
  // The letter-case and accent pairs are what macOS did on APFS: one name of the
  // pair was written and the other one opened. The rest are escaped, because the
  // two names of a pair look the same.
  it.each([
    { label: "ASCII letter case", first: "Findings.md", second: "findings.md" },
    { label: "sharp s and ss", first: "Maße.md", second: "Masse.md" },
    { label: "a ligature and its letters", first: "ﬁnal.md", second: "final.md" },
    { label: "final and medial sigma", first: "Οδος.md", second: "ΟΔΟΣ.md" },
    { label: "long s and s", first: "ſpec.md", second: "spec.md" },
    // Escapes, because an editor can save both literals in NFC
    { label: "composed and decomposed accents", first: "Caf\u00e9.md", second: "Cafe\u0301.md" },
    { label: "a no-break space and a plain one", first: "a\u00A0b.md", second: "a b.md" },
    { label: "a narrow no-break space and a plain one", first: "a\u202Fb.md", second: "a b.md" },
    { label: "a zero-width space and nothing", first: "a\u200Bb.md", second: "ab.md" },
    { label: "a soft hyphen and nothing", first: "a\u00ADb.md", second: "ab.md" },
    { label: "a byte order mark and nothing", first: "\uFEFFab.md", second: "ab.md" },
    {
      label: "a symbol with and without the emoji selector",
      first: "\u2764\uFE0F.md",
      second: "\u2764.md",
    },
    { label: "a dot at the end and none", first: "Acme Inc.", second: "Acme Inc" },
    {
      label: "spaces and dots at the end and none",
      first: "Board.canvas. . ",
      second: "Board.canvas",
    },
    {
      label: "a folder with and without a dot at its end",
      first: "Acme./a.md",
      second: "Acme/a.md",
    },
    {
      label: "a folder with and without a space at its end",
      first: "Work /a.md",
      second: "Work/a.md",
    },
    {
      label: "a folder with and without a no-break space at its end",
      first: "Work\u00A0/a.md",
      second: "Work/a.md",
    },
    {
      label: "a dot and an invisible character at the end and none",
      first: "Acme Inc.\u200B",
      second: "Acme Inc",
    },
    {
      label: "names that differ in several ways at once",
      first: "DAILY\u00A0NOTES. /Pl\u200Ban.md",
      second: "Daily Notes/plan.md",
    },
  ])("folds $label to one name", ({ first, second }) => {
    expect(foldPathAsAnyDevice(first)).toBe(foldPathAsAnyDevice(second))
  })

  it.each([
    { label: "dotless i and i", first: "Sınır.md", second: "Sinir.md" },
    { label: "dotted capital I and i", first: "İzmir.md", second: "izmir.md" },
    { label: "different names", first: "Plan.md", second: "Plans.md" },
    { label: "a space and none", first: "a b.md", second: "ab.md" },
    { label: "one space and two", first: "a b.md", second: "a  b.md" },
    { label: "a dot in the middle and none", first: "v1.2.md", second: "v12.md" },
    { label: "a dot at the start and none", first: ".a", second: "a" },
    { label: "a space before the extension and none", first: "a .md", second: "a.md" },
    { label: "two emoji", first: "\u{1F4C1}.md", second: "\u{1F4C2}.md" },
    { label: "a folder separator and none", first: "a./b", second: "a.b" },
  ])("keeps $label apart", ({ first, second }) => {
    expect(foldPathAsAnyDevice(first)).not.toBe(foldPathAsAnyDevice(second))
  })

  it("folds the letters around a dotless i", () => {
    expect(foldPathAsAnyDevice("SıNıR.md")).toBe("sınır.md")
  })

  it("keeps every folder separator", () => {
    expect(foldPathAsAnyDevice("/Vault/Acme Inc./04 - Work /Plan.md")).toBe(
      "/vault/acme inc/04 - work/plan.md",
    )
  })

  it("takes linear time on one long run of dots inside a name", () => {
    const sizes = [20_000, 80_000]
    const medians = measureCpuMedians({
      sizes,
      prepareRun: (size) => {
        const path = `${".".repeat(size)}a.md`
        return () => {
          foldPathAsAnyDevice(path)
        }
      },
    })

    assertLinearGrowth({
      label: "folding a long run of dots",
      sizes,
      medians,
      floorMs: TIMING_FLOOR_MS,
    })
  })
})
