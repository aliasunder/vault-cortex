import { createRequire } from "node:module"
import { describe, expect, it } from "vitest"
import vectorFile from "../../__tests__/fixtures/obsidian-body-tag-vectors.json" with { type: "json" }
import {
  isRemarkParseModule,
  type ParserFile,
  type RemarkParserMembers,
} from "../../remark-parse-types.js"
import { createTokenizer } from "../tokenizer.js"

const remarkParseModule: unknown = createRequire(import.meta.url)("remark-parse")

if (!isRemarkParseModule(remarkParseModule)) {
  throw new Error("remark-parse did not export a Parser")
}

const RemarkParser = remarkParseModule.Parser

const createParserFile = (text: string): ParserFile => ({
  toString: () => text,
  fail: (reason) => {
    throw reason instanceof Error ? reason : new Error(reason)
  },
  message: () => undefined,
})

type ParserMode = { commonmark: boolean; gfm: boolean }

const createUpstreamParser = (document: string, mode: ParserMode): RemarkParserMembers => {
  return new RemarkParser(document, createParserFile(document)).setOptions(mode)
}

/** The same parser with only its tokenizer replaced by the port. */
const createPortedParser = (document: string, mode: ParserMode): RemarkParserMembers => {
  const parser = createUpstreamParser(document, mode)

  parser.tokenizeBlock = createTokenizer("block")
  parser.tokenizeInline = createTokenizer("inline")

  return parser
}

const parserModes = [
  { modeLabel: "CommonMark and GFM", mode: { commonmark: true, gfm: true } },
  // remark merges neighbouring quotes only with both off
  { modeLabel: "neither CommonMark nor GFM", mode: { commonmark: false, gfm: false } },
]

const TABLE_ROWS = Array.from({ length: 12 }, (_, row) => {
  return `| row ${row} | *a ${row}* \\| b | [c](u "t ${row}") |`
})

const largerDocuments = [
  {
    label: "a table between paragraphs",
    input: `before\n\n| h1 | h2 | h3 |\n|:--|:-:|--:|\n${TABLE_ROWS.join("\n")}\n\nafter *it*`,
  },
  {
    label: "nested lists with loose items and lazy lines",
    input:
      "- a\n  1. one\n  2. two\n     - deep *x*\n       lazy\n  continued\n\n- b\n\n  second\n  paragraph\n\n\n- c\n* other\n* list\n\ntext",
  },
  {
    label: "quotes holding lists",
    input:
      "> - a\n>   - b\n>\n>     c &amp; d\n> - e\nlazy\n\n> 1. x\n> 2. y\n>\n> > nested\n> > - z\n\nend",
  },
  {
    label: "neighbouring quotes",
    input: "> a\n> b\n\n> c\n\n\n> d\n\ntext",
  },
  {
    label: "neighbouring quotes inside a quote",
    input: "> > a\n>\n>\n>\n> > b\n\ntext",
  },
  {
    label: "a URL and an email address inside a link's text",
    input: "http://a.b [see http://c.d and e@f.gh](u) e@f.gh",
  },
  {
    label: "links and images with titles",
    input:
      '[a](u "t") [b *c*](<v w> \'x &copy; y\')\nand ![d](p.png (title))\nthen [e](f\n"g h") <http://x.y> `code`',
  },
  {
    label: "definitions with titles",
    input:
      "[a]: http://x.y \"one\"\n[b]: <z>\n  'two &amp; three'\n\n[a] and [b][a]\n\n- [c]: d (t)",
  },
  {
    label: "a byte order mark and CRLF lines",
    input: "\ufeff# head\r\n\r\n- a\r\n  b\r\n\r\n> c\r\nd\\\r\ne",
  },
]

describe.each(parserModes)("createTokenizer, $modeLabel", ({ mode }) => {
  it.each([...vectorFile.vectors, ...largerDocuments])(
    "builds the tree and positions upstream builds: $label",
    ({ input }) => {
      const upstreamTree = createUpstreamParser(input, mode).parse()

      expect(createPortedParser(input, mode).parse()).toEqual(upstreamTree)
    },
  )
})

describe("createTokenizer, one of the two modes", () => {
  it.each([
    { modeLabel: "CommonMark", mode: { commonmark: true, gfm: false } },
    { modeLabel: "GFM", mode: { commonmark: false, gfm: true } },
  ])("keeps neighbouring quotes apart with only $modeLabel on, as upstream does", ({ mode }) => {
    const document = "> a\n\n> b"
    const tree = createPortedParser(document, mode).parse()

    expect(tree.children?.map((block) => block.type)).toEqual(["blockquote", "blockquote"])
    expect(tree).toEqual(createUpstreamParser(document, mode).parse())
  })
})

describe.each([
  { source: "upstream", createParser: createUpstreamParser },
  { source: "the port", createParser: createPortedParser },
])("a faulty block tokenizer in $source", ({ createParser }) => {
  const mode = { commonmark: true, gfm: true }

  it("fails the parse when it eats text that is not next", () => {
    const parser = createParser("a", mode)
    parser.blockTokenizers = { paragraph: (eat) => eat("x")({ type: "paragraph" }) }

    expect(() => parser.parse()).toThrow(
      new Error("Incorrectly eaten value: please report this warning on https://git.io/vg5Ft"),
    )
  })

  it("fails the parse when nothing eats the text", () => {
    const parser = createParser("a", mode)
    parser.blockTokenizers = {}

    expect(() => parser.parse()).toThrow(new Error("Infinite loop"))
  })
})
