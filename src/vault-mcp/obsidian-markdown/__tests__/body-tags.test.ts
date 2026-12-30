import { describe, it, expect } from "vitest"
import { hasTagCandidate, locateBodyTags, parseBodyTags } from "../body-tags.js"
import { parseNoteSkippingUnreadableBlock } from "../frontmatter.js"
import { assertLinearGrowth, measureCpuMedians, TIMING_FLOOR_MS } from "./helpers/linear-timing.js"
import vectorFile from "./fixtures/obsidian-body-tag-vectors.json" with { type: "json" }

type BodyTagVector = { label: string; input: string; expected: string[] }

const { vectors }: { vectors: BodyTagVector[] } = vectorFile

const BYTE_ORDER_MARK = "\uFEFF"

/** The body tags of a whole note, split the way the indexer splits it. */
const parseNoteBodyTags = (noteText: string): string[] => {
  return parseBodyTags(parseNoteSkippingUnreadableBlock(noteText).content)
}

describe("parseBodyTags against Obsidian 1.14.4", () => {
  it.each(vectors)("$label", ({ input, expected }) => {
    expect(parseNoteBodyTags(input)).toEqual(expected)
  })
})

// The expected values below were read from Obsidian 1.14.4 through the
// black-box oracle (scripts/obsidian-tag-oracle.ts), like the vectors.
describe("parseBodyTags skipped contexts", () => {
  it.each([
    { label: "fenced code", body: "```\n#a\n```\n#b" },
    { label: "indented code", body: "    #a\n\n#b" },
    { label: "an inline code span", body: "`#a` #b" },
    { label: "an HTML block", body: "<div>\n#a\n</div>\n\n#b" },
    { label: "a wikilink", body: "[[note|#a]] #b" },
    { label: "a URL", body: "https://x.com/#a #b" },
    { label: "an escaped hash", body: "\\#a #b" },
  ])("reads no tag from $label", ({ body }) => {
    expect(parseBodyTags(body)).toEqual(["b"])
  })

  it("reads no tag from inline or display math", () => {
    expect(parseBodyTags("$#a$ $$#b$$ #c")).toEqual(["c"])
  })

  it("reads no tag in a math block past a line with a shorter run of dollar signs", () => {
    expect(parseBodyTags("$$$\n#a\n$$\n#b\n$$$\n#c")).toEqual(["c"])
  })

  it("reads no tag from a link destination or title", () => {
    expect(parseBodyTags('[t](#a "#b") #c')).toEqual(["c"])
  })
})

describe("parseBodyTags tag starts", () => {
  it("starts a tag right after another inline token", () => {
    expect(parseBodyTags("**b**#tag")).toEqual(["tag"])
  })

  it("lets plain text before the hash block a tag", () => {
    expect(parseBodyTags("foo#bar")).toEqual([])
  })

  it("drops a name made of digits only, and keeps one with another character", () => {
    expect(parseBodyTags("#1984 #19-84 #y1984")).toEqual(["19-84", "y1984"])
  })

  it("removes one trailing slash from a name, and drops a name left empty", () => {
    expect(parseBodyTags("#a/ #b// #/")).toEqual(["a", "b/"])
  })

  it("lists an inline footnote's tags after every tag outside one", () => {
    expect(parseBodyTags("#a ^[#b] #c\n\n#d")).toEqual(["a", "c", "d", "b"])
  })

  it("keeps a footnote nested in a footnote in its place among that footnote's tags", () => {
    expect(parseBodyTags("#a ^[#b ^[#c] #d] #e ^[#f] #g")).toEqual([
      "a",
      "e",
      "g",
      "b",
      "c",
      "d",
      "f",
    ])
  })
})

describe("parseBodyTags beside text that cannot hold a tag", () => {
  it.each([
    { label: "<a ", body: 'text <a href="u">\n\n[#foo](u)' },
    { label: "<A ", body: 'text <A HREF="u">\n\n[#foo](u)' },
  ])("reads $label in a paragraph with no tag, so a later link is plain text", ({ body }) => {
    expect(parseBodyTags(body)).toEqual([])
  })

  it.each([
    { label: "</a>", body: '#x <a href="u">\n\ntext </a>\n\n[#foo](u)' },
    { label: "</A>", body: '#x <a href="u">\n\ntext </A>\n\n[#foo](u)' },
  ])("reads $label in a paragraph with no tag, so a later link is a link again", ({ body }) => {
    expect(parseBodyTags(body)).toEqual(["x", "foo"])
  })

  it("finds the tag of one paragraph beside a long one in time that grows with the note", () => {
    const createBody = (words: number): string => `${"a_b ".repeat(words)}\n\nsee #tag`
    // Reading the long paragraph takes seconds at the larger size, and
    // skipping it less than the timing floor, so the floor sets the bound
    const sizes = [1_000, 4_000]

    expect(parseBodyTags(createBody(4_000))).toEqual(["tag"])
    const medians = measureCpuMedians({
      sizes,
      prepareRun: (words) => {
        const body = createBody(words)
        return () => {
          parseBodyTags(body)
        }
      },
    })
    assertLinearGrowth({
      label: "a long paragraph with no tag",
      sizes,
      medians,
      floorMs: TIMING_FLOOR_MS,
    })
  }, 60_000)
})

describe("locateBodyTags", () => {
  it.each([
    { label: "plain text", body: "see #tag now" },
    { label: "a quote in a quote", body: "> a\n> > b #tag" },
    { label: "a nested list item", body: "- a\n    - [ ] b #tag" },
    { label: "a table cell", body: "| a | b |\n|---|---|\n| x | y #tag |" },
    { label: "a callout title", body: "> [!note] a #tag\n> b" },
    { label: "a callout body", body: "> [!note] a\n> b #tag" },
    { label: "a footnote definition", body: "a[^1]\n\n[^1]: b #tag" },
    { label: "an inline footnote", body: "a ^[b #tag]" },
    { label: "a comment block", body: "%%\na #tag\n%%" },
    { label: "a highlight with a colour marker", body: "a ==🔴#tag==" },
    { label: "a line after an emoji and a CRLF line break", body: "👩‍💻 a\r\n\r\nb #tag" },
    { label: "a quote on the line that closes a comment block", body: "%%\na%%> > b #tag" },
    { label: "a list on the line that closes a comment block", body: "%%\na%%- b #tag" },
    { label: "a footnote on the line that closes a comment block", body: "%%\na%%[^1]: b #tag" },
    { label: "a quoted comment block's closing line", body: "> %%\n> a%%> b #tag" },
    { label: "a paragraph after a byte-order mark", body: `${BYTE_ORDER_MARK}a #tag` },
    { label: "a quote after a byte-order mark", body: `${BYTE_ORDER_MARK}> a #tag` },
    { label: "a list after a byte-order mark", body: `${BYTE_ORDER_MARK}- a #tag` },
    { label: "a footnote after a byte-order mark", body: `${BYTE_ORDER_MARK}[^1]: a #tag` },
  ])("gives the place of the name in $label", ({ body }) => {
    expect(locateBodyTags(body)).toEqual([{ name: "tag", nameStart: body.indexOf("tag") }])
  })

  // The letter just before the tag is the tag's own name, so a place that is
  // one marker too early would still hold that name
  it("does not take an equal letter in the text for the tag", () => {
    expect(locateBodyTags("%%\na%%> > a #a")).toEqual([{ name: "a", nameStart: 13 }])
  })

  it("leaves a trailing slash out of the name", () => {
    expect(locateBodyTags("#tag/ #tag//")).toEqual([
      { name: "tag", nameStart: 1 },
      { name: "tag/", nameStart: 7 },
    ])
  })

  it("lists an inline footnote's tags after every tag outside one", () => {
    expect(locateBodyTags("^[#in] #out")).toEqual([
      { name: "out", nameStart: 8 },
      { name: "in", nameStart: 3 },
    ])
  })
})

describe("hasTagCandidate", () => {
  it("is true for a hash followed by a tag-name character", () => {
    expect(hasTagCandidate("see #a")).toBe(true)
  })

  it("is false for a hash followed by a space or nothing", () => {
    expect(hasTagCandidate("# heading #")).toBe(false)
  })

  it.each(["see #123", "\\#45", "#1984, #2"])(
    "is false for $0, whose only names are digits",
    (body) => {
      expect(hasTagCandidate(body)).toBe(false)
    },
  )

  it("is true for a name that starts with digits and holds another character", () => {
    expect(hasTagCandidate("see #12a")).toBe(true)
  })

  it.each(vectors)("never skips a body Obsidian finds tags in: $label", ({ input, expected }) => {
    const body = parseNoteSkippingUnreadableBlock(input).content
    // A body without a candidate is never parsed, so it gets no tags
    const tagsAfterShortcut = hasTagCandidate(body) ? expected : []

    expect(tagsAfterShortcut).toEqual(expected)
  })
})
