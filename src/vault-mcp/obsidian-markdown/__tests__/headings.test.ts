import { describe, it, expect } from "vitest"
import {
  parseHeadings,
  findHeading,
  findEndBeforeTrailingComment,
  linesBeforeFirstHeading,
} from "../headings.js"
import { splitIntoLines } from "../lines.js"
import commentVectors from "./fixtures/obsidian-comment-vectors.json" with { type: "json" }
import headingVectors from "./fixtures/obsidian-heading-vectors.json" with { type: "json" }

describe("parseHeadings", () => {
  it("parses H1–H6 with each section spanning to the next same-or-higher heading", () => {
    const lines = [
      "# Top", // 0
      "intro", // 1
      "## Sub A", // 2
      "a body", // 3
      "## Sub B", // 4
      "b body", // 5
    ]
    const headings = parseHeadings(lines)
    // "Top" (H1) has no later H1-or-higher heading, so its span runs to EOF
    // and includes both H2 children. Each H2 stops at the next H2.
    expect(headings).toEqual([
      { text: "Top", level: 1, startLine: 0, bodyStartLine: 1, bodyEndLine: 6 },
      {
        text: "Sub A",
        level: 2,
        startLine: 2,
        bodyStartLine: 3,
        bodyEndLine: 4,
      },
      {
        text: "Sub B",
        level: 2,
        startLine: 4,
        bodyStartLine: 5,
        bodyEndLine: 6,
      },
    ])
  })

  it("includes child headings in a parent section's span", () => {
    const lines = ["## Parent", "x", "### Child", "y", "## Sibling", "z"]
    const parent = parseHeadings(lines).find((heading) => heading.text === "Parent")
    // bodyEndLine stops at "## Sibling" (line 4), so "### Child" is included.
    expect(parent).toEqual({
      text: "Parent",
      level: 2,
      startLine: 0,
      bodyStartLine: 1,
      bodyEndLine: 4,
    })
  })

  it("ignores ATX headings inside fenced code blocks", () => {
    const lines = ["# Real", "```", "# Not a heading", "```", "## Also real"]
    const headingTexts = parseHeadings(lines).map((heading) => heading.text)
    expect(headingTexts).toEqual(["Real", "Also real"])
  })

  it("ignores ATX headings inside a blockquoted fenced code block", () => {
    const lines = ["# Real", "> ```", "> ## Not a heading", "> ```", "## Also real"]
    expect(parseHeadings(lines).map((heading) => heading.text)).toEqual(["Real", "Also real"])
  })

  it("recognizes a heading after a blockquoted fence implicitly closes", () => {
    const lines = ["> ```", "> ## Hidden inside fence", "## Visible after implicit close"]
    expect(parseHeadings(lines).map((heading) => heading.text)).toEqual([
      "Visible after implicit close",
    ])
  })

  it("ignores ATX headings inside an indented fenced code block (CommonMark §4.5)", () => {
    // The fence is indented 3 spaces — recognized via the shared lines.ts fence
    // grammar. The previous heading-local matcher required column 0, so it would
    // have mis-parsed "# Not a heading" here as a real heading.
    const lines = ["# Real", "   ```", "# Not a heading", "   ```", "## Also real"]
    expect(parseHeadings(lines).map((heading) => heading.text)).toEqual(["Real", "Also real"])
  })

  // ── CommonMark §4.2 parity ────────────────────────────────────

  it("parses a heading with a tab separator", () => {
    const headings = parseHeadings(["##\tTitle"])
    expect(headings).toEqual([
      {
        text: "Title",
        level: 2,
        startLine: 0,
        bodyStartLine: 1,
        bodyEndLine: 1,
      },
    ])
  })

  it("parses headings with 1-3 leading spaces", () => {
    const headings = parseHeadings([
      " # One", // 0
      "  ## Two", // 1
      "   ### Three", // 2
    ])
    expect(headings).toEqual([
      { text: "One", level: 1, startLine: 0, bodyStartLine: 1, bodyEndLine: 3 },
      { text: "Two", level: 2, startLine: 1, bodyStartLine: 2, bodyEndLine: 3 },
      {
        text: "Three",
        level: 3,
        startLine: 2,
        bodyStartLine: 3,
        bodyEndLine: 3,
      },
    ])
  })

  it("parses a heading with leading spaces and tab separator", () => {
    const headings = parseHeadings(["  ##\tTitle"])
    expect(headings).toEqual([
      {
        text: "Title",
        level: 2,
        startLine: 0,
        bodyStartLine: 1,
        bodyEndLine: 1,
      },
    ])
  })

  it("does not parse a heading with 4+ leading spaces (indented code block)", () => {
    expect(parseHeadings(["    ## Title"])).toEqual([])
  })

  it("parses an empty heading (hashes only, no separator or text)", () => {
    const headings = parseHeadings(["##"])
    expect(headings).toEqual([
      {
        text: "",
        level: 2,
        startLine: 0,
        bodyStartLine: 1,
        bodyEndLine: 1,
      },
    ])
  })

  it("parses an empty heading with trailing space (separator but no text)", () => {
    const headings = parseHeadings(["## "])
    expect(headings).toEqual([
      {
        text: "",
        level: 2,
        startLine: 0,
        bodyStartLine: 1,
        bodyEndLine: 1,
      },
    ])
  })

  it("does not parse hashes followed by text without a separator", () => {
    expect(parseHeadings(["##NoSpace"])).toEqual([])
  })

  it("strips trailing closing hashes from heading text", () => {
    const headings = parseHeadings(["## Title ##"])
    const headingTexts = headings.map((heading) => heading.text)
    expect(headingTexts).toEqual(["Title"])
  })

  it("stops the final section before a trailing Kanban %% settings block", () => {
    const lines = [
      "## Active", // 0
      "- card", // 1
      "", // 2
      "%% kanban:settings", // 3
      "{}", // 4
      "%%", // 5
    ]
    // bodyEndLine absorbs the blank line before %% → ends at line 2.
    const headings = parseHeadings(lines)
    expect(headings[0]?.bodyEndLine).toBe(2)
  })

  it("returns an empty array when there are no headings", () => {
    expect(parseHeadings(["just", "prose"])).toEqual([])
  })

  // ── comment-block awareness ───────────────────────────────────

  it("ignores headings inside a %% %% comment block", () => {
    const lines = ["# Real", "%%", "## Hidden", "%%", "## Also real"]
    expect(parseHeadings(lines).map((heading) => heading.text)).toEqual(["Real", "Also real"])
  })

  it("recognizes a heading after a comment block closes", () => {
    const lines = ["%%", "## Hidden", "%%", "## Visible"]
    expect(parseHeadings(lines).map((heading) => heading.text)).toEqual(["Visible"])
  })

  it("does not open a fence inside a comment block", () => {
    const lines = ["%%", "```", "## Hidden inside comment", "```", "%%", "## Visible"]
    expect(parseHeadings(lines).map((heading) => heading.text)).toEqual(["Visible"])
  })

  it("ignores a heading inside a single-line inline comment", () => {
    const lines = ["# Real", "%% ## Hidden %%", "## Also real"]
    expect(parseHeadings(lines).map((heading) => heading.text)).toEqual(["Real", "Also real"])
  })

  it("ignores headings inside an unclosed comment running to EOF", () => {
    const lines = ["# Real", "%%", "## Hidden by unclosed comment", "## Also hidden"]
    expect(parseHeadings(lines).map((heading) => heading.text)).toEqual(["Real"])
  })

  it("does not toggle comment state inside a fenced code block", () => {
    const lines = ["```", "%%", "## Hidden inside fence", "%%", "```", "## Real"]
    expect(parseHeadings(lines).map((heading) => heading.text)).toEqual(["Real"])
  })

  it.each(commentVectors)("reads the headings Obsidian reads: $label", ({ input, headings }) => {
    const parsedHeadings = parseHeadings(splitIntoLines(input))

    expect(parsedHeadings.map((heading) => `${"#".repeat(heading.level)} ${heading.text}`)).toEqual(
      headings,
    )
  })

  it.each([
    { label: "a bullet with a tab after its marker", listLine: "-\tItem" },
    { label: "a numbered item with a tab after its marker", listLine: "1.\tItem" },
    { label: "a numbered item with a parenthesis", listLine: "1) Item" },
    { label: "an empty bullet", listLine: "-" },
  ])("does not read $label above a --- rule as a setext heading", ({ listLine }) => {
    const lines = [listLine, "---", "## Real"]
    expect(parseHeadings(lines).map((heading) => heading.text)).toEqual(["Real"])
  })

  it.each([
    { label: "bold text", textLine: "**Bold**" },
    { label: "a number with a decimal point", textLine: "1.5 release" },
  ])("reads $label above a --- line as a setext heading, not as a list item", ({ textLine }) => {
    const lines = [textLine, "---", "## Real"]
    expect(parseHeadings(lines).map((heading) => heading.text)).toEqual([textLine, "Real"])
  })

  it.each([
    { label: "an indented comment line", commentLine: "  %% private note %%" },
    { label: "a comment line with trailing spaces", commentLine: "%% private note %%  " },
    { label: "a line of two comments", commentLine: "%% private %% %% note %%" },
    { label: "a comment line with a percent sign in it", commentLine: "%% 50% done %%" },
  ])("does not read $label above a --- rule as a setext heading", ({ commentLine }) => {
    const lines = ["- [ ] Task", commentLine, "---", "## Real"]
    expect(parseHeadings(lines).map((heading) => heading.text)).toEqual(["Real"])
  })

  // ── setext heading support (CommonMark §4.3) ─────────────────

  it("parses a setext H1 heading (=== underline)", () => {
    const headings = parseHeadings(["Title", "==="])
    expect(headings).toEqual([
      {
        text: "Title",
        level: 1,
        startLine: 0,
        bodyStartLine: 2,
        bodyEndLine: 2,
      },
    ])
  })

  it("parses a setext H2 heading (--- underline)", () => {
    const headings = parseHeadings(["Title", "---"])
    expect(headings).toEqual([
      {
        text: "Title",
        level: 2,
        startLine: 0,
        bodyStartLine: 2,
        bodyEndLine: 2,
      },
    ])
  })

  it.each(headingVectors)("reads the setext headings Obsidian reads: $label", (vector) => {
    const parsedHeadings = parseHeadings(splitIntoLines(vector.input))

    expect(parsedHeadings.map((heading) => `${"#".repeat(heading.level)} ${heading.text}`)).toEqual(
      vector.headings,
    )
  })

  // Obsidian reads no heading in these. A stray `$$` hides the text below it
  // there, and here a replace of the section above would then delete that text.
  it.each([
    {
      label: "a # heading and the setext heading below it, between two $$ lines",
      lines: ["$$", "# Real", "Title", "-", "$$"],
      expected: ["# Real", "## Title"],
    },
    {
      label: "a heading with a longer underline between two $$ lines",
      lines: ["$$", "Title", "---", "text", "$$"],
      expected: ["## Title"],
    },
    {
      label: "a heading with an underline of two hyphens between two $$ lines",
      lines: ["$$", "Title", "--", "text", "$$"],
      expected: ["## Title"],
    },
    {
      label: "a heading above a single hyphen, between two lines with one $ each",
      lines: ["$5 fee", "Title", "-", "or 6$"],
      expected: ["## Title"],
    },
    {
      label: "a heading above a single hyphen, below a $$ that never closes",
      lines: ["$$ cheap", "Title", "-", "text"],
      expected: ["## Title"],
    },
    {
      label: "a heading above a single equals sign, with a blank line below the $$",
      lines: ["$$", "", "Title", "=", "text", "$$"],
      expected: ["# Title"],
    },
    {
      label: "a heading above a single equals sign, with a code block below the $$",
      lines: ["$$", "```", "code", "```", "Title", "=", "text", "$$"],
      expected: ["# Title"],
    },
    {
      label: "a heading above a single equals sign, with a comment block below the $$",
      lines: ["$$", "%%", "note", "%%", "Title", "=", "text", "$$"],
      expected: ["# Title"],
    },
  ])("keeps $label, unlike Obsidian", ({ lines, expected }) => {
    const headings = parseHeadings(lines)
    expect(headings.map((heading) => `${"#".repeat(heading.level)} ${heading.text}`)).toEqual(
      expected,
    )
  })

  it("parses a single-character = underline as H1", () => {
    expect(parseHeadings(["Title", "="])).toEqual([
      {
        text: "Title",
        level: 1,
        startLine: 0,
        bodyStartLine: 2,
        bodyEndLine: 2,
      },
    ])
  })

  it("parses a single-character - underline as H2", () => {
    expect(parseHeadings(["Title", "-"])).toEqual([
      {
        text: "Title",
        level: 2,
        startLine: 0,
        bodyStartLine: 2,
        bodyEndLine: 2,
      },
    ])
  })

  it("reads a line of four million rule characters and text as a setext heading", () => {
    const headings = parseHeadings([`${"*".repeat(4_000_000)}x`, "---", "## Next"])
    expect(headings.map(({ level, startLine }) => ({ level, startLine }))).toEqual([
      { level: 2, startLine: 0 },
      { level: 2, startLine: 2 },
    ])
  })

  it("does not parse --- after a blank line as setext (thematic break)", () => {
    expect(parseHeadings(["Text", "", "---"])).toEqual([])
  })

  it("does not parse --- as the first line as setext", () => {
    expect(parseHeadings(["---", "body"])).toEqual([])
  })

  // Obsidian's metadata cache finds no heading in these; a thematic break is
  // never paragraph text, so the --- below it is a second break
  it.each([
    { label: "***", breakLine: "***" },
    { label: "___", breakLine: "___" },
    { label: "---", breakLine: "---" },
    { label: "* * *", breakLine: "* * *" },
    { label: "_ _ _", breakLine: "_ _ _" },
  ])("does not read a $label thematic break over a --- line as a heading", ({ breakLine }) => {
    expect(parseHeadings(["intro", "", breakLine, "---"])).toEqual([])
  })

  it("reads a heading made only of closing hashes as an empty heading, as Obsidian does", () => {
    expect(parseHeadings(["### ###", "body"])).toEqual([
      { text: "", level: 3, startLine: 0, bodyStartLine: 1, bodyEndLine: 2 },
    ])
  })

  it("keeps a # that is part of the heading text", () => {
    expect(parseHeadings(["## C#", "## Title #x"]).map((heading) => heading.text)).toEqual([
      "C#",
      "Title #x",
    ])
  })

  it("does not parse a setext underline indented by four spaces", () => {
    expect(parseHeadings(["Title", "    ==="])).toEqual([])
  })

  it("ignores setext underlines inside a fenced code block", () => {
    const lines = ["```", "Title", "===", "```", "## Real"]
    expect(parseHeadings(lines).map((heading) => heading.text)).toEqual(["Real"])
  })

  it("ignores setext underlines inside a comment block", () => {
    const lines = ["%%", "Title", "===", "%%", "## Real"]
    expect(parseHeadings(lines).map((heading) => heading.text)).toEqual(["Real"])
  })

  it("parses adjacent setext headings", () => {
    // H2 is a child of H1, so H1's body spans to EOF (includes the H2).
    const headings = parseHeadings(["H1 Title", "===", "H2 Title", "---"])
    expect(headings).toEqual([
      {
        text: "H1 Title",
        level: 1,
        startLine: 0,
        bodyStartLine: 2,
        bodyEndLine: 4,
      },
      {
        text: "H2 Title",
        level: 2,
        startLine: 2,
        bodyStartLine: 4,
        bodyEndLine: 4,
      },
    ])
  })

  it("parses mixed ATX and setext headings with correct spans", () => {
    const lines = [
      "# ATX H1", // 0
      "body", // 1
      "Setext H2", // 2
      "---", // 3
      "more body", // 4
    ]
    const headings = parseHeadings(lines)
    expect(headings).toEqual([
      {
        text: "ATX H1",
        level: 1,
        startLine: 0,
        bodyStartLine: 1,
        bodyEndLine: 5,
      },
      {
        text: "Setext H2",
        level: 2,
        startLine: 2,
        bodyStartLine: 4,
        bodyEndLine: 5,
      },
    ])
  })

  it("does not parse ATX heading followed by === as setext", () => {
    const headings = parseHeadings(["## ATX Title", "==="])
    expect(headings).toEqual([
      {
        text: "ATX Title",
        level: 2,
        startLine: 0,
        bodyStartLine: 1,
        bodyEndLine: 2,
      },
    ])
  })

  it("trims whitespace from setext heading text", () => {
    expect(parseHeadings(["  Padded Title  ", "==="])).toEqual([
      {
        text: "Padded Title",
        level: 1,
        startLine: 0,
        bodyStartLine: 2,
        bodyEndLine: 2,
      },
    ])
  })

  it("spans a setext heading body to the next same-or-higher heading", () => {
    const lines = [
      "Section A", // 0
      "===", // 1
      "body a", // 2
      "Section B", // 3
      "---", // 4
      "body b", // 5
    ]
    expect(parseHeadings(lines)).toEqual([
      {
        text: "Section A",
        level: 1,
        startLine: 0,
        bodyStartLine: 2,
        bodyEndLine: 6,
      },
      {
        text: "Section B",
        level: 2,
        startLine: 3,
        bodyStartLine: 5,
        bodyEndLine: 6,
      },
    ])
  })
})

describe("linesBeforeFirstHeading", () => {
  const regionOf = (lines: readonly string[]): readonly string[] => {
    return linesBeforeFirstHeading(lines, parseHeadings(lines))
  }

  it("returns the lines above the first heading", () => {
    expect(regionOf(["Intro.", "", "## Section", "body"])).toEqual(["Intro.", ""])
  })

  it("returns nothing when the first line is a heading", () => {
    expect(regionOf(["# Title", "", "body"])).toEqual([])
  })

  it("returns the whole body when the note has no headings", () => {
    expect(regionOf(["Just prose.", "", "more"])).toEqual(["Just prose.", "", "more"])
  })

  it("stops at the first heading whatever its level", () => {
    // A deeper heading first, then a shallower one — so "first of any level"
    // is really under test, not "first H1" or "first H2".
    expect(regionOf(["intro", "###### Deep", "# Later"])).toEqual(["intro"])
  })

  it("keeps a heading inside a fenced code block in the region", () => {
    const lines = ["```md", "## Example", "```", "", "Prose", "", "## Real"]
    expect(regionOf(lines)).toEqual(["```md", "## Example", "```", "", "Prose", ""])
  })

  it("keeps a heading inside a comment block in the region", () => {
    const lines = ["%%", "# Draft", "%%", "", "Prose", "## Real"]
    expect(regionOf(lines)).toEqual(["%%", "# Draft", "%%", "", "Prose"])
  })

  it("stops before a trailing comment block when the note has no headings", () => {
    // An empty Kanban board has no lanes yet, only its settings block. Running
    // to EOF here would report the settings JSON as body content.
    const lines = ["", "%% kanban:settings", "```json", "{}", "```", "%%", ""]
    expect(regionOf(lines)).toEqual([])
  })

  it("keeps a non-trailing comment block in the region", () => {
    const lines = ["%% note %%", "", "Prose", "", "## S"]
    expect(regionOf(lines)).toEqual(["%% note %%", "", "Prose", ""])
  })

  it("returns nothing for an empty line array", () => {
    expect(regionOf([])).toEqual([])
  })

  it("does not trim a blank-only region", () => {
    // Blank-suppression is the consumer's call, not this parser's.
    expect(regionOf(["", "   ", "\t"])).toEqual(["", "   ", "\t"])
  })

  it("stops at a heading with leading spaces", () => {
    expect(regionOf(["intro", "  ## Section"])).toEqual(["intro"])
  })

  it("stops at a heading with a tab separator", () => {
    expect(regionOf(["intro", "##\tSection"])).toEqual(["intro"])
  })

  it("stops at an empty heading (no separator or text)", () => {
    expect(regionOf(["intro", "##"])).toEqual(["intro"])
  })

  it("stops at a setext heading", () => {
    expect(regionOf(["intro", "Section", "===", "body"])).toEqual(["intro"])
  })

  it("returns nothing when the first line is a setext heading's text line", () => {
    expect(regionOf(["Title", "===", "body"])).toEqual([])
  })

  it("finds no heading boundary in raw CRLF lines", () => {
    // Callers normalize with splitIntoLines first. HEADING_REGEX uses `(.*)`,
    // where `.` excludes CR, so "## S\r" is no heading and the whole body
    // reads as leading content.
    const lines = "intro\r\n## S\r\n".split("\n")
    expect(regionOf(lines)).toEqual(["intro\r", "## S\r", ""])
  })
})

describe("findHeading", () => {
  const headings = parseHeadings(["# Board", "## Active", "## Done", "### Active"])

  it("returns the single matching heading", () => {
    expect(findHeading({ headings, text: "Board", bodyStartFileLine: 0 }).level).toBe(1)
  })

  it("disambiguates duplicate text by level", () => {
    expect(findHeading({ headings, text: "Active", level: 3, bodyStartFileLine: 0 }).level).toBe(3)
  })

  it("throws and lists available headings when none match", () => {
    expect(() => findHeading({ headings, text: "Missing", bodyStartFileLine: 0 })).toThrow(
      new Error(
        'heading not found: "Missing". Available headings: # Board, ## Active, ## Done, ### Active',
      ),
    )
  })

  describe("the list of available headings", () => {
    /** `count` H2 lines, "## Heading 1" through "## Heading <count>". */
    const numberedHeadingLines = (count: number): string[] => {
      return Array.from({ length: count }, (_, index) => `## Heading ${index + 1}`)
    }

    /** A call, for `toThrow`, that looks up "Missing" among `count` numbered headings. */
    const findMissingHeadingAmong = (count: number): (() => void) => {
      return () => {
        findHeading({
          headings: parseHeadings(numberedHeadingLines(count)),
          text: "Missing",
          bodyStartFileLine: 0,
        })
      }
    }

    it("says (none) when the note has no headings", () => {
      expect(findMissingHeadingAmong(0)).toThrow(
        new Error('heading not found: "Missing". Available headings: (none)'),
      )
    })

    it("lists all 30 headings with no count when the note has exactly 30", () => {
      expect(findMissingHeadingAmong(30)).toThrow(
        new Error(
          `heading not found: "Missing". Available headings: ${numberedHeadingLines(30).join(", ")}`,
        ),
      )
    })

    it("lists the first 30 headings and the total when the note has 31", () => {
      expect(findMissingHeadingAmong(31)).toThrow(
        new Error(
          `heading not found: "Missing". Available headings (first 30 of 31): ${numberedHeadingLines(30).join(", ")}`,
        ),
      )
    })

    it("lists the first 30 headings and the total when the note has 202", () => {
      expect(findMissingHeadingAmong(202)).toThrow(
        new Error(
          `heading not found: "Missing". Available headings (first 30 of 202): ${numberedHeadingLines(30).join(", ")}`,
        ),
      )
    })
  })

  it("throws ambiguous when more than one heading matches", () => {
    expect(() => findHeading({ headings, text: "Active", bodyStartFileLine: 0 })).toThrow(
      new Error(
        'ambiguous heading: "Active" matches 2 sections: ## Active (line 2), ### Active (line 4)',
      ),
    )
  })

  it("names file lines in the ambiguity error when the body starts below a properties block", () => {
    expect(() => findHeading({ headings, text: "Active", bodyStartFileLine: 3 })).toThrow(
      new Error(
        'ambiguous heading: "Active" matches 2 sections: ## Active (line 5), ### Active (line 7)',
      ),
    )
  })

  it("throws ambiguous for same-level matches, naming each one's line", () => {
    const sameLevelHeadings = parseHeadings(["# Board", "## Active", "## Done", "## Active"])
    expect(() => {
      findHeading({ headings: sameLevelHeadings, text: "Active", bodyStartFileLine: 0 })
    }).toThrow(
      new Error(
        'ambiguous heading: "Active" matches 2 sections: ## Active (line 2), ## Active (line 4)',
      ),
    )
  })

  it("throws when the heading text is empty or whitespace", () => {
    expect(() => findHeading({ headings, text: "   ", bodyStartFileLine: 0 })).toThrow(
      new Error("heading cannot be empty"),
    )
  })

  it("resolves a setext heading by text and level", () => {
    const mixedHeadings = parseHeadings(["# ATX", "Setext Title", "---"])
    expect(
      findHeading({ headings: mixedHeadings, text: "Setext Title", bodyStartFileLine: 0 }),
    ).toEqual({
      text: "Setext Title",
      level: 2,
      startLine: 1,
      bodyStartLine: 3,
      bodyEndLine: 3,
    })
  })
})

describe("findEndBeforeTrailingComment", () => {
  it("returns 0 for empty input", () => {
    expect(findEndBeforeTrailingComment([])).toBe(0)
  })

  it("returns lines.length when no comment delimiters exist", () => {
    const lines = ["## Heading", "Some content", "More content"]
    expect(findEndBeforeTrailingComment(lines)).toBe(3)
  })

  it("finds a multi-line trailing comment block", () => {
    const lines = [
      "## Done",
      "- [x] Task",
      "",
      "%% kanban:settings",
      "```",
      '{"key":"val"}',
      "```",
      "%%",
    ]
    expect(findEndBeforeTrailingComment(lines)).toBe(2)
  })

  it("finds a single-line trailing comment", () => {
    const lines = ["## Notes", "Content", "", "%% private note %%"]
    expect(findEndBeforeTrailingComment(lines)).toBe(2)
  })

  it("keeps a last line of indented code that holds only a comment", () => {
    const lines = ["## Notes", "Content", "", "    %% shown as code %%"]
    expect(findEndBeforeTrailingComment(lines)).toBe(4)
  })

  it("ignores a mid-body comment followed by more content", () => {
    const lines = ["%% reminder %%", "- [ ] Task A", "## Done", "- [x] Task D"]
    expect(findEndBeforeTrailingComment(lines)).toBe(4)
  })

  it("ignores a %% line inside a fenced code block", () => {
    const lines = ["## Section", "```", "%%", "not a comment", "```"]
    expect(findEndBeforeTrailingComment(lines)).toBe(5)
  })

  it("ignores a one-line comment at the end of a code block that never closes", () => {
    const lines = ["## Section", "```", "%% not a comment %%"]
    expect(findEndBeforeTrailingComment(lines)).toBe(3)
  })

  it("detects a trailing block when it starts on the first line", () => {
    const lines = ["%% only comment %%"]
    expect(findEndBeforeTrailingComment(lines)).toBe(0)
  })

  it("detects the last trailing block when multiple comment blocks exist", () => {
    const lines = ["%% first %%", "content", "%% second %%"]
    expect(findEndBeforeTrailingComment(lines)).toBe(2)
  })

  it("starts the block at the last of two comments in a row", () => {
    const lines = ["## Notes", "%% reminder %%", "%% settings", "{}", "%%"]
    expect(findEndBeforeTrailingComment(lines)).toBe(2)
  })

  it("handles an unclosed comment running to EOF", () => {
    const lines = ["## Heading", "Content", "%% unclosed", "still in comment"]
    expect(findEndBeforeTrailingComment(lines)).toBe(2)
  })

  it("returns lines.length when the last block has content after it", () => {
    const lines = ["%% comment %%", "content after"]
    expect(findEndBeforeTrailingComment(lines)).toBe(2)
  })

  it("returns lines.length when a multi-line block's closing line continues with text", () => {
    const lines = ["## Notes", "Content", "", "%%", "settings", "%% visible text"]
    expect(findEndBeforeTrailingComment(lines)).toBe(6)
  })

  it("returns lines.length when the text after a mid-line close ends in %%", () => {
    const lines = ["## Notes", "%%", "settings", "%% visible 100%%"]
    expect(findEndBeforeTrailingComment(lines)).toBe(4)
  })

  it("starts the block at its first line when the comment is closed and reopened", () => {
    const lines = ["## Notes", "%%", "close %% %% again", "%%"]
    expect(findEndBeforeTrailingComment(lines)).toBe(1)
  })

  it("returns lines.length when the last line starts with an inline comment and continues with text", () => {
    const lines = ["## Notes", "%% private %% visible text"]
    expect(findEndBeforeTrailingComment(lines)).toBe(2)
  })

  it("returns lines.length when the last line has text between two inline comments", () => {
    const lines = ["## Notes", "body", "%%a%% visible %%b%%"]
    expect(findEndBeforeTrailingComment(lines)).toBe(3)
  })

  it("returns lines.length when a code block follows the comment", () => {
    const lines = ["## Notes", "body", "%% reminder %%", "```ts", "const result = 1", "```"]
    expect(findEndBeforeTrailingComment(lines)).toBe(6)
  })

  it.each([
    { label: "a quote", quoteIndent: "" },
    { label: "an indented quote", quoteIndent: "  " },
  ])("counts a comment in $label as part of the quote", ({ quoteIndent }) => {
    const quoteLines = ["> [!note] Title", "> %%", "> private", "> %%"]
    const lines = ["## Notes", ...quoteLines.map((quoteLine) => `${quoteIndent}${quoteLine}`)]
    expect(findEndBeforeTrailingComment(lines)).toBe(5)
  })

  it("counts a comment opened on a bullet as part of the list item", () => {
    const lines = ["## Notes", "- %% private", "  more private", "  %%"]
    expect(findEndBeforeTrailingComment(lines)).toBe(4)
  })

  it.each([
    { label: "a one-line comment", commentLines: ["  %% ask Sam %%"] },
    { label: "a comment that never closes", commentLines: ["  %% ask Sam", "  before Friday"] },
  ])("counts $label under a list item as part of the item", ({ commentLines }) => {
    const lines = ["## Notes", "- [ ] Task", ...commentLines]
    expect(findEndBeforeTrailingComment(lines)).toBe(lines.length)
  })

  it("finds the settings block below a card whose own comment never closes", () => {
    const lines = ["## Lane", "- [ ] Card", "  %% ask Sam", "", "%% kanban:settings", "{}", "%%"]
    expect(findEndBeforeTrailingComment(lines)).toBe(3)
  })

  it("finds the settings block right below a quote whose comment never closes", () => {
    const lines = ["## Lane", "> %% private", "%% kanban:settings", "{}", "%%"]
    expect(findEndBeforeTrailingComment(lines)).toBe(2)
  })

  it("absorbs blank lines preceding the trailing block", () => {
    const lines = ["## Done", "Content", "", "", "%% settings %%"]
    expect(findEndBeforeTrailingComment(lines)).toBe(2)
  })

  it("allows trailing blank lines after the closing %%", () => {
    const lines = ["%% block %%", ""]
    expect(findEndBeforeTrailingComment(lines)).toBe(0)
  })

  it("ignores a single mid-line %% before a multi-line trailing block", () => {
    // Stray `%%` in card text (e.g. `100%%`) does not start its line, so it must
    // not open a comment. A per-substring count would treat the
    // `%% kanban:settings` opener as a *closer* to the stray comment opened
    // on line 0, shifting the detected block to the trailing `%%` on line 6
    // — yielding 6 instead of 1.
    const lines = [
      "- [x] Card with 100%% off",
      "",
      "%% kanban:settings",
      "```",
      '{"key":"val"}',
      "```",
      "%%",
    ]
    expect(findEndBeforeTrailingComment(lines)).toBe(1)
  })

  it("ignores an odd count of mid-line %% before a multi-line trailing block", () => {
    // Three mid-line `%%` leave a per-substring counter in "open" state
    // before the real block; the real opener gets misread as a closer to the
    // stray comment, shifting the detected block to the trailing `%%` —
    // yielding 8 instead of 3.
    const lines = [
      "- [x] 50%% off",
      "- [x] 75%% discount",
      "- [x] 33%% savings",
      "",
      "%% kanban:settings",
      "```",
      '{"key":"val"}',
      "```",
      "%%",
    ]
    expect(findEndBeforeTrailingComment(lines)).toBe(3)
  })

  it("ignores %% embedded mid-word with no surrounding whitespace", () => {
    // `100%%done` has no whitespace around the `%%`, so it is not a
    // delimiter. Same regression scenario as the single-mid-line case: a
    // per-substring count would shift the block to line 6.
    const lines = [
      "- [x] Score: 100%%done bonus",
      "",
      "%% kanban:settings",
      "```",
      '{"key":"val"}',
      "```",
      "%%",
    ]
    expect(findEndBeforeTrailingComment(lines)).toBe(1)
  })
})
