import { describe, it, expect } from "vitest"
import { caseFoldPath, foldPathAsAnyDevice } from "../case-fold-path.js"
import {
  assertLinearGrowth,
  measureCpuMedians,
  TIMING_FLOOR_MS,
} from "../../vault-mcp/obsidian-markdown/__tests__/helpers/linear-timing.js"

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

describe("caseFoldPath", () => {
  it("folds ASCII case", () => {
    expect(caseFoldPath("About Me/Notes.md")).toBe("about me/notes.md")
  })

  it("returns an already-folded path unchanged", () => {
    expect(caseFoldPath("about me/notes.md")).toBe("about me/notes.md")
  })

  it("folds final and medial sigma to the same key", () => {
    expect([caseFoldPath("λόγος.md"), caseFoldPath("λόγοσ.md")]).toEqual(["λόγοσ.md", "λόγοσ.md"])
  })

  it("folds sharp s and ss to the same key", () => {
    expect([caseFoldPath("Straße.md"), caseFoldPath("strasse.md")]).toEqual([
      "strasse.md",
      "strasse.md",
    ])
  })

  it("folds capital sharp s to the same key as ss", () => {
    // U+1E9E lowers to "ß" on the first map and reaches "ss" only on the
    // second, so a single map would keep this spelling apart from the others.
    // The escape pins U+1E9E, which looks like "ß" when typed as a literal.
    expect(caseFoldPath("Stra\u1E9Ee.md")).toBe("strasse.md")
  })

  it("folds a vowel's marks to one key whatever order they were typed in", () => {
    // Composed first, "ᾳ̣" (alpha with iota subscript, then a dot below) and
    // "α̣ι" (alpha, dot below, iota) fold to two keys, because the case map
    // turns the subscript into an iota in one order and not the other. A
    // case-insensitive filesystem opens both spellings as one name. Both
    // literals are already in NFC, so an editor saving in NFC keeps them.
    const subscriptFirst = "ᾳ̣ Arch/plan.md"
    const dotFirst = "α̣ι Arch/plan.md"
    expect([caseFoldPath(subscriptFirst), caseFoldPath(dotFirst)]).toEqual([
      "α̣ι arch/plan.md",
      "α̣ι arch/plan.md",
    ])
  })

  it("folds every code point to a fixed point", () => {
    const unstable = []

    for (let codePoint = 0; codePoint <= 0x10ffff; codePoint += 1) {
      if (codePoint >= 0xd800 && codePoint <= 0xdfff) continue
      const folded = caseFoldPath(String.fromCodePoint(codePoint))

      if (caseFoldPath(folded) !== folded) unstable.push(codePoint.toString(16))
    }
    expect(unstable).toEqual([])
  })

  it("folds decomposed and precomposed accents to one composed key", () => {
    // Escapes pin the normalization forms — plain literals can both be saved
    // in NFC by the editor, which would make this pass without normalizing.
    const decomposed = "Cafe\u0301.md"
    const precomposed = "Caf\u00e9.md"
    expect([caseFoldPath(decomposed), caseFoldPath(precomposed)]).toEqual([
      "caf\u00e9.md",
      "caf\u00e9.md",
    ])
  })
})
