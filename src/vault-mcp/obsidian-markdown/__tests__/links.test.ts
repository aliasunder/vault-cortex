import { describe, it, expect } from "vitest"
import { execFileSync } from "node:child_process"
import { links } from "../links.js"
import {
  measureWorkerHeapGrowth,
  readNumberDetail,
} from "../../../__tests__/helpers/measure-worker-heap.js"
import { classifyLines } from "../lines.js"
import {
  assertPathWithinMaxLength,
  PathTooLongError,
} from "../../../utils/assert-path-within-max-length.js"
import {
  assertLinearGrowth,
  CHILD_DEADLINE_MS,
  CHILD_TEST_TIMEOUT_MS,
  LINEAR_GROWTH_ALLOWANCE,
  TIMING_FLOOR_MS,
} from "./helpers/linear-timing.js"
import {
  createLinkTextDocuments,
  createLinkTokenDocuments,
  createScannerDocuments,
  findExcludedConstruct,
  findExcludedLinkTextConstruct,
  holdsNestedLink,
  maskLikeExtraction,
  referenceLinks,
  referenceMarkdownLinks,
  scannerCorpora,
  referenceWikilinks,
} from "./helpers/link-scanner-corpus.js"
import { linkResolverOracle } from "./helpers/link-resolver-oracle.js"

// ── matchLinksInLine ─────────────────────────────────────────────

describe("matchLinksInLine", () => {
  it("skips links in inline code and returns each match's text as written", () => {
    expect(links.matchLinksInLine("`[[A]]` [`x`](b.md) [[D]]")).toEqual([
      { text: "[`x`](b.md)", start: 8, end: 19, kind: "markdown" },
      { text: "[[D]]", start: 20, end: 25, kind: "wikilink" },
    ])
  })

  // Obsidian 1.15.1 reads ``[[a `]]` b]]`` as the link ``[[a `]]``.
  it("ends a wikilink at a `]]` inside a code span the link opened", () => {
    expect(links.matchLinksInLine("[[a `]]` b]]")).toEqual([
      { text: "[[a `]]", start: 0, end: 7, kind: "wikilink" },
    ])
  })

  // Obsidian 1.15.1 reads ``[[a#h `]]` c]]`` as ``[[a#h `]]`` and
  // ``[[a|x `]]` c]]`` as ``[[a|x `]]``.
  it("ends a wikilink at a `]]` inside a code span in its heading or alias", () => {
    expect(links.matchLinksInLine("[[a#h `]]` c]] [[a|x `]]` c]]")).toEqual([
      { text: "[[a#h `]]", start: 0, end: 9, kind: "wikilink" },
      { text: "[[a|x `]]", start: 15, end: 24, kind: "wikilink" },
    ])
  })

  it("ends a wikilink at its own `]]` when a `|` or `#` inside a code span ends its target", () => {
    expect(links.matchLinksInLine("[[a `|` b]] [[c `#h` d]]")).toEqual([
      { text: "[[a `|` b]]", start: 0, end: 11, kind: "wikilink" },
      { text: "[[c `#h` d]]", start: 12, end: 24, kind: "wikilink" },
    ])
  })

  it("returns no wikilink inside a markdown link's title, and keeps one outside it", () => {
    const line = '[[A]] [x](b.md "[[C]]")'

    expect(links.matchLinksInLine(line)).toEqual([
      { text: "[[A]]", start: 0, end: 5, kind: "wikilink" },
      { text: '[x](b.md "[[C]]")', start: 6, end: 23, kind: "markdown" },
    ])
  })

  it.each([{ variant: "wiki" }, { variant: "markdown" }, { variant: "templater" }])(
    "bounds repeated failing $variant openers in an externally killed child",
    ({ variant }) => {
      const fixturePath = new URL("./helpers/link-scanner-adversary.ts", import.meta.url)
      // The parent deadline interrupts synchronous parser stalls, including legacy regex regressions.
      const output = execFileSync(
        process.execPath,
        ["--expose-gc", "--import", "tsx", fixturePath.pathname, variant],
        {
          encoding: "utf8",
          timeout: 30_000,
          killSignal: "SIGKILL",
        },
      )
      const result = JSON.parse(output)

      expect(result.variant).toBe(variant)
      expect(
        result.measurements.map((measurement: { bytes: number }) => measurement.bytes),
      ).toEqual(variant === "markdown" ? [20_016, 40_016, 80_016] : [20_009, 40_009, 80_009])
      assertLinearGrowth({
        label: variant,
        sizes: result.measurements.map((measurement: { bytes: number }) => measurement.bytes),
        medians: result.measurements.map((measurement: { median: number }) => measurement.median),
        floorMs: TIMING_FLOOR_MS,
      })
    },
    35_000,
  )

  // The child builds each family at 20,000, 40,000 and 80,000 characters and
  // checks its exact output.
  it.each([
    { family: "unclosed bare parentheses" },
    { family: "unclosed angle brackets" },
    { family: "unclosed double-quoted titles" },
    { family: "unclosed single-quoted titles" },
    { family: "unclosed parenthesized titles" },
    { family: "whitespace and no-break spaces after one shared `](`" },
    { family: "bare destinations sharing one whitespace run" },
    { family: "parenthesized titles sharing one closer and whitespace run" },
    { family: "angle destinations sharing one closer and whitespace run" },
    { family: "backslash runs before parentheses" },
    { family: "nested URL openers" },
    { family: "nested heading openers" },
    { family: "openers before one long rejected destination" },
    { family: "openers before one closer after an even backslash run" },
    { family: "image openers without a closer" },
    { family: "links around images that never close" },
    { family: "wikilink openers before a lone bracket" },
    { family: "wikilink openers with one closing bracket" },
    { family: "outer angle links failing after an inner link's title" },
  ])(
    "scans a line with $family in linear time in an externally killed child",
    ({ family }) => {
      const fixturePath = new URL("./helpers/link-scanner-adversary.ts", import.meta.url)
      const output = execFileSync(
        process.execPath,
        ["--expose-gc", "--import", "tsx", fixturePath.pathname, family],
        {
          encoding: "utf8",
          timeout: CHILD_DEADLINE_MS,
          killSignal: "SIGKILL",
        },
      )
      const result = JSON.parse(output)

      expect(result.variant).toBe(family)
      assertLinearGrowth({
        label: family,
        sizes: result.measurements.map((measurement: { bytes: number }) => measurement.bytes),
        medians: result.measurements.map((measurement: { median: number }) => measurement.median),
        floorMs: TIMING_FLOOR_MS,
      })
    },
    CHILD_TEST_TIMEOUT_MS,
  )

  // Neither alphabet holds a `(`, so no markdown link forms in these documents.
  it.each(scannerCorpora.slice(0, 2))(
    "finds every wikilink the reference pattern finds, with its offsets, in 10,000 $label documents",
    ({ alphabet }) => {
      for (const document of createScannerDocuments(alphabet, 10_000)) {
        const expected = referenceWikilinks({ text: document, maskedText: document })
        expect(links.matchLinksInLine(document)).toEqual(
          expected.map(({ start, end, kind }) => {
            return { text: document.slice(start, end), start, end, kind }
          }),
        )
        const bodyLines = classifyLines(document).filter(({ inCode }) => !inCode)
        const expectedTargets = new Set(
          bodyLines.flatMap(({ text }) => {
            const maskedText = maskLikeExtraction(text)
            return referenceWikilinks({ text, maskedText }).map(({ target }) => target)
          }),
        )
        expect(links.extractFromBody(document)).toEqual([...expectedTargets])
      }
    },
  )

  it("finds a wikilink with its offsets and kind", () => {
    expect(links.matchLinksInLine("see [[Note A]] end")).toEqual([
      { text: "[[Note A]]", start: 4, end: 14, kind: "wikilink" },
    ])
  })

  it("finds a markdown link with its offsets and kind", () => {
    expect(links.matchLinksInLine("see [x](a/b.md) end")).toEqual([
      { text: "[x](a/b.md)", start: 4, end: 15, kind: "markdown" },
    ])
  })

  it("finds an image and the link around it, the image first", () => {
    expect(links.matchLinksInLine("see [![a](b.png)](c.md) end")).toEqual([
      { text: "![a](b.png)", start: 5, end: 16, kind: "markdown" },
      { text: "[![a](b.png)](c.md)", start: 4, end: 23, kind: "markdown" },
    ])
  })

  it("starts an image whose alt text holds a wikilink at its embed marker", () => {
    expect(links.matchLinksInLine("![a [[w]] b](c%.png)")).toEqual([
      { text: "[[w]]", start: 4, end: 9, kind: "wikilink" },
      { text: "![a [[w]] b](c%.png)", start: 0, end: 20, kind: "markdown" },
    ])
  })

  it("finds both link kinds in one line", () => {
    expect(links.matchLinksInLine("[[A]] and [x](b.md)")).toEqual([
      { text: "[[A]]", start: 0, end: 5, kind: "wikilink" },
      { text: "[x](b.md)", start: 10, end: 19, kind: "markdown" },
    ])
  })

  it("returns an empty array when the line has no links", () => {
    expect(links.matchLinksInLine("just plain text")).toEqual([])
  })

  it("does not match scheme-prefixed or anchor targets even when they end in .md", () => {
    // .md targets so the scheme/anchor guard — not the .md filter — excludes them.
    expect(links.matchLinksInLine("[g](https://x.com/g.md) [m](mailto:m@x.md) [a](#a.md)")).toEqual(
      [],
    )
  })

  it("finds a markdown asset embed with kind markdown, offsets including the embed marker", () => {
    expect(links.matchLinksInLine("see ![alt](image.png) end")).toEqual([
      { text: "![alt](image.png)", start: 4, end: 21, kind: "markdown" },
    ])
  })

  it("starts a markdown link after an escaped embed marker at its bracket", () => {
    expect(links.matchLinksInLine("see \\![alt](image.png) end")).toEqual([
      { text: "[alt](image.png)", start: 6, end: 22, kind: "markdown" },
    ])
  })
})

// ── matchWikilinks ───────────────────────────────────────────────

describe("matchWikilinks", () => {
  it("finds each wikilink with its offsets, an embed's from its marker", () => {
    expect(links.matchWikilinks("see [[A]] and ![[b.png|x]]")).toEqual([
      { text: "[[A]]", start: 4, end: 9, kind: "wikilink" },
      { text: "![[b.png|x]]", start: 14, end: 26, kind: "wikilink" },
    ])
  })

  it("finds the wikilink after a `[[` that opens none", () => {
    expect(links.matchWikilinks("[[a and [[b]]")).toEqual([
      { text: "[[b]]", start: 8, end: 13, kind: "wikilink" },
    ])
  })

  it("leaves out wikilinks that name no file and finds the one after them", () => {
    expect(links.matchWikilinks("[[ ]] [[#h]] [[b]]")).toEqual([
      { text: "[[b]]", start: 13, end: 18, kind: "wikilink" },
    ])
  })
})

// ── splitWikilink ────────────────────────────────────────────────

describe("splitWikilink", () => {
  const scenarios = [
    {
      name: "splits a bare wikilink",
      input: "[[A]]",
      expected: { embed: "", storedTarget: "A", heading: "", alias: "" },
    },
    {
      name: "splits a wikilink with an alias",
      input: "[[A|x]]",
      expected: { embed: "", storedTarget: "A", heading: "", alias: "|x" },
    },
    {
      name: "splits a wikilink with a heading",
      input: "[[A#h]]",
      expected: { embed: "", storedTarget: "A", heading: "#h", alias: "" },
    },
    {
      name: "splits a wikilink with a heading and an alias",
      input: "[[A#h|x]]",
      expected: { embed: "", storedTarget: "A", heading: "#h", alias: "|x" },
    },
    {
      name: "preserves the embed marker",
      input: "![[A]]",
      expected: { embed: "!", storedTarget: "A", heading: "", alias: "" },
    },
    {
      name: "strips the escaped pipe backslash and shifts it into the alias",
      input: "[[sessions/log-a\\|log-a]]",
      expected: {
        embed: "",
        storedTarget: "sessions/log-a",
        heading: "",
        alias: "\\|log-a",
      },
    },
    {
      name: "strips the escaped pipe backslash from a nested path",
      input: "[[Projects/Foo\\|display]]",
      expected: {
        embed: "",
        storedTarget: "Projects/Foo",
        heading: "",
        alias: "\\|display",
      },
    },
    {
      name: "strips the escaped pipe backslash from an embedded wikilink",
      input: "![[Photo\\|thumbnail]]",
      expected: {
        embed: "!",
        storedTarget: "Photo",
        heading: "",
        alias: "\\|thumbnail",
      },
    },
    {
      name: "strips a trailing backslash even when there is no alias",
      input: "[[path\\]]",
      expected: { embed: "", storedTarget: "path", heading: "", alias: "\\" },
    },
    {
      name: "moves a backslash and the spaces after it into the alias",
      input: "[[a\\ |b]]",
      expected: { embed: "", storedTarget: "a", heading: "", alias: "\\ |b" },
    },
    {
      name: "moves a trailing backslash into the heading when one follows",
      input: "[[a\\#h|x]]",
      expected: { embed: "", storedTarget: "a", heading: "\\#h", alias: "|x" },
    },
    {
      name: "leaves the spaces at the end of a target out of its stored target",
      input: "[[a |b]]",
      expected: { embed: "", storedTarget: "a", heading: "", alias: "|b" },
    },
    {
      name: "keeps a lone `]` in each part",
      input: "[[a `]` b#h `]` c|x `]` d]]",
      expected: { embed: "", storedTarget: "a `]` b", heading: "#h `]` c", alias: "|x `]` d" },
    },
    {
      name: "keeps `#` and `|` after the first `|` in the alias",
      input: "[[a|x#y|z]]",
      expected: { embed: "", storedTarget: "a", heading: "", alias: "|x#y|z" },
    },
    {
      name: "splits a wikilink whose target is a lone `]`",
      input: "[[]]]",
      expected: { embed: "", storedTarget: "]", heading: "", alias: "" },
    },
    {
      name: "splits a link whose alias is empty",
      input: "[[a#h `|]]",
      expected: { embed: "", storedTarget: "a", heading: "#h `", alias: "|" },
    },
  ]

  it.each(scenarios)("$name", ({ input, expected }) => {
    expect(links.splitWikilink(input)).toEqual(expected)
  })

  it.each([
    { label: "an unclosed link", input: "[[A" },
    { label: "text before the opener", input: "x[[A]]" },
    { label: "a `]]` before the closing pair", input: "[[a]]b]]" },
    { label: "a `]` just before the closing pair", input: "[[a]]]" },
    { label: "an empty target before a heading", input: "[[#h]]" },
    { label: "an empty target before an alias", input: "[[|x]]" },
    { label: "an escape alone before an alias", input: "[[\\|x]]" },
    { label: "a blank target", input: "[[ ]]" },
    { label: "a second `[[` before the closing pair", input: "[[a[[b]]" },
  ])("returns null for $label", ({ input }) => {
    expect(links.splitWikilink(input)).toBeNull()
  })

  // Past about 8,390,000 characters, where a pattern that tests each `]` with
  // a lookahead runs out of V8's regex stack.
  const LONG_PART = "a".repeat(8_400_000)

  it.each([
    {
      label: "target",
      input: `[[${LONG_PART}]]`,
      expected: { embed: "", storedTarget: LONG_PART, heading: "", alias: "" },
    },
    {
      label: "heading",
      input: `[[a#${LONG_PART}]]`,
      expected: { embed: "", storedTarget: "a", heading: `#${LONG_PART}`, alias: "" },
    },
    {
      label: "alias",
      input: `[[a|${LONG_PART}]]`,
      expected: { embed: "", storedTarget: "a", heading: "", alias: `|${LONG_PART}` },
    },
  ])("splits a link whose $label holds 8,400,000 characters", ({ input, expected }) => {
    expect(links.splitWikilink(input)).toEqual(expected)
  })
})

// ── splitMarkdownLink ────────────────────────────────────────────

describe("splitMarkdownLink", () => {
  // As many "./" steps as a pattern that reads them all runs out of V8's regex
  // stack on.
  it("reads a link that holds a colon after 8,400,000 steps", () => {
    const target = `${"./".repeat(8_400_000)}a:b.md`

    expect(links.splitMarkdownLink(`[x](${target})`)?.storedTarget === target).toBe(true)
  })

  const scenarios = [
    {
      name: "splits a plain markdown link, capturing the .md extension",
      input: "[t](a/b.md)",
      expected: {
        prefix: "[t](",
        writtenTarget: "a/b.md",
        storedTarget: "a/b.md",
        heading: "",
        suffix: ")",
        destinationForm: "bare",
      },
    },
    {
      name: "splits a markdown link with a heading",
      input: "[t](a/b.md#sec)",
      expected: {
        prefix: "[t](",
        writtenTarget: "a/b.md",
        storedTarget: "a/b.md",
        heading: "#sec",
        suffix: ")",
        destinationForm: "bare",
      },
    },
    {
      name: "decodes a percent-encoded path and keeps the raw target",
      input: "[t](My%20Note.md)",
      expected: {
        prefix: "[t](",
        writtenTarget: "My%20Note.md",
        storedTarget: "My Note.md",
        heading: "",
        suffix: ")",
        destinationForm: "bare",
      },
    },
    {
      name: "captures a non-.md asset extension",
      input: "[alt](assets/photo.png)",
      expected: {
        prefix: "[alt](",
        writtenTarget: "assets/photo.png",
        storedTarget: "assets/photo.png",
        heading: "",
        suffix: ")",
        destinationForm: "bare",
      },
    },
    {
      name: "parses an extensionless target with an empty extension",
      input: "[t](Extensionless%20Note)",
      expected: {
        prefix: "[t](",
        writtenTarget: "Extensionless%20Note",
        storedTarget: "Extensionless Note",
        heading: "",
        suffix: ")",
        destinationForm: "bare",
      },
    },
    {
      name: "does not read a dot in a folder name as the extension",
      input: "[t](dir.v2/note)",
      expected: {
        prefix: "[t](",
        writtenTarget: "dir.v2/note",
        storedTarget: "dir.v2/note",
        heading: "",
        suffix: ")",
        destinationForm: "bare",
      },
    },
    {
      name: "splits at the last dot of a multi-dot target",
      input: "[t](archive.tar.gz)",
      expected: {
        prefix: "[t](",
        writtenTarget: "archive.tar.gz",
        storedTarget: "archive.tar.gz",
        heading: "",
        suffix: ")",
        destinationForm: "bare",
      },
    },
    {
      name: "recognizes an extension hidden behind a percent-encoded dot",
      input: "[alt](photo%2Epng)",
      expected: {
        prefix: "[alt](",
        writtenTarget: "photo%2Epng",
        storedTarget: "photo.png",
        heading: "",
        suffix: ")",
        destinationForm: "bare",
      },
    },
    {
      name: "decodes percent-encoding inside the extension",
      input: "[alt](photo.p%6Eg)",
      expected: {
        prefix: "[alt](",
        writtenTarget: "photo.p%6Eg",
        storedTarget: "photo.png",
        heading: "",
        suffix: ")",
        destinationForm: "bare",
      },
    },
    {
      name: "keeps an angle destination's brackets, spaces and title outside the target",
      input: '[t]( < My Note.md > "tip" )',
      expected: {
        prefix: "[t]( < ",
        writtenTarget: "My Note.md",
        storedTarget: "My Note.md",
        heading: "",
        suffix: ' > "tip" )',
        destinationForm: "angle",
      },
    },
    {
      name: "keeps an angle destination's heading as written",
      input: "[t](<My Note.md#Head ing>)",
      expected: {
        prefix: "[t](<",
        writtenTarget: "My Note.md",
        storedTarget: "My Note.md",
        heading: "#Head ing",
        suffix: ">)",
        destinationForm: "angle",
      },
    },
    {
      name: "keeps parentheses and escapes in a bare target as written",
      input: "[t](a\\(b\\)c.md 'tip')",
      expected: {
        prefix: "[t](",
        writtenTarget: "a\\(b\\)c.md",
        storedTarget: "a(b)c.md",
        heading: "",
        suffix: " 'tip')",
        destinationForm: "bare",
      },
    },
    {
      name: "starts the heading at the character reference that makes its #",
      input: "[t](Old&num;Heading)",
      expected: {
        prefix: "[t](",
        writtenTarget: "Old",
        storedTarget: "Old",
        heading: "&num;Heading",
        suffix: ")",
        destinationForm: "bare",
      },
    },
    {
      name: "starts the heading at the escape pair that makes its #",
      input: "[t](Old\\#Heading)",
      expected: {
        prefix: "[t](",
        writtenTarget: "Old",
        storedTarget: "Old",
        heading: "\\#Heading",
        suffix: ")",
        destinationForm: "bare",
      },
    },
    {
      name: "keeps a character reference before the heading inside the written target",
      input: "[t](A&amp;B.md#h)",
      expected: {
        prefix: "[t](",
        writtenTarget: "A&amp;B.md",
        storedTarget: "A&B.md",
        heading: "#h",
        suffix: ")",
        destinationForm: "bare",
      },
    },
    {
      name: "keeps escape pairs and references before the heading inside the written target",
      input: "[t](a\\_b&amp;c\\_d.md#h)",
      expected: {
        prefix: "[t](",
        writtenTarget: "a\\_b&amp;c\\_d.md",
        storedTarget: "a_b&c_d.md",
        heading: "#h",
        suffix: ")",
        destinationForm: "bare",
      },
    },
  ]

  it.each(scenarios)("$name", ({ input, expected }) => {
    expect(links.splitMarkdownLink(input)).toEqual(expected)
  })

  it("returns null for malformed link text (missing closing paren)", () => {
    expect(links.splitMarkdownLink("[t](path.md")).toBeNull()
  })

  it("returns null for a link that does not cover the whole text", () => {
    expect(links.splitMarkdownLink("[t](a.md) tail")).toBeNull()
  })

  it("returns null for a link whose destination names no note or file", () => {
    expect(links.splitMarkdownLink("[t](https://example.com/a.md)")).toBeNull()
  })

  it("returns null for a destination with a malformed percent escape", () => {
    expect(links.splitMarkdownLink("[t](100%zzcomplete.md)")).toBeNull()
  })

  it("splits an embed with a malformed percent escape, its marker in the prefix", () => {
    expect(links.splitMarkdownLink("![n](100%.md)")).toEqual({
      prefix: "![n](",
      writtenTarget: "100%.md",
      storedTarget: "100%.md",
      heading: "",
      suffix: ")",
      destinationForm: "bare",
    })
  })
})

// ── extractFromBody ──────────────────────────────────────────────

describe("extractFromBody", () => {
  it("extracts basic wikilinks", () => {
    const targets = links.extractFromBody("See [[Note A]] and [[Note B]].")
    expect(targets).toEqual(["Note A", "Note B"])
  })

  it("extracts wikilinks with display text", () => {
    const targets = links.extractFromBody("See [[Note A|my note]].")
    expect(targets).toEqual(["Note A"])
  })

  it("extracts wikilinks with heading anchors", () => {
    const targets = links.extractFromBody("See [[Note A#Section One]].")
    expect(targets).toEqual(["Note A"])
  })

  it("extracts wikilinks with heading and display text", () => {
    const targets = links.extractFromBody("See [[Note A#Section|display]].")
    expect(targets).toEqual(["Note A"])
  })

  it("extracts wikilinks with folder paths", () => {
    const targets = links.extractFromBody("See [[Projects/vault-cortex]].")
    expect(targets).toEqual(["Projects/vault-cortex"])
  })

  it("extracts embeds as links", () => {
    const targets = links.extractFromBody("![[Embedded Note]]")
    expect(targets).toEqual(["Embedded Note"])
  })

  it("extracts markdown internal links with the target as written", () => {
    const targets = links.extractFromBody("[click here](Projects/plan.md)")
    expect(targets).toEqual(["Projects/plan.md"])
  })

  it("excludes a scheme-prefixed URL even when it ends in .md", () => {
    // .md target so the https:// guard — not the .md filter — is what excludes it;
    // the [[Internal]] link proves extraction still happens.
    const targets = links.extractFromBody("[Google](https://google.com/page.md) and [[Internal]]")
    expect(targets).toEqual(["Internal"])
  })

  it("excludes a mailto target even when it ends in .md", () => {
    // .md target so the mailto: guard — not the .md filter — is what excludes it.
    const targets = links.extractFromBody("[email](mailto:hi@example.md) and [[Reach Out]]")
    expect(targets).toEqual(["Reach Out"])
  })

  it("excludes same-page anchors", () => {
    const targets = links.extractFromBody("[section](#heading) — see [[Details]]")
    expect(targets).toEqual(["Details"])
  })

  it("deduplicates repeated targets", () => {
    const targets = links.extractFromBody("[[Note A]] and again [[Note A]]")
    expect(targets).toEqual(["Note A"])
  })

  it("skips links inside fenced code blocks", () => {
    const content = [
      "before [[Real Link]]",
      "```",
      "[[Fake Link]]",
      "```",
      "after [[Another Real Link]]",
    ].join("\n")
    const targets = links.extractFromBody(content)
    expect(targets).toEqual(["Real Link", "Another Real Link"])
  })

  it("skips links inside tilde fenced blocks", () => {
    const content = ["[[Before]]", "~~~", "[[Fake]]", "~~~", "[[After]]"].join("\n")
    const targets = links.extractFromBody(content)
    expect(targets).toEqual(["Before", "After"])
  })

  it("handles nested fences correctly", () => {
    const content = ["````", "```", "[[Inside Nested]]", "```", "````", "[[Outside]]"].join("\n")
    const targets = links.extractFromBody(content)
    expect(targets).toEqual(["Outside"])
  })

  it("returns empty for content with no links", () => {
    expect(links.extractFromBody("Just plain text.")).toEqual([])
  })

  it("skips wikilinks inside inline code spans", () => {
    const targets = links.extractFromBody("See [[Live Note]] but not the `[[Code Note]]` example.")
    expect(targets).toEqual(["Live Note"])
  })

  it("skips markdown links inside inline code spans", () => {
    const targets = links.extractFromBody("Real [link](real.md) but `[code](code.md)` is inert.")
    expect(targets).toEqual(["real.md"])
  })

  it("skips links inside indented fences (CommonMark §4.5)", () => {
    const content = ["- list item:", "  ```", "  [[Fake Link]]", "  ```", "[[Real Link]]"].join(
      "\n",
    )
    const targets = links.extractFromBody(content)
    expect(targets).toEqual(["Real Link"])
  })

  it("skips wikilink-like patterns inside Templater expressions", () => {
    const content = "[[Real Link]] and <% tp.file.include('[[Daily Template]]') %>"
    const targets = links.extractFromBody(content)
    expect(targets).toEqual(["Real Link"])
  })

  it("skips links inside <%+ output expressions", () => {
    const content = "[[Before]] <%+ tp.file.include('[[Template]]') %> [[After]]"
    const targets = links.extractFromBody(content)
    expect(targets).toEqual(["Before", "After"])
  })

  it("handles multiple Templater expressions on one line", () => {
    const content =
      "<% tp.file.include('[[Header]]') %> [[Real]] <% tp.file.include('[[Footer]]') %>"
    const targets = links.extractFromBody(content)
    expect(targets).toEqual(["Real"])
  })

  it("does not suppress links when <% has no closing %>", () => {
    const content = "<% unclosed expression [[Real Link]]"
    const targets = links.extractFromBody(content)
    expect(targets).toEqual(["Real Link"])
  })

  it("does not close a Templater expression with the `%` of its own opener", () => {
    const targets = links.extractFromBody("<%> [[Inside]] %> [[After]]")
    expect(targets).toEqual(["After"])
  })

  it("skips a Templater expression after an opener that a line separator leaves unclosed", () => {
    const targets = links.extractFromBody("<% [[Before]]\u2028<% [[Inside]] %> [[After]]")
    expect(targets).toEqual(["Before", "After"])
  })

  it("extracts markdown links and embeds to non-.md assets", () => {
    const targets = links.extractFromBody(
      "![photo](pics/photo.png), [doc](papers/report.pdf), and [[Caption]]",
    )
    expect(targets).toEqual(["pics/photo.png", "papers/report.pdf", "Caption"])
  })

  it("extracts extensionless markdown links, percent-decoded", () => {
    const targets = links.extractFromBody("[team notes](Some%20Note)")
    expect(targets).toEqual(["Some Note"])
  })

  it("percent-decodes markdown asset paths with folders and spaces", () => {
    const targets = links.extractFromBody("![shot](Trip%20Photos/pic%201.png)")
    expect(targets).toEqual(["Trip Photos/pic 1.png"])
  })

  it("excludes scheme-prefixed targets of any scheme, not just http and mailto", () => {
    // The control wikilink proves extraction ran — a wrong lookahead would
    // extract the scheme targets alongside it.
    const targets = links.extractFromBody(
      [
        "[o](obsidian://open?vault=v)",
        "[z](zotero://select/items/123)",
        "[f](ftp://host/file.pdf)",
        "[u](HTTPS://x.com/a.png)",
        "[[Control]]",
      ].join(" "),
    )
    expect(targets).toEqual(["Control"])
  })

  it("strips the heading anchor from a non-md markdown link", () => {
    const targets = links.extractFromBody("[docs](papers/report.pdf#page=2)")
    expect(targets).toEqual(["papers/report.pdf"])
  })

  it("drops a markdown link with a malformed percent escape, as Obsidian does", () => {
    const targets = links.extractFromBody("[done](100%zzcomplete.md) and [[Control]]")
    expect(targets).toEqual(["Control"])
  })

  it("strips the escaped pipe backslash from wikilink targets in table cells", () => {
    const content = [
      "| Link | Topic |",
      "| --- | --- |",
      "| [[sessions/log-a\\|log-a]] | First session |",
      "| [[sessions/log-b\\|log-b]] | Second session |",
    ].join("\n")
    const targets = links.extractFromBody(content)
    expect(targets).toEqual(["sessions/log-a", "sessions/log-b"])
  })

  // Obsidian 1.15.1 stores `[[Note \|Alias]]` in a table as `Note`.
  it("drops the space before an escaped pipe in a table cell", () => {
    const targets = links.extractFromBody("| [[Note \\|Alias]] | Topic |")
    expect(targets).toEqual(["Note"])
  })

  it("strips the escaped pipe backslash from aliased wikilinks outside tables", () => {
    const targets = links.extractFromBody("See [[Note A\\|display text]].")
    expect(targets).toEqual(["Note A"])
  })

  it("does not alter wikilinks that use a plain pipe alias", () => {
    const targets = links.extractFromBody("See [[Note A|display]].")
    expect(targets).toEqual(["Note A"])
  })

  it("extracts wikilinks to non-markdown assets alongside note links", () => {
    const targets = links.extractFromBody(
      "![[photo.png]] and ![[report.pdf]] and ![[song.mp3]] and [[Note A]]",
    )
    expect(targets).toEqual(["photo.png", "report.pdf", "song.mp3", "Note A"])
  })

  it("extracts embedded assets with folder paths", () => {
    const targets = links.extractFromBody("![[attachments/diagram.svg]] and [[Real Note]]")
    expect(targets).toEqual(["attachments/diagram.svg", "Real Note"])
  })

  it("keeps wikilinks to notes with dots in the name", () => {
    const targets = links.extractFromBody("[[v2.0]] and [[release-1.3]]")
    expect(targets).toEqual(["v2.0", "release-1.3"])
  })

  it("keeps wikilinks with explicit .md extension", () => {
    const targets = links.extractFromBody("[[Projects/plan.md]]")
    expect(targets).toEqual(["Projects/plan.md"])
  })
})

// ── extractFromBody against Obsidian ─────────────────────────────

/** The sorted, distinct targets of links Obsidian stored, each cut at its
 *  first `#` and trimmed, without the empty ones. */
const targetsInStoredLinks = (storedLinks: readonly string[]): string[] => {
  const targets = storedLinks.map((storedLink) => {
    const headingStart = storedLink.indexOf("#")
    const linkpath = headingStart === -1 ? storedLink : storedLink.slice(0, headingStart)
    return linkpath.trim()
  })
  return [...new Set(targets.filter((target) => target.length > 0))].toSorted()
}

describe("extractFromBody against Obsidian 1.15.1", () => {
  const REPLACEMENT_CHARACTER = String.fromCodePoint(0xfffd)

  // Splits each markdown link the rewriter finds in `input`, returning the
  // text its parts rebuild and the target its path and extension spell.
  const splitMarkdownLinksIn = (input: string) => {
    return links
      .matchLinksInLine(input)
      .filter((linkMatch) => linkMatch.kind === "markdown")
      .map(({ text }) => {
        const parts = links.splitMarkdownLink(text)
        return {
          rebuilt: parts && `${parts.prefix}${parts.writtenTarget}${parts.heading}${parts.suffix}`,
          storedTarget: parts && parts.storedTarget,
        }
      })
  }

  // Each case holds the links Obsidian 1.15.1's metadata cache stored for its
  // input, recorded by running the app's worker as a black box, and the
  // targets extraction returns: each link with its heading removed and
  // trimmed, without the heading-only ones.
  const obsidianCases = [
    // The plan's vector table.
    { input: "[x](<My Note.md>)", obsidian: ["My Note.md"], expected: ["My Note.md"] },
    { input: "[x](<New (Draft).md>)", obsidian: ["New (Draft).md"], expected: ["New (Draft).md"] },
    {
      input: "[x](<Folder/Sub Note>)",
      obsidian: ["Folder/Sub Note"],
      expected: ["Folder/Sub Note"],
    },
    { input: "[x](<MyNote.md>)", obsidian: ["MyNote.md"], expected: ["MyNote.md"] },
    { input: "[x](<My%20Note.md>)", obsidian: ["My Note.md"], expected: ["My Note.md"] },
    { input: "[x](New%20(Draft).md)", obsidian: ["New (Draft).md"], expected: ["New (Draft).md"] },
    { input: "[x](a(b)c.md)", obsidian: ["a(b)c.md"], expected: ["a(b)c.md"] },
    { input: "[x](a((b)).md)", obsidian: ["a((b)).md"], expected: ["a((b)).md"] },
    { input: "[x](a(b.md)", obsidian: [], expected: [] },
    { input: "[x](a)b).md)", obsidian: ["a"], expected: ["a"] },
    { input: "[x](a\\)b.md)", obsidian: ["a)b.md"], expected: ["a)b.md"] },
    { input: "[x](a\\(b.md)", obsidian: ["a(b.md"], expected: ["a(b.md"] },
    { input: '[x](My%20Note.md "title")', obsidian: ["My Note.md"], expected: ["My Note.md"] },
    { input: "[x](My%20Note.md 'title')", obsidian: ["My Note.md"], expected: ["My Note.md"] },
    { input: "[x](My%20Note.md (title))", obsidian: ["My Note.md"], expected: ["My Note.md"] },
    { input: "[x](<a.md> 't')", obsidian: ["a.md"], expected: ["a.md"] },
    { input: '[x](a.md "ti)tle")', obsidian: ["a.md"], expected: ["a.md"] },
    { input: '[x](a(b)c.md "t(1)")', obsidian: ["a(b)c.md"], expected: ["a(b)c.md"] },
    { input: "[x]( <My Note.md> )", obsidian: ["My Note.md"], expected: ["My Note.md"] },
    { input: "[x]( My%20Note.md )", obsidian: ["My Note.md"], expected: ["My Note.md"] },
    { input: "[x](< My Note.md >)", obsidian: ["My Note.md"], expected: ["My Note.md"] },
    { input: "[x](\t<My Note.md>\t)", obsidian: ["My Note.md"], expected: ["My Note.md"] },
    { input: "[x](a.md\t)", obsidian: ["a.md"], expected: ["a.md"] },
    { input: "[x](<a.md>  )", obsidian: ["a.md"], expected: ["a.md"] },
    {
      input: "[x](<My Note.md#Head ing>)",
      obsidian: ["My Note.md#Head ing"],
      expected: ["My Note.md"],
    },
    { input: "[x](a(b)c.md#h(1))", obsidian: ["a(b)c.md#h(1)"], expected: ["a(b)c.md"] },
    {
      input: "[a](<x y.md>) and [b](z(1).md)",
      obsidian: ["x y.md", "z(1).md"],
      expected: ["x y.md", "z(1).md"],
    },
    { input: '[x](a.md"title")', obsidian: ['a.md"title"'], expected: ['a.md"title"'] },
    { input: '[x](<a.md>"t")', obsidian: [], expected: [] },
    { input: "[x](<a.md>x)", obsidian: [], expected: [] },
    { input: "[x](a.md x)", obsidian: [], expected: [] },
    { input: '[x](a.md "t" x)', obsidian: [], expected: [] },
    { input: '[x](a.md "title)', obsidian: [], expected: [] },
    { input: "[x](<a>b.md>)", obsidian: [], expected: [] },
    { input: "[x](<a\\>b.md>)", obsidian: [], expected: [] },
    { input: "[x](<a\\>.md>)", obsidian: [], expected: [] },
    { input: "[x](<>)", obsidian: [], expected: [] },
    { input: "[x](<a.md>", obsidian: [], expected: [] },
    { input: "[x](<a.md\\>)", obsidian: ["a.md\\"], expected: ["a.md\\"] },
    { input: "[x](<a<b.md>)", obsidian: ["a<b.md"], expected: ["a<b.md"] },
    { input: "[x](<a(b.md>)", obsidian: ["a(b.md"], expected: ["a(b.md"] },
    { input: "[x](<a\tb.md>)", obsidian: ["a\tb.md"], expected: ["a\tb.md"] },
    { input: "[x](a\\ b.md)", obsidian: ["a\\ b.md"], expected: ["a\\ b.md"] },
    { input: "[x](a\\(b c.md)", obsidian: [], expected: [] },
    { input: "[x](a\\#b.md)", obsidian: ["a#b.md"], expected: ["a"] },
    { input: "[x](a\\_b.md)", obsidian: ["a_b.md"], expected: ["a_b.md"] },
    { input: "[x](a\\&b.md)", obsidian: ["a&b.md"], expected: ["a&b.md"] },
    { input: "[x](a\\\\b.md)", obsidian: ["a\\b.md"], expected: ["a\\b.md"] },
    { input: "[x](a\\b.md)", obsidian: ["a\\b.md"], expected: ["a\\b.md"] },
    { input: "[x](\\<a.md\\>)", obsidian: ["<a.md>"], expected: ["<a.md>"] },
    { input: "[x](<https://example.com>)", obsidian: [], expected: [] },
    { input: "[x](<mailto:a@b.c>)", obsidian: [], expected: [] },
    { input: "[x](<C:/x.md>)", obsidian: [], expected: [] },
    { input: "[x](https\\://example.com)", obsidian: [], expected: [] },
    { input: "[x](#Heading)", obsidian: ["#Heading"], expected: [] },
    { input: "[x](<#Heading>)", obsidian: ["#Heading"], expected: [] },
    { input: "[x](a.md#)", obsidian: ["a.md#"], expected: ["a.md"] },
    { input: "[x](<a.md#>)", obsidian: ["a.md#"], expected: ["a.md"] },
    { input: "[x](%20a.md)", obsidian: ["a.md"], expected: ["a.md"] },
    { input: "[x](a.md%20)", obsidian: ["a.md"], expected: ["a.md"] },
    { input: "[x](<%20a.md>)", obsidian: ["a.md"], expected: ["a.md"] },
    { input: "[x](a%2Fb.md)", obsidian: ["a%2Fb.md"], expected: ["a%2Fb.md"] },
    { input: "[x](a%3Fb.md)", obsidian: ["a%3Fb.md"], expected: ["a%3Fb.md"] },
    { input: "[x](a%26b.md)", obsidian: ["a%26b.md"], expected: ["a%26b.md"] },
    { input: "[x](a%23b.md)", obsidian: ["a%23b.md"], expected: ["a%23b.md"] },
    { input: "[x](a%5Cb.md)", obsidian: ["a\\b.md"], expected: ["a\\b.md"] },
    { input: "[x](<a%3Eb.md>)", obsidian: ["a>b.md"], expected: ["a>b.md"] },
    { input: "[x](<a%3Cb.md>)", obsidian: ["a<b.md"], expected: ["a<b.md"] },
    { input: "[x](a%2)", obsidian: [], expected: [] },
    { input: "[x](<a%2.md>)", obsidian: [], expected: [] },
    { input: "[x](a&amp;b.md)", obsidian: ["a&b.md"], expected: ["a&b.md"] },
    { input: "[x](a&#38;b.md)", obsidian: ["a&b.md"], expected: ["a&b.md"] },
    { input: "[x](<A &amp; B.md>)", obsidian: ["A & B.md"], expected: ["A & B.md"] },
    { input: "[x](<A & B.md>)", obsidian: ["A & B.md"], expected: ["A & B.md"] },
    { input: "[x](<A %26 B.md>)", obsidian: ["A %26 B.md"], expected: ["A %26 B.md"] },
    // Whitespace, URI, balance, used-up destination and escaped opener rows from review.
    { input: '[x](a(b "t")', obsidian: ["a(b"], expected: ["a(b"] },
    { input: "[x](a.md\u00a0)", obsidian: ["a.md"], expected: ["a.md"] },
    { input: "[x](\u00a0a.md)", obsidian: ["a.md"], expected: ["a.md"] },
    { input: "[x](<a\u00a0b.md>)", obsidian: ["a b.md"], expected: ["a b.md"] },
    { input: "[x](a.md\u3000)", obsidian: ["a.md"], expected: ["a.md"] },
    { input: "[x](<a\u2028b.md>)", obsidian: ["a\u2028b.md"], expected: ["a\u2028b.md"] },
    { input: "[x](<a\rb.md>) [y](c.md)", obsidian: ["c.md"], expected: ["c.md"] },
    { input: "[x](%68ttps://example.com)", obsidian: [], expected: [] },
    { input: "[x](< https://example.com >)", obsidian: [], expected: [] },
    { input: "[x](a/b:c.md)", obsidian: [], expected: [] },
    { input: "[x](ab%3Ac.md)", obsidian: ["ab%3Ac.md"], expected: ["ab%3Ac.md"] },
    // A link starting with `./` or `../` keeps its `:`, tested before percent-decoding and trimming.
    {
      input: "[x](../Note.md#Step%201:%20Setup)",
      obsidian: ["../Note.md#Step 1: Setup"],
      expected: ["../Note.md"],
    },
    {
      input: "[x](<../My Note.md#Step 1: Setup>)",
      obsidian: ["../My Note.md#Step 1: Setup"],
      expected: ["../My Note.md"],
    },
    { input: "[x](./a:b.md)", obsidian: ["./a:b.md"], expected: ["./a:b.md"] },
    { input: "[x](&#46;/a:b.md)", obsidian: ["./a:b.md"], expected: ["./a:b.md"] },
    { input: "[x](.\\/a:b.md)", obsidian: ["./a:b.md"], expected: ["./a:b.md"] },
    { input: "[x](%2E%2E/a:b.md)", obsidian: [], expected: [] },
    { input: "[x](< ../a:b.md>)", obsidian: [], expected: [] },
    { input: "[x](/a:b.md)", obsidian: [], expected: [] },
    { input: "[x](.../a:b.md)", obsidian: [], expected: [] },
    { input: "[a](https://x.com/[b](c.md))", obsidian: [], expected: [] },
    { input: "\\[x](a.md)", obsidian: [], expected: [] },
    { input: "\\\\[x](a.md)", obsidian: ["a.md"], expected: ["a.md"] },
    { input: "![x](img.png)", obsidian: ["img.png"], expected: ["img.png"] },
    // Character references, entity-made headings and headings that drop the link.
    { input: "[x](a&notit;b.md)", obsidian: ["a\u00acit;b.md"], expected: ["a\u00acit;b.md"] },
    { input: "[x](a&amplt;b.md)", obsidian: ["a&lt;b.md"], expected: ["a&lt;b.md"] },
    { input: "[x](a&amp;amp;b.md)", obsidian: ["a&amp;b.md"], expected: ["a&amp;b.md"] },
    { input: "[x](a&amp;#35;b.md)", obsidian: ["a&#35;b.md"], expected: ["a&"] },
    { input: "[x](a&num;Heading)", obsidian: ["a#Heading"], expected: ["a"] },
    { input: "[x](a&#35;Heading)", obsidian: ["a#Heading"], expected: ["a"] },
    { input: "[x](a&#x23;Heading)", obsidian: ["a#Heading"], expected: ["a"] },
    { input: "[x](a.md#h:1)", obsidian: [], expected: [] },
    { input: "[x](<Note.md#Step 1: Setup>)", obsidian: [], expected: [] },
    { input: "[x](a.md#h\\:x)", obsidian: [], expected: [] },
    { input: "[x](a.md#h&colon;x)", obsidian: [], expected: [] },
    { input: "![x](img.png#h:1)", obsidian: [], expected: [] },
    { input: "[x](a.md#%2)", obsidian: [], expected: [] },
    { input: "[x](a.md#%zz)", obsidian: [], expected: [] },
    { input: "[x](Budget.md#100%)", obsidian: [], expected: [] },
    { input: "[x](a.md#h%3A1)", obsidian: ["a.md#h%3A1"], expected: ["a.md"] },
    { input: "[x](Budget.md#100%25)", obsidian: ["Budget.md#100%"], expected: ["Budget.md"] },
    // A malformed escape leaves an embed undecoded instead of dropping it.
    { input: "![i](100%.png)", obsidian: ["100%.png"], expected: ["100%.png"] },
    { input: "![](<100% done.png>)", obsidian: ["100% done.png"], expected: ["100% done.png"] },
    { input: "![i](a.png#h%2)", obsidian: ["a.png#h%2"], expected: ["a.png"] },
    { input: "![i](./a%2.png)", obsidian: ["./a%2.png"], expected: ["./a%2.png"] },
    { input: '![i](<a%2.png> "t")', obsidian: ["a%2.png"], expected: ["a%2.png"] },
    { input: "![i](a%26b%.png)", obsidian: ["a%26b%.png"], expected: ["a%26b%.png"] },
    { input: "![i](&amp;%.png)", obsidian: ["&%.png"], expected: ["&%.png"] },
    { input: "!![i](50%.png)", obsidian: ["50%.png"], expected: ["50%.png"] },
    { input: "\\![i](a%2.png)", obsidian: [], expected: [] },
    { input: "![i](a%zz:b.png)", obsidian: [], expected: [] },
    { input: "x ![a](b%.png) y [c](d%.md)", obsidian: ["b%.png"], expected: ["b%.png"] },
    { input: "[x](a&notes.md)", obsidian: ["a&notes.md"], expected: ["a&notes.md"] },
    { input: "[x](a&amp b.md)", obsidian: [], expected: [] },
    // Comments, long reference names, escapes and the rewriter's spellings.
    { input: "[x](<a.md #h>)", obsidian: ["a.md #h"], expected: ["a.md"] },
    { input: "%% [x](a.md) %%", obsidian: ["a.md"], expected: ["a.md"] },
    { input: "x %%[x](a.md)%% y", obsidian: ["a.md"], expected: ["a.md"] },
    {
      input: "[x](a&bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb;c.md)",
      obsidian: ["a&bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb;c.md"],
      expected: ["a&bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb;c.md"],
    },
    {
      input: "[x](a&notbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb;c.md)",
      obsidian: ["a\u00acbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb;c.md"],
      expected: ["a\u00acbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb;c.md"],
    },
    {
      input: "[x](a&notbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbc.md)",
      obsidian: ["a&notbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbc.md"],
      expected: ["a&notbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbc.md"],
    },
    {
      input: "[x](a&CounterClockwiseContourIntegralx;b.md)",
      obsidian: ["a&CounterClockwiseContourIntegralx;b.md"],
      expected: ["a&CounterClockwiseContourIntegralx;b.md"],
    },
    {
      input: "[x](a&CounterClockwiseContourIntegral;b.md)",
      obsidian: ["a∳b.md"],
      expected: ["a∳b.md"],
    },
    { input: "[x](a&#;b.md)", obsidian: ["a&#;b.md"], expected: ["a&"] },
    { input: "[x](a&\\#35;b.md)", obsidian: ["a#b.md"], expected: ["a"] },
    { input: "[x]()", obsidian: [], expected: [] },
    { input: "[x]( )", obsidian: [], expected: [] },
    { input: "[x](a.md 'ti\\'tle')", obsidian: ["a.md"], expected: ["a.md"] },
    { input: '[x](a.md "t" )', obsidian: ["a.md"], expected: ["a.md"] },
    { input: "[x](a.md\u000b)", obsidian: ["a.md"], expected: ["a.md"] },
    { input: "[x](a\u00a0b.md)", obsidian: [], expected: [] },
    { input: "[x](a\\ b.md#h)", obsidian: ["a\\ b.md#h"], expected: ["a\\ b.md"] },
    { input: "[x](a%20b.md#Head%20ing)", obsidian: ["a b.md#Head ing"], expected: ["a b.md"] },
    { input: "[x](%41.md)", obsidian: ["A.md"], expected: ["A.md"] },
    { input: "[x](a.md#h&num;2)", obsidian: ["a.md#h#2"], expected: ["a.md"] },
    { input: "[x](A&amp;B.md#h)", obsidian: ["A&B.md#h"], expected: ["A&B.md"] },
    { input: "[x](a\\_b&amp;c\\_d.md#h)", obsidian: ["a_b&c_d.md#h"], expected: ["a_b&c_d.md"] },
    { input: "[x](\\[a\\].md)", obsidian: ["[a].md"], expected: ["[a].md"] },
    { input: "[x](a\\*b.md)", obsidian: ["a*b.md"], expected: ["a*b.md"] },
    { input: "[x](a\\$b.md)", obsidian: ["a$b.md"], expected: ["a$b.md"] },
    { input: "[x](a_b.md)", obsidian: ["a_b.md"], expected: ["a_b.md"] },
    { input: "[x](a\\_\\_b.md)", obsidian: ["a__b.md"], expected: ["a__b.md"] },
    { input: "[x](a%60b%60c.md)", obsidian: ["a`b`c.md"], expected: ["a`b`c.md"] },
    { input: "[x](<a%60b%60c.md>)", obsidian: ["a`b`c.md"], expected: ["a`b`c.md"] },
    { input: "[x](a\\<b\\>c.md)", obsidian: ["a<b>c.md"], expected: ["a<b>c.md"] },
    { input: "[x](R+D%20@%20Home.md)", obsidian: ["R+D @ Home.md"], expected: ["R+D @ Home.md"] },
    { input: "[x](A%20&%61mp;%20B.md)", obsidian: ["A &amp; B.md"], expected: ["A &amp; B.md"] },
    {
      input: "[x](A%20&%61mplt;%20B.md)",
      obsidian: ["A &amplt; B.md"],
      expected: ["A &amplt; B.md"],
    },
    { input: "[x](a&#%335;b.md)", obsidian: ["a&#35;b.md"], expected: ["a&"] },
    { input: "[x](<A &%61mp; B.md>)", obsidian: ["A &amp; B.md"], expected: ["A &amp; B.md"] },
    { input: "[x](Q%26A.md)", obsidian: ["Q%26A.md"], expected: ["Q%26A.md"] },
    { input: "[x](x$y.md)", obsidian: ["x$y.md"], expected: ["x$y.md"] },
    { input: "[x](x\\$y.md)", obsidian: ["x$y.md"], expected: ["x$y.md"] },
    { input: "[x](a\\~\\~b.md)", obsidian: ["a~~b.md"], expected: ["a~~b.md"] },
    { input: "[x](a~b.md)", obsidian: ["a~b.md"], expected: ["a~b.md"] },
    { input: "[x](a\\=\\=b.md)", obsidian: ["a==b.md"], expected: ["a==b.md"] },
    // A reference that decodes nothing after one that does.
    { input: "[x](&amp;&Note.md)", obsidian: ["&&Note.md"], expected: ["&&Note.md"] },
    { input: "[x](a&amp;&b.md)", obsidian: ["a&&b.md"], expected: ["a&&b.md"] },
    { input: "[x](&lt;&gt.md)", obsidian: ["<&gt.md"], expected: ["<&gt.md"] },
    { input: "[x](&amp;&amp.md)", obsidian: ["&&amp.md"], expected: ["&&amp.md"] },
    { input: "[x](<&amp;&Note.md>)", obsidian: ["&&Note.md"], expected: ["&&Note.md"] },
    { input: "x &amp;&Note y", obsidian: [], expected: [] },
    { input: "[x](&#38;&Note.md)", obsidian: ["&&Note.md"], expected: ["&&Note.md"] },
    // Nested openers, and a bare title that starts before a failed angle title.
    { input: '[a](< [b](x.md "t") > "x', obsidian: ["x.md"], expected: ["x.md"] },
    { input: "[a](h:[a](h:a))", obsidian: [], expected: [] },
    { input: "[a](#[b](c.md))", obsidian: ["#[b](c.md)"], expected: [] },
    // An escaped closer, a prose bracket, and the spellings a move writes.
    { input: "[a\\](b.md)", obsidian: [], expected: [] },
    { input: "[a\\\\](b.md)", obsidian: ["b.md"], expected: ["b.md"] },
    { input: "[a\\\\\\](b.md)", obsidian: [], expected: [] },
    {
      input: "Type [ to open, `]` to close, or read [the guide](Old.md).",
      obsidian: ["Old.md"],
      expected: ["Old.md"],
    },
    { input: "[x](R&D&amp;#35;)", obsidian: ["R&D&#35;"], expected: ["R&D&"] },
    { input: "[x](R&D&#35;)", obsidian: ["R&D#"], expected: ["R&D"] },
    { input: "[x](<A(B.md#h)c>)", obsidian: ["A(B.md#h)c"], expected: ["A(B.md"] },
    { input: "[x](A(B.md#h)c)", obsidian: ["A(B.md#h)c"], expected: ["A(B.md"] },
    {
      input: "![n](<New Plan.md#100%>)",
      obsidian: ["New Plan.md#100%"],
      expected: ["New Plan.md"],
    },
    {
      input: "[x](./Old.md#Step%201:%20Setup)",
      obsidian: ["./Old.md#Step 1: Setup"],
      expected: ["./Old.md"],
    },
    {
      input: "[x](a&notXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXX.b;c.md)",
      obsidian: ["a&notXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXX.b;c.md"],
      expected: ["a&notXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXX.b;c.md"],
    },
    // A numeric reference's leading zeros keep its code point, a code point
    // past U+10FFFF decodes to U+FFFD, and a reference no `;` ends stays as
    // written.
    { input: "[x](<&#0000000065;.md>)", obsidian: ["A.md"], expected: ["A.md"] },
    { input: "[x](<&#x00000041;.md>)", obsidian: ["A.md"], expected: ["A.md"] },
    {
      input: "[x](<&#00001114112;.md>)",
      obsidian: [`${REPLACEMENT_CHARACTER}.md`],
      expected: [`${REPLACEMENT_CHARACTER}.md`],
    },
    {
      input: "[x](<&#x0110000;.md>)",
      obsidian: [`${REPLACEMENT_CHARACTER}.md`],
      expected: [`${REPLACEMENT_CHARACTER}.md`],
    },
    // More significant digits than any code point holds, decoded without
    // parse-entities.
    {
      input: "[x](<&#0011141120;a.md>) [y](<&#x01100000;b.md>)",
      obsidian: [`${REPLACEMENT_CHARACTER}a.md`, `${REPLACEMENT_CHARACTER}b.md`],
      expected: [`${REPLACEMENT_CHARACTER}a.md`, `${REPLACEMENT_CHARACTER}b.md`],
    },
    { input: "[x](<&#65.md>)", obsidian: ["&#65.md"], expected: ["&"] },
    // A backslash run before a title's opening quote, odd or even, ends the link.
    { input: '[x](a.md \\"t")', obsidian: [], expected: [] },
    { input: '[x](a.md \\\\"t")', obsidian: [], expected: [] },
    { input: '[x](a.md \\\\\\\\"t")', obsidian: [], expected: [] },
    { input: "[x](a.md \\\\'t')", obsidian: [], expected: [] },
    { input: "[x](<&#;.md>)", obsidian: ["&#;.md"], expected: ["&"] },
    {
      input: "[x](<&amp;and more text.md>)",
      obsidian: ["&and more text.md"],
      expected: ["&and more text.md"],
    },
  ]

  it.each(obsidianCases)("extracts $expected from $input", ({ input, expected }) => {
    expect(links.extractFromBody(input)).toEqual(expected)
  })

  // Each accepted link's parts rebuild its text, and its path and extension
  // spell the target Obsidian stores.
  it.each(obsidianCases.filter(({ expected }) => expected.length > 0))(
    "splits each link in $input into parts that rebuild it",
    ({ input, expected }) => {
      const markdownMatches = links
        .matchLinksInLine(input)
        .filter((linkMatch) => linkMatch.kind === "markdown")

      expect(splitMarkdownLinksIn(input)).toEqual(
        expected.map((storedTarget, index) => ({
          rebuilt: markdownMatches[index]?.text,
          storedTarget,
        })),
      )
    },
  )

  // Obsidian reads a wikilink inside a markdown link's destination or title
  // as part of that link, not as a link of its own.
  const wikilinkInDestinationCases = [
    { input: "[x](x.md#[[x]])", obsidian: ["x.md#[[x]]"], expected: ["x.md"] },
    { input: '[x](b.md "see [[Old]]")', obsidian: ["b.md"], expected: ["b.md"] },
    { input: "[x](b.md 'see [[Old]]')", obsidian: ["b.md"], expected: ["b.md"] },
    { input: "[x](b.md (see [[Old]]))", obsidian: ["b.md"], expected: ["b.md"] },
    { input: '![x](b.png "[[Old]]")', obsidian: ["b.png"], expected: ["b.png"] },
    { input: '[x](https://example.com "[[Plan]]")', obsidian: [], expected: [] },
    { input: '[x](#h "[[Plan]]")', obsidian: ["#h"], expected: [] },
    {
      input: '[[Old]] and [x](b.md "[[Other]]")',
      obsidian: ["Old", "b.md"],
      expected: ["Old", "b.md"],
    },
  ]

  it.each(wikilinkInDestinationCases)("extracts $expected from $input", ({ input, expected }) => {
    expect(links.extractFromBody(input)).toEqual(expected)
  })

  // Obsidian reads a markdown link's destination and title with any backticks
  // as written, so a code span there is part of the path or the title, or
  // ends the link when it leaves no valid title.
  const inlineCodeInDestinationCases = [
    { input: 'See [x](b.md `foo` "[[Old]]")', obsidian: ["Old"], expected: ["Old"] },
    { input: "[x](b.md `foo`) [[Old]]", obsidian: ["Old"], expected: ["Old"] },
    { input: '[x](`c` b.md "[[d]]")', obsidian: ["d"], expected: ["d"] },
    { input: '[x](`c` https://x "[[d]]")', obsidian: ["d"], expected: ["d"] },
    { input: "[x](<`draft`Old.md>)", obsidian: ["`draft`Old.md"], expected: ["`draft`Old.md"] },
    { input: "[x](`draft`Old.md)", obsidian: ["`draft`Old.md"], expected: ["`draft`Old.md"] },
    {
      input: "[x](<Report `draft` [[Old]].md>)",
      obsidian: ["Report `draft` [[Old]].md"],
      expected: ["Report `draft` [[Old]].md"],
    },
    { input: '[x](<a b.md> "`t` [[Old]]")', obsidian: ["a b.md"], expected: ["a b.md"] },
    { input: '[x](b.md "<% tp.x %> [[Old]]")', obsidian: ["b.md"], expected: ["b.md"] },
    { input: "[x](Old.md`v2`)", obsidian: ["Old.md`v2`"], expected: ["Old.md`v2`"] },
    { input: '[x](b.md "[[c") [[Old]]', obsidian: ["b.md", "Old"], expected: ["b.md", "Old"] },
    { input: '[x](Old.md#[[Old]] "`c`")', obsidian: ["Old.md#[[Old]]"], expected: ["Old.md"] },
    { input: "[x](Old.md#`h`)", obsidian: ["Old.md#`h`"], expected: ["Old.md"] },
    { input: "[x](<Old.md#a `b` c>)", obsidian: ["Old.md#a `b` c"], expected: ["Old.md"] },
  ]

  it.each(inlineCodeInDestinationCases)("extracts $expected from $input", ({ input, expected }) => {
    expect(links.extractFromBody(input)).toEqual(expected)
  })

  // Obsidian reads a wikilink's target as written: backticks and Templater
  // expressions stay in it, and its first `#`, `|` or `]]` ends it even
  // inside one, but a lone `]` does not. A table-pipe escape is dropped with
  // the spaces around its backslash.
  const wikilinkTargetAsWrittenCases = [
    { input: "[[a\\ |b]]", obsidian: ["a"], expected: ["a"] },
    { input: "| [[Note \\|Alias]] | x |", obsidian: ["Note"], expected: ["Note"] },
    { input: "[[a `b` c]]", obsidian: ["a `b` c"], expected: ["a `b` c"] },
    {
      input: "[[Daily/<% tp.date.yesterday() %>]]",
      obsidian: ["Daily/<% tp.date.yesterday() %>"],
      expected: ["Daily/<% tp.date.yesterday() %>"],
    },
    { input: "[[a `|` b]]", obsidian: ["a `"], expected: ["a `"] },
    { input: "[[a `#h` c]]", obsidian: ["a `#h` c"], expected: ["a `"] },
    { input: "[[a `]]` b]]", obsidian: ["a `"], expected: ["a `"] },
    { input: "[[a#h `]]` c]]", obsidian: ["a#h `"], expected: ["a"] },
    { input: "[[a|x `]]` c]]", obsidian: ["a"], expected: ["a"] },
    { input: "[[Daily/<% a|b %>]]", obsidian: ["Daily/<% a"], expected: ["Daily/<% a"] },
    { input: "[[Daily/<% a#b %>]]", obsidian: ["Daily/<% a#b %>"], expected: ["Daily/<% a"] },
    { input: "[[a `]` b]]", obsidian: ["a `]` b"], expected: ["a `]` b"] },
    {
      input: '[[<% tp.date.now("gggg-[W]ww") %>]]',
      obsidian: ['<% tp.date.now("gggg-[W]ww") %>'],
      expected: ['<% tp.date.now("gggg-[W]ww") %>'],
    },
    {
      input: '[[Weekly/<% tp.date.now("gggg-[W]ww") %>|This week]]',
      obsidian: ['Weekly/<% tp.date.now("gggg-[W]ww") %>'],
      expected: ['Weekly/<% tp.date.now("gggg-[W]ww") %>'],
    },
  ]

  it.each(wikilinkTargetAsWrittenCases)("extracts $expected from $input", ({ input, expected }) => {
    expect(links.extractFromBody(input)).toEqual(expected)
  })

  // Each case's `expected` holds the targets of its recorded `obsidian` links:
  // each link cut at its first `#` and trimmed, without the empty ones. A
  // re-recorded `obsidian` value that no longer gives `expected` fails here.
  it.each([
    ...obsidianCases,
    ...wikilinkInDestinationCases,
    ...inlineCodeInDestinationCases,
    ...wikilinkTargetAsWrittenCases,
  ])("derives $expected from Obsidian's stored links for $input", ({ obsidian, expected }) => {
    expect(targetsInStoredLinks(obsidian)).toEqual(expected.toSorted())
  })

  // Each link whose destination holds backticks splits into parts that
  // rebuild it, with the stored target read as written.
  const backtickDestinationSplitCases = [
    { input: "[x](<`draft`Old.md>)", storedTarget: "`draft`Old.md" },
    { input: "[x](`draft`Old.md)", storedTarget: "`draft`Old.md" },
    { input: "[x](Old.md`v2`)", storedTarget: "Old.md`v2`" },
    { input: "[x](<Report `draft` [[Old]].md>)", storedTarget: "Report `draft` [[Old]].md" },
    { input: '[x](<a b.md> "`t` [[Old]]")', storedTarget: "a b.md" },
    { input: "[x](Old.md#`h`)", storedTarget: "Old.md" },
    { input: "[x](<Old.md#a `b` c>)", storedTarget: "Old.md" },
    { input: '[x](Old.md#[[Old]] "`c`")', storedTarget: "Old.md" },
  ]

  it.each(backtickDestinationSplitCases)(
    "splits $input into parts that rebuild it and spell $storedTarget",
    ({ input, storedTarget }) => {
      expect(splitMarkdownLinksIn(input)).toEqual([{ rebuilt: input, storedTarget }])
    },
  )
})

describe("extractFromBody against Obsidian 1.16.2", () => {
  // Each `obsidian` value holds the links Obsidian 1.16.2's metadata cache
  // stored for its input, recorded by running the app's worker as a black box.
  const linkTextCases = [
    {
      input: "[![Changelog](badge.svg)](CHANGELOG.md)",
      obsidian: ["CHANGELOG.md", "badge.svg"],
      expected: ["badge.svg", "CHANGELOG.md"],
    },
    {
      input: "[![Changelog](https://x.com/b.svg)](CHANGELOG.md)",
      obsidian: ["CHANGELOG.md"],
      expected: ["CHANGELOG.md"],
    },
    { input: "[![a](b.svg)](https://x.com)", obsidian: ["b.svg"], expected: ["b.svg"] },
    { input: "[![a](b.svg)](#h)", obsidian: ["#h", "b.svg"], expected: ["b.svg"] },
    { input: "[text ![a](b.svg)](c.md)", obsidian: ["c.md", "b.svg"], expected: ["b.svg", "c.md"] },
    {
      input: '[![a](b.svg) and ![d](e.svg) x](c.md "t")',
      obsidian: ["c.md", "b.svg", "e.svg"],
      expected: ["b.svg", "e.svg", "c.md"],
    },
    {
      input: "[![a](<b c.svg>)](d.md)",
      obsidian: ["d.md", "b c.svg"],
      expected: ["b c.svg", "d.md"],
    },
    {
      input: "[![a](b(1).svg)](c(2).md)",
      obsidian: ["c(2).md", "b(1).svg"],
      expected: ["b(1).svg", "c(2).md"],
    },
    { input: "[![x](a%.svg)](c.md)", obsidian: ["c.md", "a%.svg"], expected: ["a%.svg", "c.md"] },
    { input: "[![x](a.svg)](c%.md)", obsidian: ["a.svg"], expected: ["a.svg"] },
    { input: "[![a](b.svg)] (c.md)", obsidian: ["b.svg"], expected: ["b.svg"] },
    { input: "[![a](b.svg)](c.md", obsidian: ["b.svg"], expected: ["b.svg"] },
    { input: "[![x\\](a.svg)](c.md)", obsidian: ["c.md"], expected: ["c.md"] },
    {
      input: "- [ ] [![a](b.svg)](c.md)",
      obsidian: ["c.md", "b.svg"],
      expected: ["b.svg", "c.md"],
    },
    {
      input: "| [![a](b.svg)](c.md) | x |",
      obsidian: ["c.md", "b.svg"],
      expected: ["b.svg", "c.md"],
    },
    { input: "[![`a`](b.svg)](c.md)", obsidian: ["c.md", "b.svg"], expected: ["b.svg", "c.md"] },
    {
      input: '[![a](b.svg)](c.md) [[W]] [![e](f.svg)](g.md "[[T]]")',
      obsidian: ["c.md", "W", "g.md", "b.svg", "f.svg"],
      expected: ["b.svg", "c.md", "W", "f.svg", "g.md"],
    },
    { input: "[![[a.png]]](c.md)", obsidian: ["c.md", "a.png"], expected: ["a.png", "c.md"] },
    { input: "[![[a.png|100]]](c.md)", obsidian: ["c.md", "a.png"], expected: ["a.png", "c.md"] },
    { input: "[see [[Old]]](b.md)", obsidian: ["b.md", "Old"], expected: ["Old", "b.md"] },
  ]

  // A wikilink ends at its first `]]`, so each of its parts can hold a lone `]`.
  const wikilinkEndCases = [
    { input: "[[a]b]]", obsidian: ["a]b"], expected: ["a]b"] },
    { input: "![[x/[a] b.pdf]]", obsidian: ["x/[a] b.pdf"], expected: ["x/[a] b.pdf"] },
    {
      input: "[[x/[a] b.pdf#page=2|t [u]]]",
      obsidian: ["x/[a] b.pdf#page=2"],
      expected: ["x/[a] b.pdf"],
    },
    { input: "[[a|b]c]]", obsidian: ["a"], expected: ["a"] },
    { input: "[[a#b]c]]", obsidian: ["a#b]c"], expected: ["a"] },
    { input: "[[a]]]", obsidian: ["a"], expected: ["a"] },
    { input: "[[a]b]]]", obsidian: ["a]b"], expected: ["a]b"] },
    { input: "[[[a]]]", obsidian: ["[a"], expected: ["[a"] },
    { input: "[[]a]]", obsidian: ["]a"], expected: ["]a"] },
    { input: "[[]]", obsidian: [], expected: [] },
    { input: "[[1],[2]]", obsidian: ["1],[2"], expected: ["1],[2"] },
    { input: "[[a]b", obsidian: [], expected: [] },
    { input: "[[a[[b]c]]", obsidian: ["b]c"], expected: ["b]c"] },
    { input: "[[a] and [[b]]", obsidian: ["b"], expected: ["b"] },
    { input: "[[a]b]][[c]]", obsidian: ["a]b", "c"], expected: ["a]b", "c"] },
    { input: "| [[a]b\\|c]] | d |", obsidian: ["a]b"], expected: ["a]b"] },
    { input: "[[a `x` ]b]]", obsidian: ["a `x` ]b"], expected: ["a `x` ]b"] },
    { input: "`[[a` ]b]]", obsidian: [], expected: [] },
    { input: "[[a](b.md) c]]", obsidian: ["a](b.md) c"], expected: ["a](b.md) c"] },
    { input: "[[a](b.md)]", obsidian: ["b.md"], expected: ["b.md"] },
    { input: "x ![[#a](y.md)#!]]!", obsidian: ["#a](y.md)#!"], expected: [] },
    { input: "[[a]]](b.md)", obsidian: ["a"], expected: ["a"] },
    { input: '[x](c.md "[[a]b]]")', obsidian: ["c.md"], expected: ["c.md"] },
    { input: "[[a|]]", obsidian: ["a"], expected: ["a"] },
    { input: "[[a|]b]]", obsidian: ["a"], expected: ["a"] },
    { input: "\\[[a]b]]", obsidian: [], expected: [] },
    { input: '[[Old|<% tp.date.now("gggg-[W]ww") %>]]', obsidian: ["Old"], expected: ["Old"] },
  ]

  it.each([...linkTextCases, ...wikilinkEndCases])(
    "extracts $expected from $input",
    ({ input, expected }) => {
      expect(links.extractFromBody(input)).toEqual(expected)
    },
  )

  it.each([...linkTextCases, ...wikilinkEndCases])(
    "derives $expected from Obsidian's stored links for $input",
    ({ obsidian, expected }) => {
      expect(targetsInStoredLinks(obsidian)).toEqual(expected.toSorted())
    },
  )

  // The first three answers differ because the scan balances no brackets inside
  // link text. In the others, it steps over a `]` at which Obsidian stops
  // reading the link.
  it.each([
    {
      construct: "an image inside an image's alt text",
      input: "![x ![a](b.svg) y](c.png)",
      obsidian: ["c.png"],
      extracted: ["b.svg"],
    },
    {
      construct: "a link inside link text",
      input: "[x [a](b.md) y](c.md)",
      obsidian: ["c.md"],
      extracted: ["b.md"],
    },
    {
      construct: "a plain bracket pair inside link text",
      input: "[![a](b.svg) [b] ](c.md)",
      obsidian: ["c.md", "b.svg"],
      extracted: ["b.svg"],
    },
    {
      construct: "a wikilink with a lone `]` inside link text",
      input: "[x [[a]b]] y](c.md)",
      obsidian: ["a]b"],
      extracted: ["a]b", "c.md"],
    },
    {
      construct: "a `]` in a code span inside link text",
      input: "[![a](b.svg)`]`](c.md)",
      obsidian: ["b.svg"],
      extracted: ["b.svg", "c.md"],
    },
    {
      construct: "a `]` in a code span inside an image's alt text",
      input: "[![`]`](b.svg)](c.md)",
      obsidian: ["b.svg"],
      extracted: ["b.svg", "c.md"],
    },
  ])(
    "reads $construct unlike Obsidian: $extracted from $input",
    ({ input, obsidian, extracted }) => {
      expect(links.extractFromBody(input)).toEqual(extracted)
      expect(targetsInStoredLinks(obsidian)).not.toEqual(extracted.toSorted())
    },
  )
})

describe("links inside Templater expressions", () => {
  // Obsidian 1.16.2 stores the target of each link below. The index leaves the
  // links out, because they are template code, and a move still rewrites them.
  it.each([
    { input: "<% tp.file.include('[[Old]]') %>", matched: ["[[Old]]"] },
    { input: '<% tp.file.include("[[Old#Part]]") %>', matched: ["[[Old#Part]]"] },
    { input: '<%* tR += "[x](Old.md)" %>', matched: ["[x](Old.md)"] },
    {
      input: '<% "[![a](b.svg)](Old.md)" %>',
      matched: ["![a](b.svg)", "[![a](b.svg)](Old.md)"],
    },
  ])("matches $matched in $input, which extractFromBody skips", ({ input, matched }) => {
    expect(links.matchLinksInLine(input).map(({ text }) => text)).toEqual(matched)
    expect(links.extractFromBody(input)).toEqual([])
  })
})

// ── Markdown link memory ─────────────────────────────────────────

/** The memory worker's peak heap growth while it scans, decodes or folds its
 *  10,000,000-character line, with the line's parenthesis count and the
 *  length of the operation's result. */
const measureHeapGrowth = async (
  shape:
    | "sparse"
    | "dense"
    | "ampersands"
    | "ampersand-tail"
    | "digit-run"
    | "long-number"
    | "escaped-punctuation"
    | "no-break-spaces"
    | "percent-runs"
    | "dense-links"
    | "code-spans"
    | "templater"
    | "final-sigmas"
    | "capital-greek-words"
    | "combining-marks",
): Promise<{ peakGrowth: number; parenthesisCount: number; resultLength: number }> => {
  const { peakGrowth, ready, done } = await measureWorkerHeapGrowth({
    workerUrl: new URL("./helpers/link-memory-worker.ts", import.meta.url),
    workerData: shape,
  })
  return {
    peakGrowth,
    parenthesisCount: readNumberDetail(ready, "parenthesisCount"),
    resultLength: readNumberDetail(done, "resultLength"),
  }
}

describe("markdown link scan memory", () => {
  /** Heap growth any scan may show, from V8's own bookkeeping. */
  const ONE_MEGABYTE = 1_000_000

  /** The record set keeps two 4-byte integers per parenthesis. */
  const BYTES_PER_PARENTHESIS = 8

  it("grows the heap less than 1 MB on a 10,000,000-character line with one parenthesis", async () => {
    const { peakGrowth, parenthesisCount, resultLength } = await measureHeapGrowth("sparse")

    expect({ parenthesisCount, resultLength }).toEqual({ parenthesisCount: 1, resultLength: 0 })
    expect(peakGrowth).toBeLessThan(ONE_MEGABYTE)
  }, 60_000)

  it("grows the heap at most 8 bytes per parenthesis and 1 MB on a parenthesis-dense line", async () => {
    const { peakGrowth, parenthesisCount, resultLength } = await measureHeapGrowth("dense")

    expect({ parenthesisCount, resultLength }).toEqual({
      parenthesisCount: 9_999_997,
      resultLength: 0,
    })
    expect(peakGrowth).toBeLessThan(BYTES_PER_PARENTHESIS * parenthesisCount + ONE_MEGABYTE)
  }, 60_000)
})

describe("link spelling decode memory", () => {
  const LINE_LENGTH = 10_000_000

  /** The decoder's joined batches, its output and the garbage its
   *  parse-entities calls leave before a collection come to about 5 bytes per
   *  character on this line. One string per decoded piece would cost about 90. */
  const BYTES_PER_CHARACTER = 8

  it("grows the heap at most 8 bytes per character decoding a 10,000,000-character run of &", async () => {
    const { peakGrowth, resultLength } = await measureHeapGrowth("ampersands")

    expect(resultLength).toBe(LINE_LENGTH)
    expect(peakGrowth).toBeLessThan(BYTES_PER_CHARACTER * LINE_LENGTH)
  }, 60_000)

  it("grows the heap at most 8 bytes per character decoding one &amp; before 10,000,000 characters of text", async () => {
    const { peakGrowth, resultLength } = await measureHeapGrowth("ampersand-tail")

    // `&amp;` decodes to the one character `&`, four fewer than its spelling.
    expect(resultLength).toBe(LINE_LENGTH - 4)
    expect(peakGrowth).toBeLessThan(BYTES_PER_CHARACTER * LINE_LENGTH)
  }, 60_000)

  it("grows the heap at most 8 bytes per character decoding one &# reference with 10,000,000 digits", async () => {
    const { peakGrowth, resultLength } = await measureHeapGrowth("digit-run")

    // The leading zeros do not change the code point, so the line decodes to "A".
    expect(resultLength).toBe(1)
    expect(peakGrowth).toBeLessThan(BYTES_PER_CHARACTER * LINE_LENGTH)
  }, 60_000)

  // Each case's line decodes to resultLength characters.
  const denseDecodeCases = [
    { shape: "escaped-punctuation", text: "escape pairs", resultLength: LINE_LENGTH / 2 },
    { shape: "no-break-spaces", text: "no-break spaces", resultLength: LINE_LENGTH },
    { shape: "percent-runs", text: "short percent runs", resultLength: LINE_LENGTH / 2 },
  ] as const

  it.each(denseDecodeCases)(
    "grows the heap at most 8 bytes per character decoding a 10,000,000-character line of $text",
    async ({ shape, resultLength: expectedLength }) => {
      const { peakGrowth, resultLength } = await measureHeapGrowth(shape)

      expect(resultLength).toBe(expectedLength)
      expect(peakGrowth).toBeLessThan(BYTES_PER_CHARACTER * LINE_LENGTH)
    },
    60_000,
  )

  it("grows the heap at most 8 bytes per character decoding one &# reference with a 10,000,000-digit number", async () => {
    const { peakGrowth, resultLength } = await measureHeapGrowth("long-number")

    // A number past U+10FFFF decodes to the one character U+FFFD.
    expect(resultLength).toBe(1)
    expect(peakGrowth).toBeLessThan(BYTES_PER_CHARACTER * LINE_LENGTH)
  }, 60_000)
})

describe("link extraction memory", () => {
  const LINE_LENGTH = 10_000_000

  /** The masked copies of the line cost a few bytes per character; holding each
   *  link found on the line until its end would cost about 24. */
  const BYTES_PER_CHARACTER = 8

  // Each case's line yields `targets` distinct targets.
  const denseLineCases = [
    { shape: "dense-links", text: "markdown links", targets: 1 },
    { shape: "code-spans", text: "inline code spans", targets: 0 },
    { shape: "templater", text: "Templater expressions", targets: 0 },
  ] as const

  it.each(denseLineCases)(
    "grows the heap at most 8 bytes per character extracting a 10,000,000-character line of $text",
    async ({ shape, targets }) => {
      const { peakGrowth, resultLength } = await measureHeapGrowth(shape)

      expect(resultLength).toBe(targets)
      expect(peakGrowth).toBeLessThan(BYTES_PER_CHARACTER * LINE_LENGTH)
    },
    60_000,
  )
})

describe("link name fold memory", () => {
  const LINE_LENGTH = 10_000_000

  /** The limit lies between two measured peaks, because how many dead copies
   *  of the line V8 still holds at the peak varies from run to run:
   *  - the fold's own copies, two bytes per character each, reach 9 bytes per
   *    character on a loaded CI runner;
   *  - a fold that keeps a string per "ς", or every run of marks at once,
   *    takes at least 13. */
  const BYTES_PER_CHARACTER = 11

  const foldCases = [
    { shape: "final-sigmas", text: "final sigmas" },
    { shape: "capital-greek-words", text: "capital Greek words" },
    { shape: "combining-marks", text: "letters with 31 combining marks each" },
  ] as const

  it.each(foldCases)(
    "grows the heap less than 11 bytes per character lowercasing a 10,000,000-character line of $text",
    async ({ shape }) => {
      const { peakGrowth, resultLength } = await measureHeapGrowth(shape)

      expect(resultLength).toBe(LINE_LENGTH)
      expect(peakGrowth).toBeLessThan(BYTES_PER_CHARACTER * LINE_LENGTH)
    },
    60_000,
  )
})

// ── Markdown links against the remark oracle ─────────────────────

/** Whether a markdown link's bare destination ends at whitespace while a `(`
 *  in it is still open, which CommonMark's balance rule rejects and Obsidian
 *  accepts (`[x](a(b "t")` stores `a(b`). */
const endsAtWhitespaceUnbalanced = (linkText: string): boolean => {
  const destination = linkText.slice(linkText.indexOf("](") + "](".length).trimStart()

  if (destination.startsWith("<")) return false
  // The walk threads the open-parenthesis depth and skips each escaped character.
  let depth = 0

  for (let index = 0; index < destination.length; index++) {
    const character = destination.charAt(index)

    if (character === "\\") {
      index++
      continue
    }
    if (/\s/.test(character)) return depth > 0
    if (character === ")" && depth === 0) return false
    if (character === "(") depth++
    if (character === ")") depth--
  }
  return false
}

describe("markdown links against the remark oracle", () => {
  const tokenDocuments = createLinkTokenDocuments(10_000)
  const keptDocuments = tokenDocuments.filter((document) => !findExcludedConstruct(document))
  const keptWithLinks = keptDocuments.filter((document) => {
    return referenceMarkdownLinks(document).length > 0
  })

  const sortedUnique = (targets: readonly string[]): string[] => [...new Set(targets)].toSorted()

  // The seeded generator fixes each count, so a change to the exclusions or
  // the generator shows in review as a changed number.
  it("leaves 105 of the 10,000 token documents out of the comparison", () => {
    expect(tokenDocuments.length - keptDocuments.length).toBe(105)
  })

  it("keeps 1,089 token documents that hold a link", () => {
    expect(keptWithLinks.length).toBe(1_089)
  })

  it("holds 128 kept documents that CommonMark's balance rule would read wrongly", () => {
    const unbalancedDocuments = keptWithLinks.filter((document) => {
      const masked = maskLikeExtraction(document)
      return referenceMarkdownLinks(document).some(({ start, end }) => {
        return endsAtWhitespaceUnbalanced(masked.slice(start, end))
      })
    })
    expect(unbalancedDocuments.length).toBe(128)
  })

  it("extracts the oracle's targets from every kept token document", () => {
    const disagreements = keptDocuments.flatMap((document) => {
      const extracted = sortedUnique(links.extractFromBody(document))
      const oracle = sortedUnique(referenceMarkdownLinks(document).map(({ target }) => target))
      return JSON.stringify(extracted) === JSON.stringify(oracle)
        ? []
        : [{ document, extracted, oracle }]
    })
    expect(disagreements).toEqual([])
  })

  it("matches the oracle's span for every link in every kept token document", () => {
    const disagreements = keptDocuments.flatMap((document) => {
      const masked = maskLikeExtraction(document)
      const matched = links
        .matchLinksInLine(masked)
        .filter((linkMatch) => linkMatch.kind === "markdown")
        .map(({ start, end }) => ({ start, end }))
      const oracle = referenceMarkdownLinks(document).map(({ start, end }) => ({ start, end }))
      return JSON.stringify(matched) === JSON.stringify(oracle)
        ? []
        : [{ document, matched, oracle }]
    })
    expect(disagreements).toEqual([])
  })
})

describe("links inside link text against the remark oracle", () => {
  const documents = createLinkTextDocuments(10_000)
  const keptDocuments = documents.filter((document) => !findExcludedLinkTextConstruct(document))

  // The seeded generator fixes both counts, so a change to the exclusions or
  // the generator shows in review as a changed number.
  it("keeps 7,295 documents", () => {
    expect(keptDocuments.length).toBe(7_295)
  })

  it("keeps 371 documents that hold a link around an image or a wikilink", () => {
    expect(keptDocuments.filter(holdsNestedLink).length).toBe(371)
  })

  it("finds the oracle's links, spans and order in every kept document", () => {
    const disagreements = keptDocuments.flatMap((document) => {
      const oracle = referenceLinks(document)
      const expectedTargets = [...new Set(oracle.map(({ target }) => target))]
      const expectedSpans = oracle.map(({ kind, start, end }) => ({ kind, start, end }))
      const spans = links
        .matchLinksInLine(document)
        .map(({ kind, start, end }) => ({ kind, start, end }))
      const targets = links.extractFromBody(document)
      const agrees =
        JSON.stringify([targets, spans]) === JSON.stringify([expectedTargets, expectedSpans])
      return agrees ? [] : [{ document, targets, spans, expectedTargets, expectedSpans }]
    })
    expect(disagreements).toEqual([])
  })
})

// ── extractFromFrontmatter ───────────────────────────────────────

describe("extractFromFrontmatter", () => {
  it("extracts a wikilink from a string property value", () => {
    expect(links.extractFromFrontmatter({ up: "[[Parent Note]]" })).toEqual(["Parent Note"])
  })

  it("extracts wikilinks from an array property (e.g. related)", () => {
    expect(links.extractFromFrontmatter({ related: ["[[Note A]]", "[[Note B]]"] })).toEqual([
      "Note A",
      "Note B",
    ])
  })

  it("strips alias and heading from a frontmatter wikilink", () => {
    expect(links.extractFromFrontmatter({ related: ["[[Note A#Section|display]]"] })).toEqual([
      "Note A",
    ])
  })

  it("extracts a wikilink embedded in surrounding text", () => {
    expect(links.extractFromFrontmatter({ note: "see [[Note A]] for context" })).toEqual(["Note A"])
  })

  it("walks nested object property values", () => {
    expect(links.extractFromFrontmatter({ meta: { parent: "[[Note A]]" } })).toEqual(["Note A"])
  })

  it("returns empty for plain-string values with no wikilinks", () => {
    expect(links.extractFromFrontmatter({ related: ["Routines", "Career"] })).toEqual([])
  })

  it("ignores non-string scalar values", () => {
    expect(links.extractFromFrontmatter({ count: 3, draft: true, missing: null })).toEqual([])
  })

  it("deduplicates a target repeated across properties", () => {
    expect(
      links.extractFromFrontmatter({
        up: "[[Note A]]",
        related: ["[[Note A]]"],
      }),
    ).toEqual(["Note A"])
  })

  // In a property, Obsidian 1.16.2 stores `a]b`, `a#b]c`, `a` and `x/[a] b.pdf`
  // for `[[a]b]]`, `[[a#b]c]]`, `[[a|b]c]]` and `[[x/[a] b.pdf]]`.
  it("extracts wikilinks whose parts hold a lone `]`", () => {
    const data = {
      target: "[[a]b]]",
      heading: "[[c#b]c]]",
      alias: "[[d|b]c]]",
      file: "[[x/[a] b.pdf]]",
    }

    expect(links.extractFromFrontmatter(data)).toEqual(["a]b", "c", "d", "x/[a] b.pdf"])
  })

  it("strips the escaped pipe backslash from frontmatter wikilinks", () => {
    expect(
      links.extractFromFrontmatter({
        related: ["[[sessions/log-a\\|log-a]]"],
      }),
    ).toEqual(["sessions/log-a"])
  })

  it("drops the space before an escaped pipe in a frontmatter wikilink", () => {
    expect(links.extractFromFrontmatter({ related: ["[[Note \\|Alias]]"] })).toEqual(["Note"])
  })

  it("extracts wikilinks to non-markdown assets in frontmatter", () => {
    expect(
      links.extractFromFrontmatter({
        related: ["[[diagram.png]]", "[[Note A]]"],
      }),
    ).toEqual(["diagram.png", "Note A"])
  })
})

// ── resolve ──────────────────────────────────────────────────────

describe("resolve", () => {
  const allPaths = [
    "Projects/vault-cortex.md",
    "About Me/Principles.md",
    "notes/random.md",
    "deep/nested/note.md",
    "note.md",
  ]

  it("resolves exact path match", () => {
    expect(links.resolve({ target: "Projects/vault-cortex", allPaths })).toBe(
      "Projects/vault-cortex.md",
    )
  })

  it("resolves exact path with .md extension", () => {
    expect(links.resolve({ target: "Projects/vault-cortex.md", allPaths })).toBe(
      "Projects/vault-cortex.md",
    )
  })

  it("resolves basename match", () => {
    expect(links.resolve({ target: "Principles", allPaths })).toBe("About Me/Principles.md")
  })

  it("resolves to shortest path when multiple basename matches exist", () => {
    expect(links.resolve({ target: "note", allPaths })).toBe("note.md")
  })

  it("breaks an equal-length basename tie lexicographically, not by input order", () => {
    // zzz/Note.md first in the list — without the tie-break, input order
    // (an unordered SQL scan at the call sites) would decide the winner.
    const equalLengthPaths = ["zzz/Note.md", "aaa/Note.md"]
    expect(links.resolve({ target: "Note", allPaths: equalLengthPaths })).toBe("aaa/Note.md")
  })

  it("measures the shortest path in UTF-16 units, so an emoji counts as two", () => {
    // Both paths have 7 UTF-16 units, so byte order decides. By code points
    // "📚/a.md" would be the shorter one.
    const paths = ["📚/a.md", "ab/a.md"]
    expect(links.resolve({ target: "a", allPaths: paths })).toBe("ab/a.md")
  })

  it("breaks equal-length ties in UTF-8 byte order, not UTF-16 order", () => {
    // Both paths hold the same two characters in opposite order, so their
    // lengths tie. UTF-16 code units put the emoji (surrogates,
    // 0xD83D…) before U+FFFD, but UTF-8 bytes put U+FFFD (0xEF…) before
    // the emoji (0xF0…).
    const paths = ["😀�/a.md", "�😀/a.md"]
    expect(links.resolve({ target: "a", allPaths: paths })).toBe("�😀/a.md")
  })

  it("returns null for unresolvable target", () => {
    expect(links.resolve({ target: "NonExistent", allPaths })).toBeNull()
  })

  it("resolves an upward relative path against the source note's directory", () => {
    const paths = ["A/C/target.md", "A/B/note.md"]
    expect(
      links.resolve({
        target: "../C/target",
        allPaths: paths,
        sourcePath: "A/B/note.md",
      }),
    ).toBe("A/C/target.md")
  })

  it("resolves a descending relative path to the source's own subfolder over a shorter same-named path elsewhere", () => {
    // "X/sub/target.md" is the shorter path, but the linking note is in Areas/,
    // so the match under Areas/ comes first.
    const paths = ["Areas/sub/target.md", "X/sub/target.md", "Areas/note.md"]
    expect(
      links.resolve({
        target: "sub/target",
        allPaths: paths,
        sourcePath: "Areas/note.md",
      }),
    ).toBe("Areas/sub/target.md")
  })

  it("prefers an exact vault-absolute path over a relative-to-source match", () => {
    const paths = ["Projects/other.md", "A/B/Projects/other.md", "A/B/note.md"]
    expect(
      links.resolve({
        target: "Projects/other",
        allPaths: paths,
        sourcePath: "A/B/note.md",
      }),
    ).toBe("Projects/other.md")
  })

  it("resolves a link without a source note as from the vault root", () => {
    const allPaths = ["A/C/target.md", "C/target.md"]

    expect(links.resolve({ target: "./C/target", allPaths })).toBe("C/target.md")
  })

  it.each([
    { label: "bare name in another case", target: "real" },
    { label: "folder path in another case", target: "folder/real" },
    { label: "folder path in the stored case", target: "Folder/Real" },
    { label: "name in upper case", target: "REAL" },
  ])("resolves a $label to the stored note path", ({ target }) => {
    expect(links.resolve({ target, allPaths: ["Folder/Real.md", "Other/Note.md"] })).toBe(
      "Folder/Real.md",
    )
  })

  it("resolves a link after its note's case-only rename to the new spelling", () => {
    expect(links.resolve({ target: "note", allPaths: ["Note.md", "Other/Real.md"] })).toBe(
      "Note.md",
    )
  })

  it("resolves a relative path in another letter case against the source note's folder", () => {
    expect(
      links.resolve({
        target: "../c/TARGET",
        allPaths: ["A/C/target.md", "A/B/note.md"],
        sourcePath: "A/B/note.md",
      }),
    ).toBe("A/C/target.md")
  })

  it("sends every spelling to one of two notes that differ only in letter case", () => {
    const allPaths = ["real.md", "Real.md"]
    const targets = ["Real", "real", "REAL"]

    const reachedInBothOrders = [allPaths, allPaths.toReversed()].map((orderedPaths) => {
      return targets.map((target) => links.resolve({ target, allPaths: orderedPaths }))
    })

    expect(reachedInBothOrders).toEqual([
      ["Real.md", "Real.md", "Real.md"],
      ["Real.md", "Real.md", "Real.md"],
    ])
  })

  it("folds non-ASCII letters in note links", () => {
    expect(links.resolve({ target: "éclair", allPaths: ["Recipes/Éclair.md"] })).toBe(
      "Recipes/Éclair.md",
    )
  })

  it.each([
    { label: "a decomposed link to a composed name", target: "Cafe\u0301", noteName: "Caf\u00e9" },
    { label: "a composed link to a decomposed name", target: "Caf\u00e9", noteName: "Cafe\u0301" },
    {
      label: "a decomposed link to a decomposed name",
      target: "Cafe\u0301",
      noteName: "Cafe\u0301",
    },
    {
      label: "another letter case and accent form",
      target: "CAFE\u0301",
      noteName: "Caf\u00e9",
    },
    {
      label: "a letter with no composed capital",
      target: "\u1e96",
      noteName: "H\u0331",
    },
  ])("resolves $label, by name and by path, to the stored path", ({ target, noteName }) => {
    const allPaths = [`Recipes/${noteName}.md`, "Recipes/Cafe.md", "Recipes/h.md"]

    expect(links.resolve({ target, allPaths })).toBe(`Recipes/${noteName}.md`)
    expect(links.resolve({ target: `Recipes/${target}`, allPaths })).toBe(`Recipes/${noteName}.md`)
    expect(
      links.resolve({ target: `../Recipes/${target}`, allPaths, sourcePath: "Notes/source.md" }),
    ).toBe(`Recipes/${noteName}.md`)
  })

  it("resolves a link whose folder differs from the disk only in its accent form", () => {
    expect(
      links.resolve({ target: "E\u0301te\u0301/Plan", allPaths: ["Trips/\u00c9t\u00e9/Plan.md"] }),
    ).toBe("Trips/\u00c9t\u00e9/Plan.md")
  })

  it("sends every accent form to one of two notes whose names compose alike, by byte order", () => {
    const allPaths = ["Caf\u00e9.md", "Cafe\u0301.md"]
    const targets = ["Cafe\u0301", "Caf\u00e9"]
    const reachedInBothOrders = [allPaths, allPaths.toReversed()].map((orderedPaths) => {
      return targets.map((target) => links.resolve({ target, allPaths: orderedPaths }))
    })

    expect(reachedInBothOrders).toEqual([
      ["Cafe\u0301.md", "Cafe\u0301.md"],
      ["Cafe\u0301.md", "Cafe\u0301.md"],
    ])
  })

  it("keeps a final sigma apart from σ in a note link, as Obsidian does", () => {
    const allPaths = ["Λέξεις/ΟΣ.md"]

    expect(links.resolve({ target: "οσ", allPaths })).toBe("Λέξεις/ΟΣ.md")
    expect(links.resolve({ target: "ος", allPaths })).toBeNull()
  })

  it("leaves a link unresolved when no note matches even with case folded", () => {
    expect(links.resolve({ target: "missing", allPaths: ["Folder/Real.md"] })).toBeNull()
  })

  it("folds a second path list of the same length afresh after resolving against a first", () => {
    expect(links.resolve({ target: "real", allPaths: ["Folder/Real.md"] })).toBe("Folder/Real.md")
    expect(links.resolve({ target: "real", allPaths: ["Others/Real.md"] })).toBe("Others/Real.md")
  })
})

// ── Which file a link to a shared name reaches ───────────────────

type MeasuredLink = {
  /** The note, or canvas, that holds the link. */
  source: string
  target: string
  paths: readonly string[]
  reaches: string | null
}

/** What Obsidian 1.16.2 on macOS reached, read from its resolvedLinks. */
const MEASURED_LINKS: Record<string, readonly MeasuredLink[]> = {
  "the file whose whole path is the target": [
    {
      source: "n.md",
      target: "photo.png",
      paths: ["Photo.png", "sub/PHOTO.png"],
      reaches: "Photo.png",
    },
    {
      source: "n.md",
      target: "photo.png",
      paths: ["Photo.png", "sub/photo.png"],
      reaches: "Photo.png",
    },
    {
      source: "n.md",
      target: "\u00e9clair.png",
      paths: ["\u00c9clair.png", "sub/\u00c9CLAIR.png"],
      reaches: "\u00c9clair.png",
    },
    {
      source: "n.md",
      target: "photos/sunset.png",
      paths: ["Photos/Sunset.png", "more/photos/sunset.png"],
      reaches: "Photos/Sunset.png",
    },
    {
      source: "n.md",
      target: "photos/sunset.png",
      paths: ["Photos/Sunset.png", "more/PHOTOS/SUNSET.png"],
      reaches: "Photos/Sunset.png",
    },
    { source: "n.md", target: "real", paths: ["Real.md", "sub/real.md"], reaches: "Real.md" },
    { source: "n.md", target: "real", paths: ["Real.md", "sub/REAL.md"], reaches: "Real.md" },
    {
      source: "n/s.md",
      target: "photo.png",
      paths: ["Photo.png", "n/PHOTO.png"],
      reaches: "Photo.png",
    },
    {
      source: "n/s.md",
      target: "photo.png",
      paths: ["Photo.png", "n/photo.png"],
      reaches: "Photo.png",
    },
    {
      source: "n/s.md",
      target: "photo.png",
      paths: ["Photo.png", "m/PHOTO.png"],
      reaches: "Photo.png",
    },
    { source: "sub/s.md", target: "a", paths: ["A.md", "sub/a.md"], reaches: "A.md" },
    { source: "sub/s.md", target: "a", paths: ["a.md", "sub/deep/a.md"], reaches: "a.md" },
    {
      source: "n/s.md",
      target: "deep/real",
      paths: ["Deep/Real.md", "n/deep/real.md"],
      reaches: "Deep/Real.md",
    },
    {
      source: "n/s.md",
      target: "deep/pic.png",
      paths: ["deep/pic.png", "n/deep/pic.png"],
      reaches: "deep/pic.png",
    },
  ],
  "a file whose path starts with the linking note's folder": [
    {
      source: "longer/s.md",
      target: "real",
      paths: ["longer/deep/real.md", "m/real.md"],
      reaches: "longer/deep/real.md",
    },
    {
      source: "longer/s.md",
      target: "pic.png",
      paths: ["longer/deep/pic.png", "m/pic.png"],
      reaches: "longer/deep/pic.png",
    },
    {
      source: "longer/s.md",
      target: "real",
      paths: ["longer/deeper/real.md", "longer/a/b/real.md", "m/real.md"],
      reaches: "longer/a/b/real.md",
    },
    {
      source: "longer/s.md",
      target: "deep/real",
      paths: ["longer/x/deep/real.md", "m/deep/real.md"],
      reaches: "longer/x/deep/real.md",
    },
    {
      source: "aaaa/b/s.md",
      target: "b/real",
      paths: ["aaaa/b/real.md", "m/b/real.md"],
      reaches: "aaaa/b/real.md",
    },
    {
      source: "n/board.canvas",
      target: "real",
      paths: ["n/deep/real.md", "m/real.md"],
      reaches: "n/deep/real.md",
    },
    {
      source: "n/s.md",
      target: "real",
      paths: ["nlonger/real.md", "m/real.md"],
      reaches: "nlonger/real.md",
    },
    {
      source: "N/s.md",
      target: "real",
      paths: ["n longer/deep/real.md", "m/real.md"],
      reaches: "n longer/deep/real.md",
    },
    {
      source: "n/x/s.md",
      target: "deep/real",
      paths: ["n/xy/deep/real.md", "m/deep/real.md"],
      reaches: "n/xy/deep/real.md",
    },
    { source: "A/B/s.md", target: "B.png", paths: ["A/B.png", "A/B/B.png"], reaches: "A/B.png" },
  ],
  "the shortest path": [
    { source: "n.md", target: "real", paths: ["a/Real.md", "b/c/real.md"], reaches: "a/Real.md" },
    {
      source: "top/sub/s.md",
      target: "real",
      paths: ["top/real.md", "m/real.md"],
      reaches: "m/real.md",
    },
    { source: "n/s.md", target: "ep/real", paths: ["m/deep/real.md"], reaches: "m/deep/real.md" },
    {
      source: "n.md",
      target: "Caf\u00e9",
      paths: ["abc/Caf\u00e9.md", "ab/Cafe\u0301.md"],
      reaches: "ab/Cafe\u0301.md",
    },
  ],
  "the one path that ./ or ../ names from the note's folder": [
    { source: "n/s.md", target: "./real", paths: ["real.md", "n/real.md"], reaches: "n/real.md" },
    {
      source: "n/s.md",
      target: "./real.png",
      paths: ["real.png", "n/real.png"],
      reaches: "n/real.png",
    },
    { source: "n/s.md", target: "./real", paths: ["real.md", "n/deep/real.md"], reaches: null },
    { source: "n/s.md", target: "./real", paths: ["m/real.md"], reaches: null },
    {
      source: "n/x/s.md",
      target: "../real",
      paths: ["real.md", "n/real.md", "n/x/real.md"],
      reaches: "n/real.md",
    },
    { source: "n/x/s.md", target: "../real.png", paths: ["real.png", "m/real.png"], reaches: null },
    {
      source: "n/x/s.md",
      target: "../REAL",
      paths: ["n/real.md", "m/REAL.md"],
      reaches: "n/real.md",
    },
    {
      source: "n/x/s.md",
      target: "../deep/real",
      paths: ["n/deep/real.md", "deep/real.md", "m/deep/real.md"],
      reaches: "n/deep/real.md",
    },
    { source: "n/x/s.md", target: "../deep/real", paths: ["m/deep/real.md"], reaches: null },
  ],
  "a root note's link once ./ or ../ ends at the vault root or climbs past it": [
    { source: "s.md", target: "../real", paths: ["real.md", "m/real.md"], reaches: "real.md" },
    { source: "s.md", target: "../real", paths: ["m/real.md"], reaches: "m/real.md" },
    { source: "s.md", target: "./real", paths: ["m/real.md"], reaches: "m/real.md" },
    { source: "n/s.md", target: "../real", paths: ["m/real.md"], reaches: "m/real.md" },
    { source: "n/s.md", target: "../../real", paths: ["real.md", "m/real.md"], reaches: "real.md" },
    {
      source: "n/s.md",
      target: "../../real",
      paths: ["mm/real.md", "n/deep/real.md"],
      reaches: "mm/real.md",
    },
    {
      source: "n/s.md",
      target: "../../m/real",
      paths: ["m/real.md", "n/m/real.md"],
      reaches: "m/real.md",
    },
    {
      source: "n/x/s.md",
      target: "../../deep/real",
      paths: ["m/deep/real.md"],
      reaches: "m/deep/real.md",
    },
    {
      source: "n/x/s.md",
      target: "../../../deep/real",
      paths: ["m/deep/real.md"],
      reaches: "m/deep/real.md",
    },
  ],
  "the one path that / names from the vault root": [
    { source: "n/s.md", target: "/real", paths: ["real.md", "n/real.md"], reaches: "real.md" },
    {
      source: "n/s.md",
      target: "/M/REAL",
      paths: ["m/real.md", "n/m/real.md"],
      reaches: "m/real.md",
    },
    {
      source: "n/s.md",
      target: "/m/pic.png",
      paths: ["m/pic.png", "n/m/pic.png"],
      reaches: "m/pic.png",
    },
    { source: "n/s.md", target: "/real", paths: ["m/real.md"], reaches: null },
    {
      source: "n/s.md",
      target: "/deep/real",
      paths: ["n/deep/real.md", "m/deep/real.md"],
      reaches: null,
    },
  ],
  "nothing for a .. or an empty segment after a name": [
    { source: "n/s.md", target: "x/../real", paths: ["real.md", "n/real.md"], reaches: null },
    { source: "n/s.md", target: "./x/../real", paths: ["n/real.md", "m/real.md"], reaches: null },
    { source: "n/s.md", target: ".//real", paths: ["n/real.md"], reaches: null },
    { source: "n/s.md", target: "n//real", paths: ["n/real.md"], reaches: null },
  ],
}

describe("a link reaches the file Obsidian reaches", () => {
  const measuredCases = Object.entries(MEASURED_LINKS).flatMap(([rule, measuredLinks]) => {
    return measuredLinks.map((measuredLink) => {
      const { source, target, paths } = measuredLink
      return {
        ...measuredLink,
        title: `${rule}: ${target} in ${source} beside ${paths.join(", ")}`,
      }
    })
  })

  // Obsidian's answer never depends on the order here, so neither may the server's.
  for (const { title, source, target, paths, reaches } of measuredCases) {
    it(title, () => {
      const reachedInBothOrders = [paths, paths.toReversed()].map((orderedPaths) => {
        const resolved = links.resolveNoteOrAsset({
          target,
          sourcePath: source,
          allPaths: orderedPaths.filter((path) => path.endsWith(".md")),
          allAssetPaths: orderedPaths.filter((path) => !path.endsWith(".md")),
        })
        return resolved?.path ?? null
      })

      expect(reachedInBothOrders).toEqual([reaches, reaches])
    })
  }

  it.each([
    {
      label: "a file with the link's accent and case under the note's folder",
      target: "\u00e9lan.png",
      sourcePath: "N/s.md",
      paths: ["Z/\u00c9lan.png", "N/sub/\u00e9lan.png"],
      expected: "N/sub/\u00e9lan.png",
    },
    {
      label: "a note under the note's folder over one with the other accent spelling",
      target: "Caf\u00e9",
      sourcePath: "N/s.md",
      paths: ["Z/Cafe\u0301.md", "N/sub/Caf\u00e9.md"],
      expected: "N/sub/Caf\u00e9.md",
    },
    {
      label: "a root file over a longer path, neither in the link's letter case",
      target: "\u00e9lan.png",
      sourcePath: "s.md",
      paths: ["A/\u00c9LAN.png", "\u00c9lan.png"],
      expected: "\u00c9lan.png",
    },
  ])("combines the rules with accents: $label", ({ target, sourcePath, paths, expected }) => {
    const resolved = links.resolveNoteOrAsset({
      target,
      sourcePath,
      allPaths: paths.filter((path) => path.endsWith(".md")),
      allAssetPaths: paths.filter((path) => !path.endsWith(".md")),
    })

    expect(resolved?.path).toBe(expected)
  })
})

// ── stripExtension ───────────────────────────────────────────────

describe("stripExtension", () => {
  it("strips the extension after the last dot in the filename", () => {
    expect(links.stripExtension("boards/Trip Route.canvas")).toBe("boards/Trip Route")
  })

  it("keeps the inner dots of a multi-dot filename", () => {
    expect(links.stripExtension("assets/photo.png.canvas")).toBe("assets/photo.png")
  })

  it("returns the path unchanged when the filename has no dot", () => {
    expect(links.stripExtension("assets/LICENSE")).toBe("assets/LICENSE")
  })

  it("treats a leading-dot file as having no extension", () => {
    expect(links.stripExtension("config/.hidden")).toBe("config/.hidden")
  })

  it("ignores dots in folder names", () => {
    expect(links.stripExtension("v1.2/note")).toBe("v1.2/note")
  })
})

// ── foldLinkText ────────────────────────────────────────────

describe("foldLinkText", () => {
  it("folds every final sigma in a text, whatever follows the capital sigma", () => {
    expect(links.foldLinkText("See [[ΟΣ]] and [x](ΟΣ.md)")).toBe("see [[οσ]] and [x](οσ.md)")
  })

  it("composes the accents of the lowercased text", () => {
    expect(links.foldLinkText("See [[CAFE\u0301]] and [[H\u0331]]")).toBe(
      "see [[caf\u00e9]] and [[\u1e96]]",
    )
  })

  it("lowercases a text with no sigma", () => {
    expect(links.foldLinkText("Café [[A]]")).toBe("café [[a]]")
  })

  it("keeps a lone surrogate beside a folded sigma", () => {
    const loneSurrogate = String.fromCharCode(0xd800)

    expect(links.foldLinkText(`${loneSurrogate}ΟΣ`)).toBe(`${loneSurrogate}οσ`)
  })
})

// ── pathToLinkName ───────────────────────────────────────────────

describe("pathToLinkName", () => {
  it("gives a link's text and its note's path one key", () => {
    expect([links.pathToLinkName("../Projects/Plan"), links.pathToLinkName("Plan.md")]).toEqual([
      "plan",
      "plan",
    ])
  })

  it("gives a capital Greek name with and without .md one key", () => {
    expect([links.pathToLinkName("ΟΔΟΣ"), links.pathToLinkName("ΟΔΟΣ.md")]).toEqual([
      "οδοσ",
      "οδοσ",
    ])
  })

  it("gives a name ending in a capital sigma and its lowercase spelling one key", () => {
    expect([links.pathToLinkName("ΟΔΟΣ"), links.pathToLinkName("οδοσ")]).toEqual(["οδοσ", "οδοσ"])
  })

  it("strips .md in any letter case", () => {
    expect(links.pathToLinkName("B.MD")).toBe("b")
  })

  it("gives a name's composed and decomposed spellings one key", () => {
    expect([
      links.pathToLinkName("Recipes/Cafe\u0301.md"),
      links.pathToLinkName("CAF\u00c9"),
    ]).toEqual(["caf\u00e9", "caf\u00e9"])
  })

  it("strips only one trailing .md", () => {
    expect(links.pathToLinkName("folder/Notes.md.md")).toBe("notes.md")
  })

  it("keeps a non-note file's extension", () => {
    expect(links.pathToLinkName("assets/Photo.PNG")).toBe("photo.png")
  })
})

// ── listLinkNamesReaching ──────────────────────────────────────────────

describe("listLinkNamesReaching", () => {
  it("gives a file's full name and its name without the extension", () => {
    expect(links.listLinkNamesReaching("Maps/Trip Route.canvas")).toEqual([
      "trip route.canvas",
      "trip route",
    ])
  })

  it("drops only the last of two extensions", () => {
    expect(links.listLinkNamesReaching("archive.tar.gz")).toEqual(["archive.tar.gz", "archive.tar"])
  })

  it("gives a note whose name ends in .md twice the name each spelling writes", () => {
    expect(links.listLinkNamesReaching("x.MD.md")).toEqual(["x.md", "x"])
  })
})

// ── resolveAsset ─────────────────────────────────────────────────

describe("resolveAsset", () => {
  const allAssetPaths = [
    "assets/photo.png",
    "boards/Trip Route.canvas",
    "deep/nested/assets/photo.png",
    "app/views/Inventory.base",
  ]

  it("resolves a bare file name in another letter case", () => {
    expect(
      links.resolveAsset({
        target: "sunset.png",
        allAssetPaths: ["photos/Sunset.png"],
      }),
    ).toBe("photos/Sunset.png")
  })

  it("resolves the end of an extensionless path in another letter case", () => {
    expect(
      links.resolveAsset({
        target: "views/Inventory",
        allAssetPaths: ["app/Views/Inventory.base"],
      }),
    ).toBe("app/Views/Inventory.base")
  })

  it("resolves a full path in another letter case", () => {
    expect(
      links.resolveAsset({
        target: "photos/sunset.png",
        allAssetPaths: ["photos/Sunset.png", "other/sunset.png"],
      }),
    ).toBe("photos/Sunset.png")
  })

  it("resolves a relative file path in another letter case", () => {
    expect(
      links.resolveAsset({
        target: "../Assets/Photo.png",
        allAssetPaths: ["assets/photo.png", "Notes/assets/photo.png"],
        sourcePath: "Notes/N.md",
      }),
    ).toBe("assets/photo.png")
  })

  it("resolves an extensionless full path in another letter case", () => {
    expect(
      links.resolveAsset({
        target: "Boards/trip route",
        allAssetPaths: ["boards/Trip Route.canvas", "boards/Trip Route Notes.canvas"],
      }),
    ).toBe("boards/Trip Route.canvas")
  })

  it("resolves an extensionless relative path in another letter case", () => {
    expect(
      links.resolveAsset({
        target: "../Boards/trip route",
        allAssetPaths: ["boards/Trip Route.canvas", "Notes/boards/Trip Route.canvas"],
        sourcePath: "Notes/N.md",
      }),
    ).toBe("boards/Trip Route.canvas")
  })

  it("resolves a bare extensionless name in another letter case", () => {
    expect(
      links.resolveAsset({
        target: "trip route",
        allAssetPaths: ["boards/Trip Route.canvas", "boards/Trip.canvas"],
      }),
    ).toBe("boards/Trip Route.canvas")
  })

  it("folds a second path list of the same length afresh after resolving against a first", () => {
    const target = "photos/sunset.png"

    expect(links.resolveAsset({ target, allAssetPaths: ["Photos/Sunset.png"] })).toBe(
      "Photos/Sunset.png",
    )
    expect(links.resolveAsset({ target, allAssetPaths: ["PHOTOS/sunset.png"] })).toBe(
      "PHOTOS/sunset.png",
    )
  })

  it("breaks a tie between two files that differ only in case in byte order", () => {
    const allAssetPaths = ["photo.png", "Photo.png"]
    const reachedInBothOrders = [allAssetPaths, allAssetPaths.toReversed()].map((orderedPaths) => {
      return links.resolveAsset({ target: "PHOTO.png", allAssetPaths: orderedPaths })
    })

    expect(reachedInBothOrders).toEqual(["Photo.png", "Photo.png"])
  })

  it.each([
    { label: "a letter in another case", written: "\u00e9clair", stored: "\u00c9clair" },
    { label: "a decomposed link", written: "E\u0301clair", stored: "\u00c9clair" },
    { label: "a decomposed file name", written: "\u00c9clair", stored: "E\u0301clair" },
    { label: "both differences", written: "e\u0301clair", stored: "\u00c9clair" },
  ])(
    "resolves $label in a non-ASCII name, however the link writes the path",
    ({ written, stored }) => {
      const allAssetPaths = [`Menu/Sweets/${stored}.png`, "Menu/Sweets/Eclair.png"]
      const targets = [
        `Menu/Sweets/${written}.png`,
        `../Sweets/${written}.png`,
        `Sweets/${written}.png`,
        `Menu/Sweets/${written}`,
        `../Sweets/${written}`,
        `Sweets/${written}`,
        written,
      ]

      expect(
        targets.map((target) => {
          return links.resolveAsset({ target, allAssetPaths, sourcePath: "Menu/Notes/source.md" })
        }),
      ).toEqual(targets.map(() => `Menu/Sweets/${stored}.png`))
    },
  )

  it.each([
    { label: "by path", target: "ΣΧΕΔΙΑ/ΧΑΡΤΗΣ" },
    { label: "by path in lowercase", target: "σχεδια/χαρτης" },
    { label: "by name in lowercase", target: "χαρτης" },
    { label: "with its extension in lowercase", target: "χαρτησ.pdf" },
  ])("resolves a link $label to a file name ending in a capital sigma", ({ target }) => {
    const allAssetPaths = ["Έργα/ΣΧΕΔΙΑ/ΧΑΡΤΗΣ.pdf"]

    expect(links.resolveAsset({ target, allAssetPaths })).toBe("Έργα/ΣΧΕΔΙΑ/ΧΑΡΤΗΣ.pdf")
  })

  it("prefers the shorter path over one in the link's own case, for a non-ASCII letter too", () => {
    expect(
      links.resolveAsset({
        target: "\u00e9clair.png",
        allAssetPaths: ["A/\u00c9clair.png", "B/sub/\u00e9clair.png"],
      }),
    ).toBe("A/\u00c9clair.png")
  })

  it("resolves an exact path with extension", () => {
    expect(links.resolveAsset({ target: "assets/photo.png", allAssetPaths })).toBe(
      "assets/photo.png",
    )
  })

  it("resolves a path relative to the source note's directory", () => {
    expect(
      links.resolveAsset({
        target: "../assets/photo.png",
        allAssetPaths,
        sourcePath: "Notes/Note.md",
      }),
    ).toBe("assets/photo.png")
  })

  it("resolves a full-filename suffix to the shortest match", () => {
    expect(links.resolveAsset({ target: "photo.png", allAssetPaths })).toBe("assets/photo.png")
  })

  it("measures an extensionless link's files with their extensions when picking the shortest path", () => {
    const paths = ["a/photo.canvas", "bb/photo.png"]
    expect(links.resolveAsset({ target: "photo", allAssetPaths: paths })).toBe("bb/photo.png")
  })

  it("prefers a full file name over a longer name that matches without its extension", () => {
    // "b/photo.png.canvas" also matches without its extension, but full file
    // names are tried first.
    const paths = ["b/photo.png.canvas", "a/photo.png"]
    expect(links.resolveAsset({ target: "photo.png", allAssetPaths: paths })).toBe("a/photo.png")
  })

  it("resolves an extensionless target by exact stem", () => {
    expect(links.resolveAsset({ target: "boards/Trip Route", allAssetPaths })).toBe(
      "boards/Trip Route.canvas",
    )
  })

  it("resolves an extensionless target relative to the source by stem", () => {
    expect(
      links.resolveAsset({
        target: "../boards/Trip Route",
        allAssetPaths,
        sourcePath: "Notes/N.md",
      }),
    ).toBe("boards/Trip Route.canvas")
  })

  it("resolves a bare-name stem to the shortest basename match", () => {
    const paths = ["deep/nested/photo.png", "a/photo.png"]
    expect(links.resolveAsset({ target: "photo", allAssetPaths: paths })).toBe("a/photo.png")
  })

  it("resolves a stem with folder segments as a suffix match", () => {
    expect(links.resolveAsset({ target: "views/Inventory", allAssetPaths })).toBe(
      "app/views/Inventory.base",
    )
  })

  it("resolves a multi-dot stem when no full-filename match exists", () => {
    expect(
      links.resolveAsset({
        target: "photo.png",
        allAssetPaths: ["assets/photo.png.canvas"],
      }),
    ).toBe("assets/photo.png.canvas")
  })

  it("breaks same-length stem ties lexicographically", () => {
    // Shortest first, then byte order, so the winner does not depend on the
    // array's order.
    const paths = ["a/photo.png", "a/photo.jpg"]
    expect(links.resolveAsset({ target: "photo", allAssetPaths: paths })).toBe("a/photo.jpg")
  })

  it("returns null when nothing matches", () => {
    expect(links.resolveAsset({ target: "missing.png", allAssetPaths })).toBeNull()
  })
})

// ── resolveNoteOrAsset ───────────────────────────────────────────

describe("resolveNoteOrAsset", () => {
  it.each([
    { label: "a bare name", target: "Note.MD" },
    { label: "a folder path", target: "folder/note.Md" },
    { label: "a relative path", target: "../Folder/Note.MD" },
  ])("resolves $label written with .md in another letter case to its note", ({ target }) => {
    expect(
      links.resolveNoteOrAsset({
        target,
        allPaths: ["Folder/Note.md", "Other/Notes.md"],
        allAssetPaths: ["Note.png"],
        sourcePath: "Inbox/source.md",
      }),
    ).toEqual({ kind: "note", path: "Folder/Note.md" })
  })

  it.each([
    { label: "by relative path", target: "README.MD", sourcePath: "one/index.md" },
    { label: "by vault path", target: "one/README.MD", sourcePath: "index.md" },
    { label: "in another letter case", target: "one/readme.MD", sourcePath: "index.md" },
  ])("keeps a link to a README.MD file $label over a README.md note", ({ target, sourcePath }) => {
    expect(
      links.resolveNoteOrAsset({
        target,
        allPaths: ["two/README.md", "sub/one/README.md"],
        allAssetPaths: ["one/README.MD"],
        sourcePath,
      }),
    ).toEqual({ kind: "asset", path: "one/README.MD" })
  })

  it("sends a link that names a note and a file in different accent forms to the note", () => {
    expect(
      links.resolveNoteOrAsset({
        target: "Cafe\u0301.png",
        allPaths: ["Caf\u00e9.png.md"],
        allAssetPaths: ["Cafe\u0301.png"],
      }),
    ).toEqual({ kind: "note", path: "Caf\u00e9.png.md" })
  })

  it("keeps [[x.MD]] on a note named x.MD.md beside x.md", () => {
    expect(
      links.resolveNoteOrAsset({
        target: "x.MD",
        allPaths: ["x.md", "deep/x.MD.md"],
        allAssetPaths: [],
      }),
    ).toEqual({ kind: "note", path: "deep/x.MD.md" })
  })

  const allAssetPaths = ["Trip Route.canvas", "assets/photo.png"]

  it("resolves to the note when a note and a file share the link's name", () => {
    expect(
      links.resolveNoteOrAsset({
        target: "Trip Route",
        allPaths: ["Trip Route.md"],
        allAssetPaths,
      }),
    ).toEqual({ kind: "note", path: "Trip Route.md" })
  })

  it("resolves to the file when no note matches", () => {
    expect(
      links.resolveNoteOrAsset({ target: "Trip Route", allPaths: ["Other.md"], allAssetPaths }),
    ).toEqual({ kind: "asset", path: "Trip Route.canvas" })
  })

  it("returns null when neither a note nor a file matches", () => {
    expect(
      links.resolveNoteOrAsset({ target: "missing", allPaths: ["Other.md"], allAssetPaths }),
    ).toBeNull()
  })

  it("resolves a relative link to a note or a file from the source note's folder", () => {
    const resolveFromSubfolder = (target: string): ReturnType<typeof links.resolveNoteOrAsset> => {
      return links.resolveNoteOrAsset({
        target,
        allPaths: ["x.md"],
        allAssetPaths,
        sourcePath: "a/note.md",
      })
    }

    expect(resolveFromSubfolder("../x")).toEqual({ kind: "note", path: "x.md" })
    expect(resolveFromSubfolder("../assets/photo.png")).toEqual({
      kind: "asset",
      path: "assets/photo.png",
    })
  })
})

// ── Resolver oracle ──────────────────────────────────────────────

/** Mulberry32, a small seeded generator, so every run draws the same corpus. */
const createSeededRandom = (seed: number): (() => number) => {
  // The generator's state, advanced on every draw.
  let state = seed

  return () => {
    state = (state + 0x6d2b79f5) | 0
    const mixed = Math.imul(state ^ (state >>> 15), 1 | state)
    const remixed = mixed ^ (mixed + Math.imul(mixed ^ (mixed >>> 7), 61 | mixed))
    return ((remixed ^ (remixed >>> 14)) >>> 0) / 4294967296
  }
}

/** A small pool, so paths that differ only in letter case or depth, and
 *  targets that hit them, come up often. "a" starts "ab", so a note in `a/` has
 *  files in `ab/` under its folder's text. The emoji is one code point but two
 *  UTF-16 units, so a resolver that measured paths in code points would pick a
 *  different shortest path. */
const SEGMENT_TOKENS = [
  "a",
  "A",
  "ab",
  "b",
  "É",
  "é",
  "E\u0301",
  "e\u0301",
  "ΟΣ",
  "ος",
  "ß",
  "SS",
  "ss",
  "x.y",
  "sub dir",
  "Photo",
  "photo",
  "😀",
]
/** "dir" ends "sub dir", so a target can start inside a folder's name. */
const TARGET_ONLY_TOKENS = ["..", ".", "", "dir"]

/** One name shared by many files, so its lookup has groups several levels deep. */
const SHARED_NAME = "shared"
const SHARED_NAME_COUNT = 200
const ASSET_EXTENSIONS = [".png", ".PNG", ".gif", ".canvas", ".md.png", ""]

const createCorpus = (seed: number) => {
  const random = createSeededRandom(seed)
  const pick = <Item>(items: readonly Item[]): Item => {
    const pickedItem = items[Math.floor(random() * items.length)]

    if (pickedItem === undefined) throw new Error("picked from an empty list")
    return pickedItem
  }
  const drawSegments = (tokens: readonly string[]): string[] => {
    return Array.from({ length: 1 + Math.floor(random() * 4) }, () => pick(tokens))
  }

  const drawPaths = (): string[] => [
    ...Array.from({ length: 300 }, () => drawSegments(SEGMENT_TOKENS).join("/")),
    ...Array.from({ length: SHARED_NAME_COUNT }, () => {
      return `${drawSegments(SEGMENT_TOKENS).join("/")}/${SHARED_NAME}`
    }),
  ]

  const notePaths = [...new Set(drawPaths().map((path) => `${path}.md`))]
  const assetPaths = [...new Set(drawPaths().map((path) => `${path}${pick(ASSET_EXTENSIONS)}`))]
  const targetTokens = [...SEGMENT_TOKENS, ...TARGET_ONLY_TOKENS, SHARED_NAME, SHARED_NAME]
  const sources: ReadonlyArray<{ sourcePath?: string }> = [
    {},
    { sourcePath: "note.md" },
    { sourcePath: "a/note.md" },
    { sourcePath: "A/b/note.md" },
    { sourcePath: "sub dir/x.y/note.md" },
  ]
  const lookups = Array.from({ length: 10_000 }, () => {
    const extension = random() < 0.5 ? pick(ASSET_EXTENSIONS) : pick(["", ".md", ".MD"])
    return { target: `${drawSegments(targetTokens).join("/")}${extension}`, ...pick(sources) }
  })
  return { notePaths, assetPaths, lookups }
}

/** The comparison takes about 2 s on an idle laptop and several times that
 *  while the full suite runs, which can exceed vitest's 5 s default. */
const ORACLE_TEST_TIMEOUT_MS = 30_000

describe("resolver oracle", () => {
  it(
    "resolve and resolveAsset match a scan of the rules on 10,000 seeded targets",
    () => {
      const { notePaths, assetPaths, lookups } = createCorpus(20261126)

      const disagreements = lookups.flatMap((lookup) => {
        const answers = {
          resolve: [
            links.resolve({ ...lookup, allPaths: notePaths }),
            linkResolverOracle.resolve({ ...lookup, allPaths: notePaths }),
          ],
          resolveAsset: [
            links.resolveAsset({ ...lookup, allAssetPaths: assetPaths }),
            linkResolverOracle.resolveAsset({ ...lookup, allAssetPaths: assetPaths }),
          ],
        }
        return Object.entries(answers)
          .filter(([, [answer, oracleAnswer]]) => answer !== oracleAnswer)
          .map(([resolver, [answer, oracleAnswer]]) => {
            return { resolver, ...lookup, answer, oracleAnswer }
          })
      })

      expect(disagreements).toEqual([])
    },
    ORACLE_TEST_TIMEOUT_MS,
  )

  it("the seeded corpus resolves 1,000 to 9,000 of its targets in both note and asset modes", () => {
    const { notePaths, assetPaths, lookups } = createCorpus(20261126)

    const resolvedNoteCount = lookups.filter((lookup) => {
      return links.resolve({ ...lookup, allPaths: notePaths }) !== null
    }).length
    const resolvedAssetCount = lookups.filter((lookup) => {
      return links.resolveAsset({ ...lookup, allAssetPaths: assetPaths }) !== null
    }).length

    // Both resolved and unresolved targets are common, so the comparison
    // above checks hits and misses alike.
    expect(resolvedNoteCount).toBeGreaterThan(1_000)
    expect(resolvedNoteCount).toBeLessThan(9_000)
    expect(resolvedAssetCount).toBeGreaterThan(1_000)
    expect(resolvedAssetCount).toBeLessThan(9_000)
  })
})

// ── Resolution cost ──────────────────────────────────────────────

/** The helper's path list grows eightfold, so a resolver that scans the list
 *  grows about 8x and one that reads a lookup stays about flat. Four sits
 *  between the two with room for scheduling noise. */
const LOOKUP_GROWTH_LIMIT = 4

describe("resolution cost against the path list", () => {
  it.each([
    { label: "unresolved note targets", variant: "notes", expectedResolvedCount: 0 },
    { label: "unresolved file targets", variant: "files", expectedResolvedCount: 0 },
    {
      label: "links to one shared name, each from a folder whose text starts half of the paths",
      variant: "same-name-own-folder",
      expectedResolvedCount: 1_999,
    },
    {
      label: "targets that end 500 different sets of the paths of one shared name",
      variant: "same-name-ending",
      expectedResolvedCount: 1_999,
    },
  ])(
    "resolves 1,999 $label against eight times the paths in about the same time",
    ({ variant, expectedResolvedCount }) => {
      const helperPath = new URL("./helpers/link-resolution-growth.ts", import.meta.url)
      const output = execFileSync(
        process.execPath,
        ["--import", "tsx", helperPath.pathname, variant],
        { encoding: "utf8", timeout: CHILD_DEADLINE_MS, killSignal: "SIGKILL" },
      )
      const { measurements } = JSON.parse(output)
      const [small, large] = measurements

      type Measurement = { pathCount: number; resolvedCount: number }

      expect(
        measurements.map(({ pathCount, resolvedCount }: Measurement) => {
          return { pathCount, resolvedCount }
        }),
      ).toEqual([
        { pathCount: 1_000, resolvedCount: expectedResolvedCount },
        { pathCount: 8_000, resolvedCount: expectedResolvedCount },
      ])
      expect(large.leastMs).toBeLessThanOrEqual(
        Math.max(TIMING_FLOOR_MS, small.leastMs) * LOOKUP_GROWTH_LIMIT,
      )
    },
    CHILD_TEST_TIMEOUT_MS,
  )
})

// ── Link-target limits ───────────────────────────────────────────

/** A target of exactly `bytes` bytes with a ".." after a name. */
const interleavedTarget = (bytes: number): string => {
  const body = `x${"/b/..".repeat(800)}/`
  return `${body}${"y".repeat(bytes - body.length)}`
}

/** A target of exactly `bytes` bytes whose ".." segments all lead. */
const leadingParentTarget = (bytes: number): string => {
  const parents = "../".repeat(2000)
  return `${parents}${"y".repeat(bytes - parents.length)}`
}

describe("link-target limits", () => {
  // A note 700 folders deep linking 1,050 folders down: a link Obsidian writes
  // from the current file, 4,204 bytes long.
  const deepSource = `${"s/".repeat(700)}source.md`
  const deepRelativeLink = `${"../".repeat(700)}${"a/".repeat(1050)}real`

  it("extracts a 4,095-byte target of any shape and skips a 4,096-byte one with a '..' after a name", () => {
    const kept = interleavedTarget(4095)

    expect(links.extractFromBody(`[[${kept}]] [[${interleavedTarget(4096)}]]`)).toEqual([kept])
  })

  it("extracts a 10,236-byte target whose '..' segments all lead and skips a 10,237-byte one", () => {
    const kept = leadingParentTarget(10_236)

    expect(links.extractFromBody(`[[${kept}]]\n[[${leadingParentTarget(10_237)}]]`)).toEqual([kept])
  })

  it("ignores '.' and empty segments when checking that a target's '..' segments all lead", () => {
    const kept = `.//${leadingParentTarget(8000)}`

    expect(links.extractFromBody(`[[${kept}]] [[${interleavedTarget(4096)}]]`)).toEqual([kept])
  })

  it("measures a target in UTF-8 bytes, so 2,052 UTF-16 units of 4,096 bytes are skipped", () => {
    const multiByteTarget = `xx/b/../${"é".repeat(2044)}`

    expect(multiByteTarget.length).toBe(2052)
    expect(Buffer.byteLength(multiByteTarget)).toBe(4096)
    expect(links.extractFromBody(`[[${multiByteTarget}]] [[kept]]`)).toEqual(["kept"])
  })

  it("measures a markdown link target after percent-decoding it", () => {
    const encodedTarget = `${"%41".repeat(1400)}/b/../x.md`

    expect(
      links.extractFromBody(`[a](${encodedTarget}) [b](${interleavedTarget(4096)}.md)`),
    ).toEqual([`${"A".repeat(1400)}/b/../x.md`])
  })

  it("skips a frontmatter wikilink over the limit", () => {
    const kept = interleavedTarget(4095)

    expect(
      links.extractFromFrontmatter({ related: [`[[${interleavedTarget(4096)}]]`, `[[${kept}]]`] }),
    ).toEqual([kept])
  })

  it("resolve finds a 4,204-byte link from a note 700 folders deep", () => {
    const deepNote = `${"a/".repeat(1050)}real.md`

    expect(Buffer.byteLength(deepRelativeLink)).toBe(4204)
    expect(
      links.resolve({ target: deepRelativeLink, allPaths: [deepNote], sourcePath: deepSource }),
    ).toBe(deepNote)
  })

  it("resolveAsset finds a 4,208-byte link to a file from a note 700 folders deep", () => {
    const deepFile = `${"a/".repeat(1050)}real.png`

    expect(
      links.resolveAsset({
        target: `${deepRelativeLink}.png`,
        allAssetPaths: [deepFile],
        sourcePath: deepSource,
      }),
    ).toBe(deepFile)
  })

  it("resolve finds no note for a 4,096-byte target with a '..' after a name, even at its exact path", () => {
    const allPaths = [`${interleavedTarget(4095)}.md`, `${interleavedTarget(4096)}.md`]

    expect(links.resolve({ target: interleavedTarget(4095), allPaths })).toBe(allPaths[0])
    expect(links.resolve({ target: interleavedTarget(4096), allPaths })).toBeNull()
  })

  it("resolveAsset finds no file for a 4,096-byte target with a '..' after a name, even at its exact path", () => {
    const allAssetPaths = [interleavedTarget(4095), interleavedTarget(4096)]

    expect(links.resolveAsset({ target: interleavedTarget(4095), allAssetPaths })).toBe(
      allAssetPaths[0],
    )
    expect(links.resolveAsset({ target: interleavedTarget(4096), allAssetPaths })).toBeNull()
  })

  it("draws the any-shape limit where the tool path guard does, so the two path limits stay equal", () => {
    const fitsPathGuard = (path: string): boolean => {
      try {
        assertPathWithinMaxLength(path)
        return true
      } catch (error) {
        if (error instanceof PathTooLongError) return false
        throw error
      }
    }
    const boundaryTargets = [interleavedTarget(4095), interleavedTarget(4096)]

    expect(boundaryTargets.map(fitsPathGuard)).toEqual([true, false])
    expect(boundaryTargets.map(links.isWithinLinkTargetLimit)).toEqual([true, false])
  })

  it(
    "skips 2,000 targets over the link-target limit in time linear in their count, keeping a short one",
    () => {
      const helperPath = new URL("./helpers/link-target-growth.ts", import.meta.url)
      const output = execFileSync(
        process.execPath,
        ["--import", "tsx", helperPath.pathname, "extract"],
        { encoding: "utf8", timeout: CHILD_DEADLINE_MS, killSignal: "SIGKILL" },
      )
      const { measurements } = JSON.parse(output)
      const [small, large] = measurements

      expect(
        measurements.map(({ count, kept }: { count: number; kept: string[] }) => ({ count, kept })),
      ).toEqual([
        { count: 250, kept: ["kept.md"] },
        { count: 2_000, kept: ["kept.md"] },
      ])
      expect(large.leastMs).toBeLessThanOrEqual(
        Math.max(TIMING_FLOOR_MS, small.leastMs) * 8 * LINEAR_GROWTH_ALLOWANCE,
      )
    },
    CHILD_TEST_TIMEOUT_MS,
  )
})

// ── Destination encoder round trip ───────────────────────────────

/** Characters the destination encoder treats specially, between plain ones.
 *  `#`, `:` and a no-break space are left out, and so is whitespace at a
 *  name's edges: encodeMarkdownDestination's docstring lists them as having
 *  no spelling. */
const NAME_CHARACTERS = [
  "a",
  "B",
  "1",
  " ",
  "\t",
  "_",
  "~",
  "=",
  "&",
  '"',
  "'",
  "(",
  ")",
  "<",
  ">",
  "%",
  "\\",
  "[",
  "]",
  "*",
  "$",
  "`",
  "!",
  ".",
  "é",
  "😀",
]

/** How many names the round trip draws, enough to reach the neighbour rules
 *  (a `_` before punctuation, a letter after `&`, runs of `~` or `=`) often. */
const ROUND_TRIP_NAME_COUNT = 20_000

const drawName = (random: () => number): string => {
  const length = 1 + Math.floor(random() * 12)
  const characters = Array.from({ length }, () => {
    return NAME_CHARACTERS[Math.floor(random() * NAME_CHARACTERS.length)] ?? "a"
  })
  return `${characters.join("").trim() || "a"}.md`
}

describe("markdown destination encoder round trip", () => {
  it("writes 20,000 seeded names in both destination forms that extractFromBody reads back", () => {
    const random = createSeededRandom(845)
    const names = Array.from({ length: ROUND_TRIP_NAME_COUNT }, () => drawName(random))
    const destinationForms = ["bare", "angle"] as const
    const failures = names.flatMap((name) => {
      return destinationForms.flatMap((destinationForm) => {
        const encoded = links.encodeMarkdownDestination(name, destinationForm)
        // The encoder writes what goes between an angle destination's brackets.
        const written = destinationForm === "angle" ? `[x](<${encoded}>)` : `[x](${encoded})`
        const readBack = links.extractFromBody(written)
        return readBack.length === 1 && readBack[0] === name ? [] : [{ name, written, readBack }]
      })
    })

    expect(failures).toEqual([])
  })

  // A raw tab inside a destination reads back as the same name, so the round
  // trip alone would pass if the encoder stopped encoding control characters.
  it.each([
    { label: "a tab", character: String.fromCharCode(0x09), encoded: "%09" },
    { label: "a C0 control character", character: String.fromCharCode(0x01), encoded: "%01" },
    { label: "DEL", character: String.fromCharCode(0x7f), encoded: "%7F" },
  ])("percent-encodes $label in both destination forms", ({ character, encoded }) => {
    const name = `a${character}b.md`

    expect(links.encodeMarkdownDestination(name, "angle")).toBe(`a${encoded}b.md`)
    expect(links.encodeMarkdownDestination(name, "bare")).toBe(`a${encoded}b.md`)
  })
})
