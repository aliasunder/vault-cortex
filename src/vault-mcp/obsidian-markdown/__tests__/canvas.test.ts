import { describe, it, expect, vi } from "vitest"
import { execFileSync } from "node:child_process"
import { readParserComplexityReport } from "./helpers/frontmatter-canvas-adversary.js"
import {
  CHILD_DEADLINE_MS,
  CHILD_TEST_TIMEOUT_MS,
  LINEAR_GROWTH_ALLOWANCE,
  TIMING_FLOOR_MS,
} from "./helpers/linear-timing.js"
import {
  linearizeCanvas,
  extractCanvasLinks,
  rewriteCanvasLinks,
  canNestCanvasGroups,
} from "../canvas.js"

/** Minimal node factories — geometry defaults keep tests focused on the
 *  fields under test. */
const textNode = (
  overrides: Partial<{
    id: string
    x: number
    y: number
    width: number
    height: number
    text: string
  }>,
): Record<string, unknown> => ({
  id: "text-1",
  type: "text",
  x: 0,
  y: 0,
  width: 200,
  height: 100,
  text: "hello",
  ...overrides,
})

const canvasJson = (
  nodes: Record<string, unknown>[],
  edges: Record<string, unknown>[] = [],
): string => JSON.stringify({ nodes, edges })

/** U+FEFF, which a Windows editor can write at the start of a UTF-8 file. */
const BYTE_ORDER_MARK = "\uFEFF"

describe("linearizeCanvas", () => {
  it("renders ungrouped text, file, and link nodes with their content", () => {
    const json = canvasJson([
      textNode({ id: "a", text: "## Ideas\n- ship it" }),
      {
        id: "b",
        type: "file",
        x: 300,
        y: 0,
        width: 400,
        height: 400,
        file: "Diagrams/arch.png",
      },
      {
        id: "c",
        type: "link",
        x: 0,
        y: 200,
        width: 200,
        height: 100,
        url: "https://example.com",
      },
    ])
    expect(linearizeCanvas(json)).toBe(
      [
        "# Canvas: 3 nodes, 0 edges",
        "[text]\n## Ideas\n- ship it",
        "[file] → Diagrams/arch.png",
        "[link] → https://example.com",
      ].join("\n\n"),
    )
  })

  it("orders nodes top-to-bottom then left-to-right, not by JSON order", () => {
    const json = canvasJson([
      textNode({ id: "bottom", y: 500, text: "third" }),
      textNode({ id: "top-right", x: 300, y: 0, text: "second" }),
      textNode({ id: "top-left", x: 0, y: 0, text: "first" }),
    ])
    expect(linearizeCanvas(json)).toBe(
      ["# Canvas: 3 nodes, 0 edges", "[text]\nfirst", "[text]\nsecond", "[text]\nthird"].join(
        "\n\n",
      ),
    )
  })

  it("assigns a node to its smallest containing group and nests child groups", () => {
    const json = canvasJson([
      {
        id: "outer",
        type: "group",
        label: "Outer",
        x: 0,
        y: 0,
        width: 1000,
        height: 1000,
      },
      {
        id: "inner",
        type: "group",
        label: "Inner",
        x: 10,
        y: 10,
        width: 500,
        height: 500,
      },
      textNode({ id: "member", x: 20, y: 20, text: "in the inner group" }),
    ])
    expect(linearizeCanvas(json)).toBe(
      [
        "# Canvas: 3 nodes, 0 edges",
        "## Group: Outer",
        "### Group: Inner",
        "[text]\nin the inner group",
      ].join("\n\n"),
    )
  })

  it("renders a node overlapping but not contained by a group as ungrouped", () => {
    const json = canvasJson([
      {
        id: "group",
        type: "group",
        label: "Box",
        x: 0,
        y: 0,
        width: 300,
        height: 300,
      },
      // Straddles the group's right edge — overlap without containment.
      textNode({ id: "straddler", x: 250, y: 10, width: 200, text: "outside" }),
    ])
    expect(linearizeCanvas(json)).toBe(
      ["# Canvas: 2 nodes, 0 edges", "[text]\noutside", "## Group: Box"].join("\n\n"),
    )
  })

  it("resolves edge endpoints to display names with the edge label appended", () => {
    const json = canvasJson(
      [
        textNode({ id: "a", text: "## Ideas\n- ship it" }),
        {
          id: "b",
          type: "file",
          x: 300,
          y: 0,
          width: 400,
          height: 400,
          file: "Diagrams/arch.png",
        },
      ],
      [{ id: "e1", fromNode: "a", toNode: "b", label: "references" }],
    )
    expect(linearizeCanvas(json)).toBe(
      [
        "# Canvas: 2 nodes, 1 edge",
        "[text]\n## Ideas\n- ship it",
        "[file] → Diagrams/arch.png",
        "## Connections\n\nIdeas → arch.png (references)",
      ].join("\n\n"),
    )
  })

  it("marks a dangling edge endpoint instead of throwing", () => {
    const json = canvasJson(
      [textNode({ id: "a", text: "alone" })],
      [{ id: "e1", fromNode: "a", toNode: "ghost" }],
    )
    expect(linearizeCanvas(json)).toBe(
      [
        "# Canvas: 1 node, 1 edge",
        "[text]\nalone",
        '## Connections\n\nalone → (missing node "ghost")',
      ].join("\n\n"),
    )
  })

  it("cuts an endpoint name past 100 code points in the edge list and keeps the card's full text", () => {
    const longLine = "a".repeat(150)
    const json = canvasJson(
      [textNode({ id: "a", text: longLine }), textNode({ id: "b", text: "Short", x: 300 })],
      [{ id: "e1", fromNode: "a", toNode: "b" }],
    )
    expect(linearizeCanvas(json)).toBe(
      [
        "# Canvas: 2 nodes, 1 edge",
        `[text]\n${longLine}`,
        "[text]\nShort",
        `## Connections\n\n${"a".repeat(100)}… → Short`,
      ].join("\n\n"),
    )
  })

  it("keeps an endpoint name of exactly 100 code points whole when it spans more UTF-16 units", () => {
    const emojiName = String.fromCodePoint(0x1f600).repeat(100)
    const json = canvasJson(
      [textNode({ id: "a", text: emojiName }), textNode({ id: "b", text: "Short", x: 300 })],
      [{ id: "e1", fromNode: "a", toNode: "b" }],
    )
    expect(linearizeCanvas(json)).toBe(
      [
        "# Canvas: 2 nodes, 1 edge",
        `[text]\n${emojiName}`,
        "[text]\nShort",
        `## Connections\n\n${emojiName} → Short`,
      ].join("\n\n"),
    )
  })

  it("cuts an endpoint name before a letter whose accent falls past the limit", () => {
    const accentedName = `${"a".repeat(99)}e${String.fromCodePoint(0x301)}${"b".repeat(10)}`
    const json = canvasJson(
      [textNode({ id: "a", text: accentedName }), textNode({ id: "b", text: "Short", x: 300 })],
      [{ id: "e1", fromNode: "a", toNode: "b" }],
    )
    expect(linearizeCanvas(json)).toBe(
      [
        "# Canvas: 2 nodes, 1 edge",
        `[text]\n${accentedName}`,
        "[text]\nShort",
        `## Connections\n\n${"a".repeat(99)}… → Short`,
      ].join("\n\n"),
    )
  })

  it("cuts an endpoint name before a flag whose second half falls past the limit", () => {
    // The flag's second regional indicator is a surrogate pair right after the cut
    const flag = String.fromCodePoint(0x1f1fa, 0x1f1f8)
    const flaggedName = `${"a".repeat(99)}${flag}${"b".repeat(10)}`
    const json = canvasJson(
      [textNode({ id: "a", text: flaggedName }), textNode({ id: "b", text: "Short", x: 300 })],
      [{ id: "e1", fromNode: "a", toNode: "b" }],
    )
    expect(linearizeCanvas(json)).toBe(
      [
        "# Canvas: 2 nodes, 1 edge",
        `[text]\n${flaggedName}`,
        "[text]\nShort",
        `## Connections\n\n${"a".repeat(99)}… → Short`,
      ].join("\n\n"),
    )
  })

  it("appends a file node's subpath to its path", () => {
    const json = canvasJson([
      {
        id: "f",
        type: "file",
        x: 0,
        y: 0,
        width: 400,
        height: 300,
        file: "Notes/Plan.md",
        subpath: "#Goals",
      },
    ])
    expect(linearizeCanvas(json)).toBe(
      ["# Canvas: 1 node, 0 edges", "[file] → Notes/Plan.md#Goals"].join("\n\n"),
    )
  })

  it("skips entries missing required fields and ignores unknown properties", () => {
    const json = canvasJson(
      [
        { id: "no-geometry", type: "text", text: "dropped" },
        textNode({ id: "kept", text: "kept" }),
        {
          ...textNode({ id: "extras", x: 0, y: 200, text: "with extras" }),
          color: "1",
          zIndex: 5,
        },
      ],
      [{ id: "half-edge", fromNode: "kept" }],
    )
    expect(linearizeCanvas(json)).toBe(
      ["# Canvas: 2 nodes, 0 edges", "[text]\nkept", "[text]\nwith extras"].join("\n\n"),
    )
  })

  it("renders both groups when two groups share an identical rectangle", () => {
    // Identical rects contain each other; without a deterministic tiebreak
    // each would claim the other as parent and both would vanish from the
    // output (neither top-level). The higher id must contain the lower.
    const json = canvasJson([
      {
        id: "alpha",
        type: "group",
        label: "Alpha",
        x: 0,
        y: 0,
        width: 400,
        height: 400,
      },
      {
        id: "beta",
        type: "group",
        label: "Beta",
        x: 0,
        y: 0,
        width: 400,
        height: 400,
      },
      textNode({ id: "member", x: 10, y: 10, text: "inside both" }),
    ])
    expect(linearizeCanvas(json)).toBe(
      [
        "# Canvas: 3 nodes, 0 edges",
        "## Group: Beta",
        "### Group: Alpha",
        "[text]\ninside both",
      ].join("\n\n"),
    )
  })

  it("renders the same ownership when the identical-rect groups are declared in reverse order", () => {
    // Ownership must be a property of the canvas content (lower id wins
    // equal-area ties), not of JSON array order.
    const json = canvasJson([
      {
        id: "beta",
        type: "group",
        label: "Beta",
        x: 0,
        y: 0,
        width: 400,
        height: 400,
      },
      {
        id: "alpha",
        type: "group",
        label: "Alpha",
        x: 0,
        y: 0,
        width: 400,
        height: 400,
      },
      textNode({ id: "member", x: 10, y: 10, text: "inside both" }),
    ])
    expect(linearizeCanvas(json)).toBe(
      [
        "# Canvas: 3 nodes, 0 edges",
        "## Group: Beta",
        "### Group: Alpha",
        "[text]\ninside both",
      ].join("\n\n"),
    )
  })

  it("keeps an Obsidian tag's hash in edge display names", () => {
    // Only ATX headings (hashes followed by whitespace) lose their hashes;
    // "#project" is a tag, not a heading.
    const json = canvasJson(
      [
        textNode({ id: "a", text: "#project tracking" }),
        textNode({ id: "b", x: 300, text: "## Roadmap" }),
      ],
      [{ id: "e1", fromNode: "a", toNode: "b" }],
    )
    expect(linearizeCanvas(json)).toBe(
      [
        "# Canvas: 2 nodes, 1 edge",
        "[text]\n#project tracking",
        "[text]\n## Roadmap",
        "## Connections\n\n#project tracking → Roadmap",
      ].join("\n\n"),
    )
  })

  it("renders an empty canvas as the overview line alone", () => {
    expect(linearizeCanvas("{}")).toBe("# Canvas: 0 nodes, 0 edges")
  })

  it("throws on unparseable JSON", () => {
    expect(() => linearizeCanvas("{not json")).toThrow(/^invalid \.canvas JSON: /)
  })

  it("skips a leading byte-order mark", () => {
    const json = `${BYTE_ORDER_MARK}${canvasJson([textNode({ id: "a", text: "Launch plan" })])}`

    expect(linearizeCanvas(json)).toBe("# Canvas: 1 node, 0 edges\n\n[text]\nLaunch plan")
  })

  it("throws on a second leading byte-order mark, which is not JSON", () => {
    const json = `${BYTE_ORDER_MARK}${BYTE_ORDER_MARK}${canvasJson([textNode({})])}`

    expect(() => linearizeCanvas(json)).toThrow(/^invalid \.canvas JSON: /)
  })
})

describe("extractCanvasLinks", () => {
  /** A file card at a fixed position; only its id and path vary. */
  const fileNode = (id: string, file: string): Record<string, unknown> => ({
    id,
    type: "file",
    x: 0,
    y: 0,
    width: 400,
    height: 300,
    file,
  })

  /** A group at a fixed position that shows `background` as its background image. */
  const groupWithBackground = (id: string, background: string): Record<string, unknown> => ({
    id,
    type: "group",
    x: 0,
    y: 0,
    width: 400,
    height: 300,
    label: "Trip",
    background,
    backgroundStyle: "cover",
  })

  it("lists each file card's path as written", () => {
    const json = canvasJson([
      fileNode("f1", "Notes/Plan.md"),
      fileNode("f2", "Diagrams/arch.png"),
      fileNode("f3", "Plan.pdf"),
    ])

    expect(extractCanvasLinks(json)).toEqual({
      exactPaths: ["Notes/Plan.md", "Diagrams/arch.png", "Plan.pdf"],
      textCardLinks: [],
    })
  })

  it("lists a group's background image as written", () => {
    const json = canvasJson([
      groupWithBackground("g1", "photos/kyoto.png"),
      groupWithBackground("g2", "https://example.com/map.png"),
    ])

    expect(extractCanvasLinks(json)).toEqual({
      exactPaths: ["photos/kyoto.png", "https://example.com/map.png"],
      textCardLinks: [],
    })
  })

  it("lists an image shown by two groups and a file card once", () => {
    const json = canvasJson([
      groupWithBackground("g1", "photos/kyoto.png"),
      fileNode("f1", "photos/kyoto.png"),
      groupWithBackground("g2", "photos/kyoto.png"),
    ])

    expect(extractCanvasLinks(json)).toEqual({
      exactPaths: ["photos/kyoto.png"],
      textCardLinks: [],
    })
  })

  it("ignores a background on a text card or a file card", () => {
    const json = canvasJson([
      { ...textNode({ id: "t1", text: "[[Kept]]" }), background: "photos/on-text.png" },
      { ...fileNode("f1", "Notes/Plan.md"), background: "photos/on-file.png" },
    ])

    expect(extractCanvasLinks(json)).toEqual({
      exactPaths: ["Notes/Plan.md"],
      textCardLinks: ["Kept"],
    })
  })

  it("skips a background over the link-target limit", () => {
    const json = canvasJson([
      groupWithBackground("g1", "y".repeat(10_237)),
      groupWithBackground("g2", "photos/kyoto.png"),
    ])

    expect(extractCanvasLinks(json)).toEqual({
      exactPaths: ["photos/kyoto.png"],
      textCardLinks: [],
    })
  })

  it("skips a file card path over the link-target limit", () => {
    const keptPath = `${"a/".repeat(2000)}${"y".repeat(95)}`
    const json = canvasJson([fileNode("f1", keptPath), fileNode("f2", "y".repeat(10_237))])

    expect(Buffer.byteLength(keptPath)).toBe(4095)
    expect(extractCanvasLinks(json)).toEqual({ exactPaths: [keptPath], textCardLinks: [] })
  })

  it(
    "skips 2,000 file card paths over the link-target limit in time linear in their count, keeping a short one",
    () => {
      const helperPath = new URL("./helpers/link-target-growth.ts", import.meta.url)
      const output = execFileSync(
        process.execPath,
        ["--import", "tsx", helperPath.pathname, "canvas-file-cards"],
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

  it("lists the target of every link form typed in a text card", () => {
    const json = canvasJson([
      textNode({
        id: "t1",
        text: "[[A]] [[B|alias]] [[C#h]] [[D#^b]] ![[E.png]] [f](F.md)",
      }),
    ])

    expect(extractCanvasLinks(json)).toEqual({
      exactPaths: [],
      textCardLinks: ["F.md", "A", "B", "C", "D", "E.png"],
    })
  })

  it("keeps a relative link's target as written", () => {
    const json = canvasJson([textNode({ id: "t1", text: "Up one folder: [[../Note]]" })])

    expect(extractCanvasLinks(json)).toEqual({ exactPaths: [], textCardLinks: ["../Note"] })
  })

  it("leaves out a link inside inline code", () => {
    const json = canvasJson([textNode({ id: "t1", text: "Typed `[[Code]]` beside [[Kept]]" })])

    expect(extractCanvasLinks(json)).toEqual({ exactPaths: [], textCardLinks: ["Kept"] })
  })

  it("leaves out a link inside a fenced block", () => {
    const json = canvasJson([textNode({ id: "t1", text: "[[Kept]]\n\n```\n[[Fenced]]\n```" })])

    expect(extractCanvasLinks(json)).toEqual({ exactPaths: [], textCardLinks: ["Kept"] })
  })

  it("reads a file card and a text card from the same canvas", () => {
    const json = canvasJson([
      fileNode("f1", "Notes/Plan.md"),
      textNode({ id: "t1", text: "See [[Backlog]]" }),
    ])

    expect(extractCanvasLinks(json)).toEqual({
      exactPaths: ["Notes/Plan.md"],
      textCardLinks: ["Backlog"],
    })
  })

  it("lists a link typed in two text cards once", () => {
    const json = canvasJson([
      textNode({ id: "t1", text: "[[Plan]] and [[Backlog]]" }),
      textNode({ id: "t2", text: "Again [[Plan]]" }),
    ])

    expect(extractCanvasLinks(json)).toEqual({
      exactPaths: [],
      textCardLinks: ["Plan", "Backlog"],
    })
  })

  it("lists a path shown by two file cards once", () => {
    const json = canvasJson([fileNode("f1", "Notes/Plan.md"), fileNode("f2", "Notes/Plan.md")])

    expect(extractCanvasLinks(json)).toEqual({
      exactPaths: ["Notes/Plan.md"],
      textCardLinks: [],
    })
  })

  it("finds no link in an empty text card", () => {
    const json = canvasJson([
      textNode({ id: "t1", text: "" }),
      textNode({ id: "t2", text: "[[Kept]]" }),
    ])

    expect(extractCanvasLinks(json)).toEqual({ exactPaths: [], textCardLinks: ["Kept"] })
  })

  it("finds no link in text cards without one", () => {
    const json = canvasJson([
      textNode({ id: "t1", text: "just text" }),
      textNode({ id: "t2", text: "more text" }),
    ])

    expect(extractCanvasLinks(json)).toEqual({ exactPaths: [], textCardLinks: [] })
  })

  it("skips a file card with no file field", () => {
    const json = canvasJson([
      { id: "f1", type: "file", x: 0, y: 0, width: 400, height: 300 },
      fileNode("f2", "Diagrams/arch.png"),
    ])

    expect(extractCanvasLinks(json)).toEqual({
      exactPaths: ["Diagrams/arch.png"],
      textCardLinks: [],
    })
  })

  it.each([
    { label: "a file card with an empty path", node: fileNode("n1", "") },
    { label: "a group with an empty background", node: groupWithBackground("n1", "") },
    {
      label: "a group whose background is not a string",
      node: { ...groupWithBackground("n1", ""), background: 5 },
    },
  ])("lists no path for $label", ({ node }) => {
    const json = canvasJson([node, groupWithBackground("g1", "photos/kyoto.png")])

    expect(extractCanvasLinks(json)).toEqual({
      exactPaths: ["photos/kyoto.png"],
      textCardLinks: [],
    })
  })

  it("skips cards missing required geometry fields", () => {
    const json = canvasJson([
      { id: "bad-file", type: "file", file: "Notes/missing-geom.md" },
      { id: "bad-text", type: "text", text: "[[No Geometry]]" },
      fileNode("good", "Notes/has-geom.md"),
    ])

    expect(extractCanvasLinks(json)).toEqual({
      exactPaths: ["Notes/has-geom.md"],
      textCardLinks: [],
    })
  })

  it("ignores link-type nodes and a group's label", () => {
    const json = canvasJson([
      {
        id: "l1",
        type: "link",
        x: 0,
        y: 0,
        width: 400,
        height: 300,
        url: "https://example.com",
      },
      {
        id: "g1",
        type: "group",
        x: 0,
        y: 0,
        width: 400,
        height: 300,
        label: "[[Group Label]]",
      },
      fileNode("f1", "Notes/real.md"),
    ])

    expect(extractCanvasLinks(json)).toEqual({
      exactPaths: ["Notes/real.md"],
      textCardLinks: [],
    })
  })

  it.each([
    { label: "an object with no nodes key", canvas: "{}" },
    { label: "a nodes value that is not an array", canvas: '{"nodes":"[[Plan]]"}' },
    { label: "a top-level array", canvas: '[{"type":"text","text":"[[Plan]]"}]' },
    { label: "a top-level null", canvas: "null" },
  ])("finds no links in $label", ({ canvas }) => {
    expect(extractCanvasLinks(canvas)).toEqual({ exactPaths: [], textCardLinks: [] })
  })

  it("throws on unparseable JSON", () => {
    expect(() => extractCanvasLinks("{not json")).toThrow(/^invalid \.canvas JSON: /)
  })

  it("reads the links of a canvas that starts with a byte-order mark", () => {
    const json = `${BYTE_ORDER_MARK}${canvasJson([
      fileNode("f1", "Notes/Plan.md"),
      textNode({ id: "t1", text: "See [[Backlog]]" }),
    ])}`

    expect(extractCanvasLinks(json)).toEqual({
      exactPaths: ["Notes/Plan.md"],
      textCardLinks: ["Backlog"],
    })
  })
})

describe("rewriteCanvasLinks", () => {
  /** A canvas in the exact layout Obsidian saves, with no trailing newline. */
  const obsidianCanvas = [
    "{",
    '\t"nodes":[',
    '\t\t{"id":"f1","type":"file","file":"Inbox/Note.md","subpath":"#Goals","x":0,"y":0,"width":400,"height":400,"color":"4"},',
    '\t\t{"id":"t1","type":"text","text":"See [[Inbox/Note]]\\nand [[Other]]","x":500,"y":0,"width":250,"height":60},',
    '\t\t{"id":"f2","type":"file","file":"Other.md","x":0,"y":500,"width":400,"height":400},',
    '\t\t{"id":"t2","type":"text","text":"No links here","x":500,"y":500,"width":250,"height":60}',
    "\t],",
    '\t"edges":[',
    '\t\t{"id":"e1","fromNode":"f1","fromSide":"right","toNode":"t1","toSide":"left","label":"see"}',
    "\t]",
    "}",
  ].join("\n")

  /** Rewrites only "[[Inbox/Note]]" and "Inbox/Note.md", so every other card
   *  and path is a decoy that must come back unchanged. */
  const rewriteCardText = (text: string): { text: string; linksRewritten: number } => {
    const linksRewritten = text.split("[[Inbox/Note]]").length - 1
    return { text: text.replaceAll("[[Inbox/Note]]", "[[Projects/Note]]"), linksRewritten }
  }
  const rewriteExactPath = (exactPath: string): string | null => {
    return exactPath === "Inbox/Note.md" ? "Projects/Note.md" : null
  }

  it("rewrites the matching file card and text card and writes the canvas back in Obsidian's layout", () => {
    const result = rewriteCanvasLinks({
      canvasJson: obsidianCanvas,
      rewriteCardText,
      rewriteExactPath,
    })

    expect(result).toEqual({
      content: [
        "{",
        '\t"nodes":[',
        '\t\t{"id":"f1","type":"file","file":"Projects/Note.md","subpath":"#Goals","x":0,"y":0,"width":400,"height":400,"color":"4"},',
        '\t\t{"id":"t1","type":"text","text":"See [[Projects/Note]]\\nand [[Other]]","x":500,"y":0,"width":250,"height":60},',
        '\t\t{"id":"f2","type":"file","file":"Other.md","x":0,"y":500,"width":400,"height":400},',
        '\t\t{"id":"t2","type":"text","text":"No links here","x":500,"y":500,"width":250,"height":60}',
        "\t],",
        '\t"edges":[',
        '\t\t{"id":"e1","fromNode":"f1","fromSide":"right","toNode":"t1","toSide":"left","label":"see"}',
        "\t]",
        "}",
      ].join("\n"),
      linksRewritten: 2,
    })
  })

  it("rewrites a canvas that starts with a byte-order mark and saves it without the mark", () => {
    const result = rewriteCanvasLinks({
      canvasJson: `${BYTE_ORDER_MARK}${obsidianCanvas}`,
      rewriteCardText,
      rewriteExactPath,
    })

    expect(result).toEqual({
      content: [
        "{",
        '\t"nodes":[',
        '\t\t{"id":"f1","type":"file","file":"Projects/Note.md","subpath":"#Goals","x":0,"y":0,"width":400,"height":400,"color":"4"},',
        '\t\t{"id":"t1","type":"text","text":"See [[Projects/Note]]\\nand [[Other]]","x":500,"y":0,"width":250,"height":60},',
        '\t\t{"id":"f2","type":"file","file":"Other.md","x":0,"y":500,"width":400,"height":400},',
        '\t\t{"id":"t2","type":"text","text":"No links here","x":500,"y":500,"width":250,"height":60}',
        "\t],",
        '\t"edges":[',
        '\t\t{"id":"e1","fromNode":"f1","fromSide":"right","toNode":"t1","toSide":"left","label":"see"}',
        "\t]",
        "}",
      ].join("\n"),
      linksRewritten: 2,
    })
  })

  it("returns null for a canvas that starts with a byte-order mark and has no matching link", () => {
    const result = rewriteCanvasLinks({
      canvasJson: `${BYTE_ORDER_MARK}${obsidianCanvas}`,
      rewriteCardText: (text) => ({ text, linksRewritten: 0 }),
      rewriteExactPath: () => null,
    })

    expect(result).toBeNull()
  })

  it("returns null when no link changes, so the caller leaves the file alone", () => {
    const result = rewriteCanvasLinks({
      canvasJson: obsidianCanvas,
      rewriteCardText: (text) => ({ text: `${text} changed`, linksRewritten: 0 }),
      rewriteExactPath: () => null,
    })

    expect(result).toBeNull()
  })

  it("keeps a card's original text when its rewrite reports no changed link", () => {
    const result = rewriteCanvasLinks({
      canvasJson: canvasJson([
        textNode({ id: "t1", text: "untouched" }),
        { id: "f1", type: "file", x: 0, y: 0, width: 400, height: 300, file: "Inbox/Note.md" },
      ]),
      rewriteCardText: (text) => ({ text: `${text} changed`, linksRewritten: 0 }),
      rewriteExactPath,
    })

    expect(result).toEqual({
      content: [
        "{",
        '\t"nodes":[',
        '\t\t{"id":"t1","type":"text","x":0,"y":0,"width":200,"height":100,"text":"untouched"},',
        '\t\t{"id":"f1","type":"file","x":0,"y":0,"width":400,"height":300,"file":"Projects/Note.md"}',
        "\t],",
        '\t"edges":[]',
        "}",
      ].join("\n"),
      linksRewritten: 1,
    })
  })

  it("rewrites the background of each group that shows the moved file, and counts each one", () => {
    const canvas = [
      "{",
      '\t"nodes":[',
      '\t\t{"id":"g1","type":"group","x":0,"y":0,"width":400,"height":300,"label":"Kyoto","background":"pics/bg.png","backgroundStyle":"ratio"},',
      '\t\t{"id":"g2","type":"group","x":500,"y":0,"width":400,"height":300,"background":"pics/other.png"},',
      '\t\t{"id":"f1","type":"file","file":"pics/bg.png","x":0,"y":500,"width":400,"height":400},',
      '\t\t{"id":"g3","type":"group","background":"pics/bg.png","x":500,"y":500,"width":400,"height":300,"custom":{"kept":true}}',
      "\t],",
      '\t"edges":[',
      '\t\t{"id":"e1","fromNode":"g1","fromSide":"right","toNode":"f1","toSide":"left"}',
      "\t]",
      "}",
    ].join("\n")

    const result = rewriteCanvasLinks({
      canvasJson: canvas,
      rewriteCardText,
      rewriteExactPath: (exactPath) => (exactPath === "pics/bg.png" ? "art/kyoto.png" : null),
    })

    expect(result).toEqual({
      content: [
        "{",
        '\t"nodes":[',
        '\t\t{"id":"g1","type":"group","x":0,"y":0,"width":400,"height":300,"label":"Kyoto","background":"art/kyoto.png","backgroundStyle":"ratio"},',
        '\t\t{"id":"g2","type":"group","x":500,"y":0,"width":400,"height":300,"background":"pics/other.png"},',
        '\t\t{"id":"f1","type":"file","file":"art/kyoto.png","x":0,"y":500,"width":400,"height":400},',
        '\t\t{"id":"g3","type":"group","background":"art/kyoto.png","x":500,"y":500,"width":400,"height":300,"custom":{"kept":true}}',
        "\t],",
        '\t"edges":[',
        '\t\t{"id":"e1","fromNode":"g1","fromSide":"right","toNode":"f1","toSide":"left"}',
        "\t]",
        "}",
      ].join("\n"),
      linksRewritten: 3,
    })
  })

  it("leaves a background on a text, file or link card unchanged", () => {
    const result = rewriteCanvasLinks({
      canvasJson: canvasJson([
        { ...textNode({ id: "t1", text: "No link" }), background: "Inbox/Note.md" },
        {
          id: "f1",
          type: "file",
          x: 0,
          y: 0,
          width: 400,
          height: 300,
          file: "Other.md",
          background: "Inbox/Note.md",
        },
        {
          id: "l1",
          type: "link",
          x: 0,
          y: 0,
          width: 400,
          height: 300,
          url: "https://example.com",
          background: "Inbox/Note.md",
        },
      ]),
      rewriteCardText,
      rewriteExactPath,
    })

    expect(result).toBeNull()
  })

  it("skips nodes missing geometry, matching the links the index records", () => {
    const result = rewriteCanvasLinks({
      canvasJson: canvasJson([
        { id: "f1", type: "file", file: "Inbox/Note.md" },
        { id: "t1", type: "text", text: "See [[Inbox/Note]]" },
      ]),
      rewriteCardText,
      rewriteExactPath,
    })

    expect(result).toBeNull()
  })

  it("keeps a trailing newline and any top-level property besides nodes and edges", () => {
    const canvas = `{"nodes":[{"id":"f1","type":"file","file":"Inbox/Note.md","x":0,"y":0,"width":1,"height":1}],"edges":[],"metadata":{"version":"1.0"}}\n`

    const result = rewriteCanvasLinks({ canvasJson: canvas, rewriteCardText, rewriteExactPath })

    expect(result).toEqual({
      content: [
        "{",
        '\t"nodes":[',
        '\t\t{"id":"f1","type":"file","file":"Projects/Note.md","x":0,"y":0,"width":1,"height":1}',
        "\t],",
        '\t"edges":[],',
        '\t"metadata":{"version":"1.0"}',
        "}\n",
      ].join("\n"),
      linksRewritten: 1,
    })
  })

  // Two cases hold Inbox/Note.md, which rewriteExactPath would change, so the
  // missing nodes list is the only reason nothing is rewritten.
  it.each([
    { label: "no nodes key", canvas: '{"edges":[]}' },
    { label: "a nodes value that is not an array", canvas: '{"nodes":"Inbox/Note.md"}' },
    {
      label: "a top-level array",
      canvas: '[{"id":"f1","type":"file","file":"Inbox/Note.md","x":0,"y":0,"width":1,"height":1}]',
    },
    { label: "a top-level null", canvas: "null" },
  ])("returns null for a canvas with $label", ({ canvas }) => {
    expect(rewriteCanvasLinks({ canvasJson: canvas, rewriteCardText, rewriteExactPath })).toBeNull()
  })

  it("throws on unparseable JSON", () => {
    const rewriteInvalidCanvas = (): void => {
      rewriteCanvasLinks({ canvasJson: "{not json", rewriteCardText, rewriteExactPath })
    }

    expect(rewriteInvalidCanvas).toThrow(/^invalid \.canvas JSON: /)
  })
})

const groupNode = (index: number): Record<string, unknown> => ({
  id: `g${String(index).padStart(5, "0")}`,
  type: "group",
  label: `Group ${index}`,
  x: index * 30,
  y: 0,
  width: 20,
  height: 20,
})

const separatedCanvas = (counts: {
  groups: number
  contentNodes: number
}): {
  json: string
  nested: string
  flat: string
} => {
  const groups = Array.from({ length: counts.groups }, (_, index) => groupNode(index))
  const contentNodes = Array.from({ length: counts.contentNodes }, (_, index) =>
    textNode({
      id: `n${index}`,
      text: `Text ${index}`,
      x: index * 30 + 1,
      y: 1,
      width: 1,
      height: 1,
    }),
  )
  const overview = `# Canvas: ${counts.groups + counts.contentNodes} nodes, 0 edges`
  const contentSections = contentNodes.map((_, index) => `[text]\nText ${index}`)
  const groupSections = groups.map((_, index) => `## Group: Group ${index}`)
  const nestedGroupSections = groupSections.flatMap((heading, index) => {
    const content = contentSections[index]
    return content ? [heading, content] : [heading]
  })
  return {
    json: canvasJson([...contentNodes, ...groups]),
    nested: [overview, ...contentSections.slice(counts.groups), ...nestedGroupSections].join(
      "\n\n",
    ),
    flat: [overview, ...groupSections, ...contentSections].join("\n\n"),
  }
}

describe("canvas ownership work and rendering depth", () => {
  it("renders nested duplicate IDs once in a parent-killed child", () => {
    expect(readParserComplexityReport("canvas-cycle")).toEqual({
      fixture: "canvas-cycle",
      node: process.version,
      semantics: "exact",
    })
  }, 35_000)

  it("renders each child only under its owning node when parent IDs repeat", () => {
    const nodes = [
      { ...groupNode(0), id: "a", label: "First" },
      { ...groupNode(0), id: "a", label: "Second", x: 100 },
      { ...groupNode(0), id: "b", label: "Child", x: 1, y: 1, width: 10, height: 10 },
      textNode({ id: "text", text: "Body", x: 2, y: 2, width: 1, height: 1 }),
    ]
    expect(linearizeCanvas(canvasJson(nodes))).toBe(
      [
        "# Canvas: 4 nodes, 0 edges",
        "## Group: First",
        "### Group: Child",
        "[text]\nBody",
        "## Group: Second",
      ].join("\n\n"),
    )
  })

  it("nests a card under the group around it when the two share an ID", () => {
    const nodes = [
      { ...groupNode(0), id: "shared", label: "Box", width: 100, height: 100 },
      textNode({ id: "shared", text: "Inside", x: 10, y: 10, width: 10, height: 10 }),
      textNode({ id: "loose", text: "Outside", x: 200, y: 0, width: 10, height: 10 }),
    ]
    expect(linearizeCanvas(canvasJson(nodes))).toBe(
      ["# Canvas: 3 nodes, 0 edges", "[text]\nOutside", "## Group: Box", "[text]\nInside"].join(
        "\n\n",
      ),
    )
  })

  it("nests a group under a larger group that shares its ID", () => {
    const nodes = [
      { ...groupNode(0), id: "shared", label: "Outer", width: 100, height: 100 },
      { ...groupNode(0), id: "shared", label: "Inner", x: 10, y: 10, width: 20, height: 20 },
    ]
    expect(linearizeCanvas(canvasJson(nodes))).toBe(
      ["# Canvas: 2 nodes, 0 edges", "## Group: Outer", "### Group: Inner"].join("\n\n"),
    )
  })

  it("renders 28 duplicate-ID groups once within the parent watchdog", () => {
    expect(readParserComplexityReport("canvas-duplicate-ids")).toEqual({
      fixture: "canvas-duplicate-ids",
      node: process.version,
      inputBytes: 2590,
      nodeCount: 28,
      headingCount: 28,
      medianMs: expect.any(Number),
      semantics: "exact",
    })
  }, 35_000)

  it("renders up to 13,000 edges between a long-URL card and a 100,000-line card in linear time", () => {
    expect(readParserComplexityReport("canvas-edge-names")).toEqual({
      fixture: "canvas-edge-names",
      node: process.version,
      inputBytes: 688_168,
      outputChars: 1_563_071,
      scales: [1, 2, 4],
      mediansMs: [expect.any(Number), expect.any(Number), expect.any(Number)],
      semantics: "exact",
    })
  }, 35_000)

  it("renders crossed groups linearly in their group pairs up to the ownership budget", () => {
    expect(readParserComplexityReport("canvas-cross")).toEqual({
      fixture: "canvas-cross",
      node: process.version,
      checksPerCanvas: 16_000_000,
      groupCounts: [500, 2_000],
      mediansMs: [expect.any(Number), expect.any(Number)],
      semantics: "exact",
    })
  }, 35_000)

  it("renders five canvases at the ownership budget in time linear in their count", () => {
    expect(readParserComplexityReport("canvas-multiple")).toEqual({
      fixture: "canvas-multiple",
      node: process.version,
      checksPerCanvas: 16_000_000,
      copyCounts: [1, 5],
      mediansMs: [expect.any(Number), expect.any(Number)],
      semantics: "exact",
    })
  }, 35_000)

  it("renders identical-rectangle depth linearly in its group pairs in a parent-killed child", () => {
    expect(readParserComplexityReport("canvas-depth")).toEqual({
      fixture: "canvas-depth",
      node: process.version,
      groupCounts: [500, 2_000],
      mediansMs: [expect.any(Number), expect.any(Number)],
      semantics: "exact",
    })
  }, 35_000)

  it("renders canvases past the pair budget flat, linearly in their nodes, in a parent-killed child", () => {
    expect(readParserComplexityReport("canvas-flat")).toEqual({
      fixture: "canvas-flat",
      node: process.version,
      contentCounts: [25_000, 50_000, 100_000],
      mediansMs: [expect.any(Number), expect.any(Number), expect.any(Number)],
      semantics: "exact",
    })
  }, 35_000)

  it.each([
    { label: "zero groups", groups: 0, contentNodes: 100_000, nested: true },
    { label: "one group at budget", groups: 1, contentNodes: 15_999_999, nested: true },
    {
      label: "one group one check above budget",
      groups: 1,
      contentNodes: 16_000_000,
      nested: false,
    },
    { label: "both axes at budget", groups: 2000, contentNodes: 6000, nested: true },
    { label: "both axes above budget", groups: 2000, contentNodes: 6001, nested: false },
    { label: "group axis at budget", groups: 4000, contentNodes: 0, nested: true },
    { label: "group axis above budget", groups: 4001, contentNodes: 0, nested: false },
  ])("uses both axes for $label without allocating nodes", ({ groups, contentNodes, nested }) => {
    expect(canNestCanvasGroups({ groups, contentNodes })).toBe(nested)
  })

  it.each([
    { groups: 2000, contentNodes: 2000, nested: true },
    { groups: 2000, contentNodes: 6000, nested: true },
    { groups: 2000, contentNodes: 6001, nested: false },
    { groups: 4000, contentNodes: 4000, nested: false },
    { groups: 8000, contentNodes: 8000, nested: false },
    { groups: 8000, contentNodes: 8001, nested: false },
    { groups: 2000, contentNodes: 100_000, nested: false },
    { groups: 4001, contentNodes: 1, nested: false },
    { groups: 0, contentNodes: 4, nested: true },
  ])(
    "renders every section with $groups groups and $contentNodes content nodes",
    ({ groups, contentNodes, nested }) => {
      const fixture = separatedCanvas({ groups, contentNodes })
      expect(linearizeCanvas(fixture.json)).toBe(nested ? fixture.nested : fixture.flat)
    },
  )

  it("skips every ownership scan above budget before constructing group maps", () => {
    const fixture = separatedCanvas({ groups: 2000, contentNodes: 6001 })
    const nativeFilter = Array.prototype.filter
    // Ownership filters scan the 2,000-group array; node parsing filters scan all 8,001 nodes.
    let ownershipScans = 0
    const filter = vi.spyOn(Array.prototype, "filter").mockImplementation(function (
      this: unknown[],
      predicate,
      thisArg,
    ) {
      if (this.length === 2000) ownershipScans++
      return nativeFilter.call(this, predicate, thisArg)
    })
    try {
      expect(linearizeCanvas(fixture.json)).toBe(fixture.flat)
      expect(ownershipScans).toBe(0)
    } finally {
      filter.mockRestore()
    }
  })

  it("renders a 2,000-group identical-rectangle chain once with H6 capping", () => {
    const groups = Array.from({ length: 2000 }, (_, index) => ({ ...groupNode(index), x: 0 }))
    const expectedGroups = groups
      .toReversed()
      .map((_, index) => `${"#".repeat(Math.min(2 + index, 6))} Group: Group ${1999 - index}`)
    expect(linearizeCanvas(canvasJson(groups))).toBe(
      ["# Canvas: 2000 nodes, 0 edges", ...expectedGroups].join("\n\n"),
    )
  })

  it("preserves flat labels, reading order and all connection names and labels", () => {
    const padding = Array.from({ length: 4001 }, (_, index) => ({
      ...groupNode(index),
      label: undefined,
      y: 10,
    }))
    const nodes = [
      { ...groupNode(0), id: "group", label: "Named", x: 0, y: -2 },
      textNode({ id: "text", x: 0, y: -1, text: "## Title\nBody" }),
      {
        id: "file",
        type: "file",
        x: 0,
        y: 0,
        width: 1,
        height: 1,
        file: "Folder/Note.md",
        subpath: "#Heading",
      },
      { id: "link", type: "link", x: 0, y: 1, width: 1, height: 1, url: "https://example.com" },
      { id: "unknown", type: "custom", x: 0, y: 2, width: 1, height: 1 },
      { id: "invalid", type: "text", text: "Dropped" },
      ...padding,
    ]
    const edges = [
      { fromNode: "group", toNode: "text", label: "names" },
      { fromNode: "file", toNode: "link", label: "" },
      { fromNode: "unknown", toNode: "absent", label: "missing" },
      { fromNode: "g00000", toNode: "group" },
      { fromNode: "invalid" },
    ]
    expect(linearizeCanvas(canvasJson(nodes, edges))).toBe(
      [
        "# Canvas: 4006 nodes, 4 edges",
        "## Group: Named",
        "[text]\n## Title\nBody",
        "[file] → Folder/Note.md#Heading",
        "[link] → https://example.com",
        "[custom]",
        ...padding.map(() => "## Group: (unlabeled)"),
        "## Connections",
        "Named → Title (names)",
        "Note.md → https://example.com",
        '(custom node) → (missing node "absent") (missing)',
        "(unlabeled group) → Named",
      ].join("\n\n"),
    )
  })
})

describe("linearizeCanvas node ids", () => {
  type IdGrowthMeasurement = { label: string; rendersExpected: boolean; leastMs: number }

  const readIdGrowth = (variant: "text-cards" | "identical-groups"): IdGrowthMeasurement[] => {
    const helperPath = new URL("./helpers/canvas-id-growth.ts", import.meta.url)
    const output = execFileSync(
      process.execPath,
      ["--expose-gc", "--import", "tsx", helperPath.pathname, variant],
      {
        encoding: "utf8",
        timeout: CHILD_DEADLINE_MS,
        killSignal: "SIGKILL",
      },
    )
    return JSON.parse(output).measurements
  }

  it(
    "renders text cards with long shared-prefix ids in n log n time in the card count",
    () => {
      const measurements = readIdGrowth("text-cards")
      const [small, large] = measurements
      // Ranking sorts three ids per card (its own and its edge's two endpoints),
      // so eight times the cards takes about 8 × log(6,000) / log(750) times as long.
      const sortGrowth = (8 * Math.log(6_000)) / Math.log(750)

      expect(
        measurements.map(({ label, rendersExpected }) => ({ label, rendersExpected })),
      ).toEqual([
        { label: "250", rendersExpected: true },
        { label: "2000", rendersExpected: true },
      ])
      expect(large?.leastMs).toBeLessThanOrEqual(
        Math.max(TIMING_FLOOR_MS, small?.leastMs ?? 0) * sortGrowth * LINEAR_GROWTH_ALLOWANCE,
      )
    },
    CHILD_TEST_TIMEOUT_MS,
  )

  it(
    "nests identical groups with 4,096-character ids in about the time 16-character ids take",
    () => {
      const measurements = readIdGrowth("identical-groups")
      const [shortIds, longIds] = measurements

      expect(
        measurements.map(({ label, rendersExpected }) => ({ label, rendersExpected })),
      ).toEqual([
        { label: "16", rendersExpected: true },
        { label: "4096", rendersExpected: true },
      ])
      // Nesting tests every pair of groups whatever the id length, so the
      // check compares id lengths at one size instead of two sizes. Parsing and
      // sorting the ids adds work that grows with their length, so the long ids
      // may take twice as long.
      expect(longIds?.leastMs).toBeLessThanOrEqual(
        Math.max(TIMING_FLOOR_MS, shortIds?.leastMs ?? 0) * 2 * LINEAR_GROWTH_ALLOWANCE,
      )
    },
    CHILD_TEST_TIMEOUT_MS,
  )

  it("breaks group ties by UTF-16 code unit order of the ids, where locale order would reverse them", () => {
    const json = canvasJson([
      { id: "z", type: "group", label: "Zed", x: 0, y: 0, width: 100, height: 100 },
      // "é" sorts after "z" by UTF-16 code unit, though localeCompare puts it first.
      { id: "é", type: "group", label: "Acute", x: 0, y: 0, width: 100, height: 100 },
      textNode({ id: "inside", x: 10, y: 10, width: 10, height: 10, text: "in both" }),
      { id: "p", type: "group", label: "Pea", x: 1000, y: 0, width: 100, height: 100 },
      { id: "q", type: "group", label: "Queue", x: 1010, y: 0, width: 100, height: 100 },
      textNode({ id: "member", x: 1020, y: 10, width: 10, height: 10, text: "shared" }),
    ])

    expect(linearizeCanvas(json)).toBe(
      [
        "# Canvas: 6 nodes, 0 edges",
        "## Group: Acute",
        "### Group: Zed",
        "[text]\nin both",
        "## Group: Pea",
        "[text]\nshared",
        "## Group: Queue",
      ].join("\n\n"),
    )
  })

  it("names the last node in reading order for an edge to a repeated id, whatever the JSON order", () => {
    const json = canvasJson(
      [
        textNode({ id: "dup", x: 0, y: 100, width: 10, height: 10, text: "lower dup" }),
        textNode({ id: "dup", x: 0, y: 0, width: 10, height: 10, text: "upper dup" }),
        textNode({ id: "source", x: 0, y: 200, width: 10, height: 10, text: "source" }),
      ],
      [{ fromNode: "source", toNode: "dup" }],
    )

    expect(linearizeCanvas(json)).toBe(
      [
        "# Canvas: 3 nodes, 1 edge",
        "[text]\nupper dup",
        "[text]\nlower dup",
        "[text]\nsource",
        "## Connections\n\nsource → lower dup",
      ].join("\n\n"),
    )
  })

  it("marks an edge endpoint missing when its id sorts between the ids of existing nodes", () => {
    const json = canvasJson(
      [
        textNode({ id: "a", x: 0, y: 0, width: 10, height: 10, text: "first" }),
        textNode({ id: "c", x: 0, y: 100, width: 10, height: 10, text: "third" }),
      ],
      [{ fromNode: "a", toNode: "b" }],
    )

    expect(linearizeCanvas(json)).toBe(
      [
        "# Canvas: 2 nodes, 1 edge",
        "[text]\nfirst",
        "[text]\nthird",
        '## Connections\n\nfirst → (missing node "b")',
      ].join("\n\n"),
    )
  })
})
