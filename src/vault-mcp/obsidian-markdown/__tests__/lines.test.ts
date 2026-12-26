import { describe, it, expect } from "vitest"
import {
  splitIntoLines,
  trimBlankEdgeLines,
  collapseEmptyLineRunsAtEdits,
  advanceFence,
  classifyLines,
  closesMathBlock,
  findLineKinds,
  findMathBlockOpenerRunLength,
  isThematicBreak,
  pageTextByLines,
  hasSignOfMissingFence,
  type OpenFence,
} from "../lines.js"

// ── trimBlankEdgeLines ───────────────────────────────────────────

describe("trimBlankEdgeLines", () => {
  it("drops blank lines from both ends", () => {
    expect(trimBlankEdgeLines(["", "  ", "a", "b", "", "\t"])).toEqual(["a", "b"])
  })

  it("keeps interior blank lines", () => {
    expect(trimBlankEdgeLines(["a", "", "b"])).toEqual(["a", "", "b"])
  })

  it("returns an empty array when every line is blank", () => {
    expect(trimBlankEdgeLines(["", "   ", "\t"])).toEqual([])
  })

  it("returns an empty array for no lines", () => {
    expect(trimBlankEdgeLines([])).toEqual([])
  })

  it("leaves an already-trimmed array unchanged", () => {
    expect(trimBlankEdgeLines(["a", "b"])).toEqual(["a", "b"])
  })
})

// ── collapseEmptyLineRunsAtEdits ─────────────────────────────────

describe("collapseEmptyLineRunsAtEdits", () => {
  it("keeps one empty line where two one-line gaps meet", () => {
    const collapsed = collapseEmptyLineRunsAtEdits({
      lines: ["A", "", "", "B"],
      edits: [{ boundary: 2, gapAbove: 1, gapBelow: 1 }],
    })

    expect(collapsed).toEqual(["A", "", "B"])
  })

  it("keeps the wider gap when it sat above the edit", () => {
    const collapsed = collapseEmptyLineRunsAtEdits({
      lines: ["A", "", "", "", "B"],
      edits: [{ boundary: 3, gapAbove: 2, gapBelow: 1 }],
    })

    expect(collapsed).toEqual(["A", "", "", "B"])
  })

  it("keeps the wider gap when it sat below the edit", () => {
    const collapsed = collapseEmptyLineRunsAtEdits({
      lines: ["A", "", "", "", "B"],
      edits: [{ boundary: 2, gapAbove: 1, gapBelow: 2 }],
    })

    expect(collapsed).toEqual(["A", "", "", "B"])
  })

  it("leaves a run the edit touched from one side only", () => {
    const collapsed = collapseEmptyLineRunsAtEdits({
      lines: ["A", "", "", "B"],
      edits: [{ boundary: 1, gapAbove: 0, gapBelow: 2 }],
    })

    expect(collapsed).toEqual(["A", "", "", "B"])
  })

  it("leaves a single empty line even when its gaps were smaller", () => {
    const collapsed = collapseEmptyLineRunsAtEdits({
      lines: ["A", "", "B"],
      edits: [{ boundary: 1, gapAbove: 0, gapBelow: 0 }],
    })

    expect(collapsed).toEqual(["A", "", "B"])
  })

  it("keeps one empty line of a longer run whose gaps were both zero", () => {
    const collapsed = collapseEmptyLineRunsAtEdits({
      lines: ["A", "", "", "B"],
      edits: [
        { boundary: 1, gapAbove: 0, gapBelow: 0 },
        { boundary: 2, gapAbove: 0, gapBelow: 0 },
      ],
    })

    expect(collapsed).toEqual(["A", "", "B"])
  })

  it("leaves runs that no edit touches", () => {
    const collapsed = collapseEmptyLineRunsAtEdits({
      lines: ["top", "", "", "middle", "", "", "end"],
      edits: [{ boundary: 5, gapAbove: 1, gapBelow: 1 }],
    })

    expect(collapsed).toEqual(["top", "", "", "middle", "", "end"])
  })

  it("treats a line of spaces as text, not as part of a run", () => {
    const collapsed = collapseEmptyLineRunsAtEdits({
      lines: ["A", "", " ", "", "B"],
      edits: [{ boundary: 2, gapAbove: 1, gapBelow: 1 }],
    })

    expect(collapsed).toEqual(["A", "", " ", "", "B"])
  })

  it("pools the gaps of two edits in one run when the first edit holds the widest", () => {
    const collapsed = collapseEmptyLineRunsAtEdits({
      lines: ["A", "", "", "", "", "B"],
      edits: [
        { boundary: 2, gapAbove: 3, gapBelow: 0 },
        { boundary: 4, gapAbove: 0, gapBelow: 1 },
      ],
    })

    expect(collapsed).toEqual(["A", "", "", "", "B"])
  })

  it("pools the gaps of two edits in one run when the second edit holds the widest", () => {
    const collapsed = collapseEmptyLineRunsAtEdits({
      lines: ["A", "", "", "", "", "B"],
      edits: [
        { boundary: 2, gapAbove: 1, gapBelow: 0 },
        { boundary: 4, gapAbove: 0, gapBelow: 3 },
      ],
    })

    expect(collapsed).toEqual(["A", "", "", "", "B"])
  })

  it("collapses a run at the start of the lines", () => {
    const collapsed = collapseEmptyLineRunsAtEdits({
      lines: ["", "", "", "B"],
      edits: [{ boundary: 0, gapAbove: 0, gapBelow: 2 }],
    })

    expect(collapsed).toEqual(["", "", "B"])
  })

  it("collapses a run that ends the lines, for an edit placed after the last line", () => {
    const collapsed = collapseEmptyLineRunsAtEdits({
      lines: ["A", "", "", ""],
      edits: [{ boundary: 4, gapAbove: 2, gapBelow: 0 }],
    })

    expect(collapsed).toEqual(["A", "", ""])
  })

  it("measures every run before dropping lines, so an earlier collapse does not shift a later edit", () => {
    const collapsed = collapseEmptyLineRunsAtEdits({
      lines: ["A", "", "", "", "B", "", "", "", "C"],
      edits: [
        { boundary: 2, gapAbove: 1, gapBelow: 1 },
        { boundary: 6, gapAbove: 2, gapBelow: 0 },
      ],
    })

    expect(collapsed).toEqual(["A", "", "B", "", "", "C"])
  })

  it("returns the lines unchanged when there are no edits", () => {
    const collapsed = collapseEmptyLineRunsAtEdits({
      lines: ["A", "", "", "B"],
      edits: [],
    })

    expect(collapsed).toEqual(["A", "", "", "B"])
  })

  it("never adds empty lines to a run shorter than its widest gap", () => {
    // The first edit sits between two lines of text (a run of no lines); the
    // second's gap counts more lines than its one-line run holds.
    const collapsed = collapseEmptyLineRunsAtEdits({
      lines: ["A", "B", "", "C"],
      edits: [
        { boundary: 1, gapAbove: 0, gapBelow: 0 },
        { boundary: 2, gapAbove: 3, gapBelow: 0 },
      ],
    })

    expect(collapsed).toEqual(["A", "B", "", "C"])
  })
})

// ── splitIntoLines ───────────────────────────────────────────────

describe("splitIntoLines", () => {
  it("splits LF content into lines", () => {
    expect(splitIntoLines("a\nb\nc")).toEqual(["a", "b", "c"])
  })

  it("strips a trailing CR so CRLF content yields LF-only lines", () => {
    expect(splitIntoLines("a\r\nb\r\nc")).toEqual(["a", "b", "c"])
  })

  it("strips CR only at line end, leaving a mid-line CR intact", () => {
    expect(splitIntoLines("a\rb\r\nc")).toEqual(["a\rb", "c"])
  })

  it("returns a single empty line for empty content", () => {
    expect(splitIntoLines("")).toEqual([""])
  })

  it("splits a closing CR like an LF, so a last line holding only a CR stays as an empty line", () => {
    expect(splitIntoLines("a\n\r")).toEqual(["a", "", ""])
  })

  it("ends a line at a CR that closes the content", () => {
    expect(splitIntoLines("a\r")).toEqual(["a", ""])
  })
})

// ── findLineKinds ────────────────────────────────────────────────

describe("findLineKinds", () => {
  it("reads a line that holds an inline comment or a stray %% as text", () => {
    expect(
      findLineKinds([
        "- [ ] Task %%note%%",
        "%% note %%",
        "%%a%% text",
        "100%%",
        "50%% off",
        "next",
      ]),
    ).toEqual(["text", "text", "text", "text", "text", "text"])
  })

  it("reads the lines from an opening %% through the next %% as comment", () => {
    expect(findLineKinds(["before", "%% open", "", "hidden", "close %%", "after"])).toEqual([
      "text",
      "comment",
      "comment",
      "comment",
      "comment",
      "text",
    ])
  })

  it("opens no comment on a line that starts with %% and holds another percent sign", () => {
    expect(findLineKinds(["%% 50% done", "%%%", "next"])).toEqual(["text", "text", "text"])
  })

  it("closes a comment at the first %%, wherever it stands on its line", () => {
    expect(findLineKinds(["%%", "is 100%% sure", "after"])).toEqual(["comment", "comment", "text"])
  })

  it("reopens a comment from the text after a closing %%", () => {
    expect(findLineKinds(["%%", "close %% %% again", "hidden", "%%", "after"])).toEqual([
      "comment",
      "comment",
      "comment",
      "comment",
      "text",
    ])
  })

  it("treats a fence marker inside a comment, and %% inside a fence, as plain text", () => {
    expect(findLineKinds(["%%", "```", "%%", "```", "%%", "```", "after"])).toEqual([
      "comment",
      "comment",
      "comment",
      "code",
      "code",
      "code",
      "text",
    ])
  })

  it("ends a comment with the blockquote it opened in", () => {
    expect(findLineKinds(["> %% open", "> hidden", "after"])).toEqual([
      "comment",
      "comment",
      "text",
    ])
  })

  it("opens a fence on the line that ends a quoted comment", () => {
    expect(findLineKinds(["> %% open", "```", "code", "```", "after"])).toEqual([
      "comment",
      "code",
      "code",
      "code",
      "text",
    ])
  })

  it("keeps a comment open through a deeper blockquote", () => {
    expect(findLineKinds(["> %% open", "> > hidden", "> close %%", "> after"])).toEqual([
      "comment",
      "comment",
      "comment",
      "text",
    ])
  })

  it("ends an indented comment with the list item it is in", () => {
    expect(findLineKinds(["- item", "  %% open", "  hidden", "", "- next"])).toEqual([
      "text",
      "comment",
      "comment",
      "comment",
      "text",
    ])
  })

  it("keeps an item's comment open through a quote indented into the item", () => {
    expect(findLineKinds(["- item", "  %%", "  > hidden", "  %%", "- next"])).toEqual([
      "text",
      "comment",
      "comment",
      "comment",
      "text",
    ])
  })

  it("ends an item's comment at an unindented quote", () => {
    expect(findLineKinds(["- item", "  %% open", "", "> after"])).toEqual([
      "text",
      "comment",
      "comment",
      "text",
    ])
  })

  it("keeps a list open through a quote indented into its item", () => {
    expect(findLineKinds(["- item", "  > quote", "  %% open", "- next"])).toEqual([
      "text",
      "text",
      "comment",
      "text",
    ])
  })

  it("keeps an item's comment open through a wrapped line inside it", () => {
    expect(findLineKinds(["- item", "  %%", "wrapped", "  %%", "- next"])).toEqual([
      "text",
      "comment",
      "comment",
      "comment",
      "text",
    ])
  })

  it("ends an item's comment at an unindented line below a blank one", () => {
    expect(findLineKinds(["- item", "  %% open", "wrapped", "", "after"])).toEqual([
      "text",
      "comment",
      "comment",
      "comment",
      "text",
    ])
  })

  // The unindented %% ends the item, so it opens a comment of its own.
  it("keeps a list open through a line that wraps its item's text", () => {
    expect(findLineKinds(["- item", "prose", "  %% open", "hidden", "%%", "hidden"])).toEqual([
      "text",
      "text",
      "comment",
      "comment",
      "comment",
      "comment",
    ])
  })

  it("reads a line of four million rule characters and text below an item", () => {
    expect(findLineKinds(["- item", `${"*".repeat(4_000_000)}x`])).toEqual(["text", "text"])
  })

  it("reads an indented comment after the list as one that indentation does not end", () => {
    expect(findLineKinds(["- item", "", "prose", "  %% open", "hidden", "%%", "after"])).toEqual([
      "text",
      "text",
      "text",
      "comment",
      "comment",
      "comment",
      "text",
    ])
  })

  it("reads the bullet that opens a comment as text and its deeper lines as comment", () => {
    expect(findLineKinds(["- [ ] %% open", "  - [ ] hidden", "- [ ] next"])).toEqual([
      "text",
      "comment",
      "text",
    ])
  })

  it("ends a comment opened on a nested bullet at the next bullet beside it", () => {
    expect(findLineKinds(["- a", "\t- %% open", "\t\t- hidden", "\t- b"])).toEqual([
      "text",
      "text",
      "comment",
      "text",
    ])
  })

  it("opens no list from a bullet inside a code block", () => {
    expect(findLineKinds(["```", "- item", "```", "  %% open", "hidden"])).toEqual([
      "code",
      "code",
      "code",
      "comment",
      "comment",
    ])
  })
})

// ── hasSignOfMissingFence ───────────────────────────────────────

describe("hasSignOfMissingFence", () => {
  it.each([
    { label: "a block still open at the end", content: "```\ncode\n" },
    { label: "a tilde block still open at the end", content: "~~~\ncode\n```\n" },
    { label: "an open block below a closed one", content: "```\na\n```\n```js\ncode" },
    { label: "a tagged fence inside a block", content: "```\ncode\n\ntext\n```js\nx\n```\n" },
    {
      label: "a longer tagged fence inside a block",
      content: "```\ncode\n````js\nx\n````\n",
    },
    {
      label: "a fence after a bullet inside a block",
      content: "```\ncode\n\ntext\n- ```\n  x\n  ```\n",
    },
    {
      label: "a fence after a list number inside a block",
      content: "```\ncode\n\ntext\n1. ```sh\n   x\n   ```\n",
    },
    {
      label: "a tagged fence inside a block of the same quote",
      content: "> ```\n> code\n> ```js\n> x\n> ```\n",
    },
  ])("finds $label", ({ content }) => {
    expect(hasSignOfMissingFence(splitIntoLines(content))).toBe(true)
  })

  it.each([
    { label: "a note with no code", content: "text\n" },
    { label: "closed blocks right below each other", content: "```\na\n```\n```js\nb\n```\n" },
    { label: "a closing fence that ends the note", content: "```js\ncode\n```" },
    {
      label: "a tagged fence inside a longer fence",
      content: "````md\n```js\nx\n```\n````\n",
    },
    {
      label: "a tagged fence of the other character",
      content: "~~~md\n```js\nx\n```\n~~~\n",
    },
    { label: "a quoted fence inside a block", content: "```md\n> ```js\n> x\n```\n" },
    { label: "a quote that ends with its block open", content: "> ```\n> code\n\ntext\n" },
    { label: "a quote that ends the note with its block open", content: "> ```\n> code" },
    { label: "a fence inside a comment", content: "%%\n```js\n%%\n" },
  ])("finds nothing in $label", ({ content }) => {
    expect(hasSignOfMissingFence(splitIntoLines(content))).toBe(false)
  })
})

// ── isThematicBreak ──────────────────────────────────────────────

describe("isThematicBreak", () => {
  it.each([
    { label: "three stars", line: "***" },
    { label: "more than three stars", line: "*****" },
    { label: "more than three dashes", line: "-----" },
    { label: "more than three underscores", line: "_____" },
    { label: "marks with spaces between them", line: "_ _ _" },
    { label: "marks with tabs between them", line: "-\t-\t-" },
    { label: "marks with spaces after them", line: "***  " },
    { label: "marks indented by three spaces", line: "   ***" },
  ])("reads $label as a thematic break", ({ line }) => {
    expect(isThematicBreak(line)).toBe(true)
  })

  it.each([
    { label: "two dashes", line: "--" },
    { label: "two stars", line: "**" },
    { label: "two underscores", line: "__" },
    { label: "a mix of marks", line: "*-*" },
    { label: "marks followed by text", line: "***x" },
    { label: "marks with non-breaking spaces between them", line: "_\u00a0_\u00a0_" },
    { label: "marks indented by four spaces", line: "    ***" },
    { label: "marks indented by a tab", line: "\t***" },
  ])("does not read $label as a thematic break", ({ line }) => {
    expect(isThematicBreak(line)).toBe(false)
  })
})

// ── findMathBlockOpenerRunLength ─────────────────────────────────

describe("findMathBlockOpenerRunLength", () => {
  it.each([
    { label: "two dollar signs", line: "$$", expected: 2 },
    { label: "a longer run", line: "$$$", expected: 3 },
    { label: "a run after three spaces", line: "   $$", expected: 2 },
    { label: "a run with text after it", line: "$$ E = mc^2", expected: 2 },
  ])("measures $label", ({ line, expected }) => {
    expect(findMathBlockOpenerRunLength(line)).toBe(expected)
  })

  it.each([
    { label: "one dollar sign", line: "$" },
    { label: "a run after four spaces", line: "    $$" },
    { label: "a run after a tab", line: "\t$$" },
    { label: "a run after text", line: "mc^2 $$" },
    { label: "inline math", line: "$$ x $$" },
    { label: "an empty line", line: "" },
  ])("opens no block on $label", ({ line }) => {
    expect(findMathBlockOpenerRunLength(line)).toBeNull()
  })
})

// ── closesMathBlock ──────────────────────────────────────────────

describe("closesMathBlock", () => {
  it.each([
    { label: "a run as long as the opener's", line: "$$", openerRunLength: 2 },
    { label: "a run longer than the opener's", line: "$$$", openerRunLength: 2 },
    { label: "an indented run", line: "    $$", openerRunLength: 2 },
    { label: "a run after text", line: "mc^2 $$", openerRunLength: 2 },
    { label: "a run with spaces after it", line: "$$  ", openerRunLength: 2 },
  ])("closes the block on $label", ({ line, openerRunLength }) => {
    expect(closesMathBlock(line, openerRunLength)).toBe(true)
  })

  it.each([
    { label: "a run shorter than the opener's", line: "$$", openerRunLength: 3 },
    { label: "a run with another $ before it", line: "$ $$", openerRunLength: 2 },
    { label: "a run with text after it", line: "$$ x", openerRunLength: 2 },
    { label: "a run with a tab after it", line: "$$\t", openerRunLength: 2 },
    { label: "a line with no $", line: "mc^2", openerRunLength: 2 },
    { label: "an empty line", line: "", openerRunLength: 2 },
  ])("keeps the block open on $label", ({ line, openerRunLength }) => {
    expect(closesMathBlock(line, openerRunLength)).toBe(false)
  })
})

// ── advanceFence ─────────────────────────────────────────────────

/** Shorthand for an open fence at a given depth (default 0). */
const fence = (delimiter: string, quoteDepth = 0): OpenFence => ({
  delimiter,
  quoteDepth,
})

describe("advanceFence", () => {
  // ── depth-0 (backward-compatible) ────────────────────────────

  it("opens a fence on a delimiter line outside a fence", () => {
    expect(advanceFence("```", null)).toEqual({
      openFence: fence("```"),
      isFenceDelimiter: true,
      lineIsCode: true,
    })
  })

  it("reports a non-fence line outside a fence as neither delimiter nor open", () => {
    expect(advanceFence("plain", null)).toEqual({
      openFence: null,
      isFenceDelimiter: false,
      lineIsCode: false,
    })
  })

  it("keeps the fence open for an interior non-fence line", () => {
    expect(advanceFence("code", fence("```"))).toEqual({
      openFence: fence("```"),
      isFenceDelimiter: false,
      lineIsCode: true,
    })
  })

  it("closes the fence on a matching closer", () => {
    expect(advanceFence("```", fence("```"))).toEqual({
      openFence: null,
      isFenceDelimiter: true,
      lineIsCode: true,
    })
  })

  it("does not close a backtick fence on a tilde delimiter", () => {
    expect(advanceFence("~~~", fence("```"))).toEqual({
      openFence: fence("```"),
      isFenceDelimiter: true,
      lineIsCode: true,
    })
  })

  it("does not close on a delimiter shorter than the opener", () => {
    expect(advanceFence("```", fence("````"))).toEqual({
      openFence: fence("````"),
      isFenceDelimiter: true,
      lineIsCode: true,
    })
  })

  it("closes on a delimiter longer than the opener", () => {
    expect(advanceFence("`````", fence("```"))).toEqual({
      openFence: null,
      isFenceDelimiter: true,
      lineIsCode: true,
    })
  })

  it("does not close on a delimiter carrying a trailing info string", () => {
    expect(advanceFence("``` js", fence("```"))).toEqual({
      openFence: fence("```"),
      isFenceDelimiter: true,
      lineIsCode: true,
    })
  })

  it("opens no fence on a line that closes its backticks as inline code", () => {
    expect(advanceFence("```npm install```", null)).toEqual({
      openFence: null,
      isFenceDelimiter: false,
      lineIsCode: false,
    })
  })

  it("opens no fence when a backtick fence's info string holds a backtick", () => {
    expect(advanceFence("```a`b", null)).toEqual({
      openFence: null,
      isFenceDelimiter: false,
      lineIsCode: false,
    })
  })

  it("opens a tilde fence whose info string holds a backtick", () => {
    expect(advanceFence("~~~ a`b", null)).toEqual({
      openFence: fence("~~~"),
      isFenceDelimiter: true,
      lineIsCode: true,
    })
  })

  it("keeps the fence open for an interior line of inline code", () => {
    expect(advanceFence("```npm install```", fence("```"))).toEqual({
      openFence: fence("```"),
      isFenceDelimiter: false,
      lineIsCode: true,
    })
  })

  it("opens a fence indented up to three spaces (CommonMark §4.5)", () => {
    expect(advanceFence("   ```", null)).toEqual({
      openFence: fence("```"),
      isFenceDelimiter: true,
      lineIsCode: true,
    })
  })

  it("does not treat four-space-indented backticks as a fence opener", () => {
    expect(advanceFence("    ```", null)).toEqual({
      openFence: null,
      isFenceDelimiter: false,
      lineIsCode: false,
    })
  })

  // ── blockquote depth awareness ───────────────────────────────

  it("opens a fence inside a blockquote at depth 1", () => {
    expect(advanceFence("> ```", null)).toEqual({
      openFence: fence("```", 1),
      isFenceDelimiter: true,
      lineIsCode: true,
    })
  })

  it("recognizes content inside a blockquoted fence as code", () => {
    expect(advanceFence("> code", fence("```", 1))).toEqual({
      openFence: fence("```", 1),
      isFenceDelimiter: false,
      lineIsCode: true,
    })
  })

  it("closes a blockquoted fence at matching depth", () => {
    expect(advanceFence("> ```", fence("```", 1))).toEqual({
      openFence: null,
      isFenceDelimiter: true,
      lineIsCode: true,
    })
  })

  it("implicitly closes fence when blockquote depth drops", () => {
    expect(advanceFence("plain text", fence("```", 1))).toEqual({
      openFence: null,
      isFenceDelimiter: false,
      lineIsCode: false,
    })
  })

  it("implicitly closes fence and opens a new one at lower depth", () => {
    expect(advanceFence("```", fence("```", 1))).toEqual({
      openFence: fence("```", 0),
      isFenceDelimiter: true,
      lineIsCode: true,
    })
  })

  it("treats deeper-depth lines as content inside the fence", () => {
    expect(advanceFence("> > text", fence("```", 1))).toEqual({
      openFence: fence("```", 1),
      isFenceDelimiter: false,
      lineIsCode: true,
    })
  })

  it("treats blockquoted lines inside a depth-0 fence as content", () => {
    expect(advanceFence("> text", fence("```", 0))).toEqual({
      openFence: fence("```", 0),
      isFenceDelimiter: false,
      lineIsCode: true,
    })
  })

  it("opens a fence at depth 2 with nested blockquote markers", () => {
    expect(advanceFence("> > ```", null)).toEqual({
      openFence: fence("```", 2),
      isFenceDelimiter: true,
      lineIsCode: true,
    })
  })

  it("opens a fence with an info string inside a blockquote", () => {
    expect(advanceFence("> ```js", null)).toEqual({
      openFence: fence("```", 1),
      isFenceDelimiter: true,
      lineIsCode: true,
    })
  })

  it("opens a tilde fence inside a blockquote", () => {
    expect(advanceFence("> ~~~", null)).toEqual({
      openFence: fence("~~~", 1),
      isFenceDelimiter: true,
      lineIsCode: true,
    })
  })

  it("opens a fence when a tab follows the blockquote marker", () => {
    expect(advanceFence(">\t```", null)).toEqual({
      openFence: fence("```", 1),
      isFenceDelimiter: true,
      lineIsCode: true,
    })
  })
})

// ── classifyLines ────────────────────────────────────────────────

describe("classifyLines", () => {
  it("tags a plain line as not code", () => {
    expect([...classifyLines("hello world")]).toEqual([{ text: "hello world", inCode: false }])
  })

  it("tags fence delimiters and interior lines as code, then resumes after the close", () => {
    const content = ["before", "```", "inside", "```", "after"].join("\n")
    expect([...classifyLines(content)]).toEqual([
      { text: "before", inCode: false },
      { text: "```", inCode: true },
      { text: "inside", inCode: true },
      { text: "```", inCode: true },
      { text: "after", inCode: false },
    ])
  })

  it("does not let a tilde fence close a backtick fence", () => {
    const content = ["```", "~~~", "still inside", "```", "out"].join("\n")
    expect([...classifyLines(content)]).toEqual([
      { text: "```", inCode: true },
      { text: "~~~", inCode: true },
      { text: "still inside", inCode: true },
      { text: "```", inCode: true },
      { text: "out", inCode: false },
    ])
  })

  it("closes on a fence at least as long as the opener", () => {
    const content = ["```", "``", "````", "after"].join("\n")
    expect([...classifyLines(content)]).toEqual([
      { text: "```", inCode: true },
      { text: "``", inCode: true },
      { text: "````", inCode: true },
      { text: "after", inCode: false },
    ])
  })

  it("does not close on a fence shorter than the opener", () => {
    const content = ["````", "```", "````", "out"].join("\n")
    expect([...classifyLines(content)]).toEqual([
      { text: "````", inCode: true },
      { text: "```", inCode: true },
      { text: "````", inCode: true },
      { text: "out", inCode: false },
    ])
  })

  it("does not close on a fence line carrying a trailing info string", () => {
    const content = ["```", "``` extra", "```", "out"].join("\n")
    expect([...classifyLines(content)]).toEqual([
      { text: "```", inCode: true },
      { text: "``` extra", inCode: true },
      { text: "```", inCode: true },
      { text: "out", inCode: false },
    ])
  })

  it("marks all trailing lines as code for an unterminated fence", () => {
    const content = ["text", "```", "code one", "code two"].join("\n")
    expect([...classifyLines(content)]).toEqual([
      { text: "text", inCode: false },
      { text: "```", inCode: true },
      { text: "code one", inCode: true },
      { text: "code two", inCode: true },
    ])
  })

  it("treats a fence indented up to three spaces as code (CommonMark §4.5)", () => {
    const content = ["before", "  ```", "inside", "  ```", "after"].join("\n")
    expect([...classifyLines(content)]).toEqual([
      { text: "before", inCode: false },
      { text: "  ```", inCode: true },
      { text: "inside", inCode: true },
      { text: "  ```", inCode: true },
      { text: "after", inCode: false },
    ])
  })

  // ── blockquote-aware classification ──────────────────────────

  it("classifies lines inside a blockquoted fence as code", () => {
    const content = ["before", "> ```", "> inside fence", "> ```", "after"].join("\n")
    expect([...classifyLines(content)]).toEqual([
      { text: "before", inCode: false },
      { text: "> ```", inCode: true },
      { text: "> inside fence", inCode: true },
      { text: "> ```", inCode: true },
      { text: "after", inCode: false },
    ])
  })

  it("implicitly closes the fence when the blockquote ends", () => {
    const content = ["> ```", "> code", "not code anymore"].join("\n")
    expect([...classifyLines(content)]).toEqual([
      { text: "> ```", inCode: true },
      { text: "> code", inCode: true },
      { text: "not code anymore", inCode: false },
    ])
  })
})

// ── pageTextByLines ─────────────────────────────────────────────

describe("pageTextByLines", () => {
  it("pages text to the requested 1-based window", () => {
    const text = "alpha\nbeta\ngamma\ndelta\nepsilon"
    const result = pageTextByLines({
      text,
      path: "note.md",
      startLine: 2,
      limit: 2,
    })
    expect(result.text).toBe("beta\ngamma")
    expect(result.lineWindow).toEqual({
      startLine: 2,
      endLine: 3,
      totalLines: 5,
    })
  })

  it("returns remaining lines when limit is omitted", () => {
    const text = "a\nb\nc\nd\ne"
    const result = pageTextByLines({ text, path: "note.md", startLine: 4 })
    expect(result.text).toBe("d\ne")
    expect(result.lineWindow).toEqual({
      startLine: 4,
      endLine: 5,
      totalLines: 5,
    })
  })

  it("counts a last line that holds only a CR as an empty line, as if the CR were an LF", () => {
    expect(pageTextByLines({ text: "a\nb\n\r", path: "note.md" })).toEqual({
      text: "a\nb\n",
      lineWindow: { startLine: 1, endLine: 3, totalLines: 3 },
    })
  })

  it("returns first lines when startLine is omitted", () => {
    const text = "a\nb\nc\nd\ne"
    const result = pageTextByLines({ text, path: "note.md", limit: 2 })
    expect(result.text).toBe("a\nb")
    expect(result.lineWindow).toEqual({
      startLine: 1,
      endLine: 2,
      totalLines: 5,
    })
  })

  it("normalizes CRLF to LF", () => {
    const text = "alpha\r\nbeta\r\ngamma\r\n"
    const result = pageTextByLines({
      text,
      path: "note.md",
      startLine: 1,
      limit: 3,
    })
    expect(result.text).toBe("alpha\nbeta\ngamma")
    expect(result.lineWindow).toEqual({
      startLine: 1,
      endLine: 3,
      totalLines: 3,
    })
  })

  it("does not count a trailing newline as a line", () => {
    const text = "alpha\nbeta\n"
    const result = pageTextByLines({ text, path: "note.md", startLine: 1 })
    expect(result.text).toBe("alpha\nbeta")
    expect(result.lineWindow).toEqual({
      startLine: 1,
      endLine: 2,
      totalLines: 2,
    })
  })

  it("counts lines correctly without a trailing newline", () => {
    const text = "line1\nline2\nline3"
    const result = pageTextByLines({ text, path: "note.md", startLine: 1 })
    expect(result.text).toBe("line1\nline2\nline3")
    expect(result.lineWindow).toEqual({
      startLine: 1,
      endLine: 3,
      totalLines: 3,
    })
  })

  it("returns a zero-line window for empty text", () => {
    const result = pageTextByLines({ text: "", path: "note.md", startLine: 1 })
    expect(result.text).toBe("")
    expect(result.lineWindow).toEqual({
      startLine: 1,
      endLine: 0,
      totalLines: 0,
    })
  })

  it("returns the empty window for a startLine past empty text", () => {
    const result = pageTextByLines({ text: "", path: "note.md", startLine: 50 })
    expect(result.text).toBe("")
    expect(result.lineWindow).toEqual({
      startLine: 50,
      endLine: 49,
      totalLines: 0,
    })
  })

  it("clamps naturally when limit exceeds remaining lines", () => {
    const text = "a\nb\nc\nd\ne"
    const result = pageTextByLines({
      text,
      path: "note.md",
      startLine: 4,
      limit: 100,
    })
    expect(result.text).toBe("d\ne")
    expect(result.lineWindow).toEqual({
      startLine: 4,
      endLine: 5,
      totalLines: 5,
    })
  })

  it("rejects a startLine below 1", () => {
    expect(() => pageTextByLines({ text: "a\nb", path: "note.md", startLine: 0 })).toThrow(
      new Error('invalid line range: "note.md" needs a start line and limit of at least 1'),
    )
  })

  it("rejects a limit below 1", () => {
    expect(() => pageTextByLines({ text: "a\nb", path: "note.md", limit: 0 })).toThrow(
      new Error('invalid line range: "note.md" needs a start line and limit of at least 1'),
    )
  })

  it("rejects a startLine past the end", () => {
    expect(() => pageTextByLines({ text: "a\nb\nc", path: "note.md", startLine: 6 })).toThrow(
      new Error('start line past the end: "note.md" renders to 3 lines'),
    )
  })
})
