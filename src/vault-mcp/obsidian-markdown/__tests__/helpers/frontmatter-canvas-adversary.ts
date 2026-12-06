import { fileURLToPath } from "node:url"
import assert from "node:assert/strict"
import { execFileSync } from "node:child_process"
import { linearizeCanvas } from "../../canvas.js"
import { parseNote, UnsupportedPropertiesBlockError } from "../../frontmatter.js"
import { assertLinearGrowth, measureCpuMedians, TIMING_FLOOR_MS } from "./linear-timing.js"

const parserWorkerPath = fileURLToPath(import.meta.url)

export const readParserComplexityReport = (fixture: string): unknown => {
  // Node's parent watchdog kills and reaps a stuck synchronous parser before returning.
  const output = execFileSync(
    process.execPath,
    ["--expose-gc", "--import", "tsx", parserWorkerPath, fixture],
    {
      encoding: "utf8",
      timeout: 30_000,
      killSignal: "SIGKILL",
    },
  )
  return JSON.parse(output)
}

const yamlFixture = (size: number, duplicate: boolean): string => {
  const entries = Array.from({ length: size }, (_, index) => `k${index}: ${index}`)
  return ["---", ...entries, ...(duplicate ? ["k0: duplicate"] : []), "---", "body"].join("\n")
}

const canvasFixture = (counts: { groups: number; contentNodes: number; shape: string }): string => {
  const groups = Array.from({ length: counts.groups }, (_, index) => {
    const horizontal = index % 2 === 0
    const crossedGeometry = {
      x: horizontal ? -10 : 2,
      y: horizontal ? 2 : -10,
      width: horizontal ? 100 : 1,
      height: horizontal ? 1 : 100,
    }
    const geometry = (() => {
      if (counts.shape === "depth") return { x: 0, y: 0, width: 20, height: 20 }
      if (counts.shape === "separated") return { x: index * 30, y: 0, width: 20, height: 20 }
      return crossedGeometry
    })()
    return {
      id: `g${String(index).padStart(5, "0")}`,
      type: "group",
      label: `Group ${index}`,
      ...geometry,
    }
  })
  const nodes = Array.from({ length: counts.contentNodes }, (_, index) => ({
    id: `n${index}`,
    type: "text",
    text: `Text ${index}`,
    x: counts.shape === "separated" ? index * 30 + 1 : 0,
    y: counts.shape === "separated" ? 1 : 0,
    width: 1,
    height: 1,
  }))
  return JSON.stringify({ nodes: [...groups, ...nodes], edges: [] })
}

/** The median main-thread CPU milliseconds of a case with one size. */
const measureCpuMedian = (run: () => void): number => {
  const [medianMs] = measureCpuMedians({ sizes: [1], prepareRun: () => run })

  if (medianMs === undefined) throw new Error("missing timing median")
  return medianMs
}

/**
 * Every edge joins the same two cards: one whose name is a long URL, and one
 * whose name comes from the first line of a long text. At scale 4 the canvas
 * holds 13,000 edges, a 20,000-character URL and a 100,000-line text.
 */
const edgeNamesCase = (scale: number): { json: string; expected: string } => {
  const url = "x".repeat(5_000 * scale)
  const text = `Label${"\n".repeat(25_000 * scale)}`
  const edgeCount = 3_250 * scale
  const nodes = [
    { id: "link", type: "link", url, x: 0, y: 0, width: 1, height: 1 },
    { id: "text", type: "text", text, x: 0, y: 10, width: 1, height: 1 },
  ]
  const edges = Array.from({ length: edgeCount }, () => ({ fromNode: "link", toNode: "text" }))
  const edgeLines = Array.from({ length: edgeCount }, () => `${"x".repeat(100)}… → Label`)
  const expected = [
    `# Canvas: 2 nodes, ${edgeCount} edges`,
    `[link] → ${url}`,
    `[text]\n${text}`,
    ["## Connections", ...edgeLines].join("\n\n"),
  ].join("\n\n")
  return { json: JSON.stringify({ nodes, edges }), expected }
}

const yamlCase = (size: number, duplicate: boolean): (() => void) => {
  const note = yamlFixture(size, duplicate)

  if (!duplicate) {
    const data = Object.fromEntries(
      Array.from({ length: size }, (_, index) => [`k${index}`, index]),
    )

    return () => {
      assert.deepEqual(parseNote(note), { data, content: "body" })
    }
  }
  return () => {
    try {
      parseNote(note)
    } catch (error) {
      const expected = `properties block is not valid YAML at line ${size + 2}, column 1: Map keys must be unique`

      if (
        error instanceof UnsupportedPropertiesBlockError &&
        error.kind === "invalid-yaml" &&
        error.message === expected
      )
        return
      throw error
    }
    throw new Error("late duplicate was accepted")
  }
}

const canvasCase = (counts: {
  groups: number
  contentNodes: number
  shape: string
}): (() => void) => {
  const json = canvasFixture(counts)
  const groups = Array.from({ length: counts.groups }, (_, index) => `## Group: Group ${index}`)
  const content = Array.from({ length: counts.contentNodes }, (_, index) => `[text]\nText ${index}`)
  const overview = `# Canvas: ${counts.groups + counts.contentNodes} nodes, 0 edges`
  const depthGroups = groups
    .toReversed()
    .map(
      (_, index) =>
        `${"#".repeat(Math.min(2 + index, 6))} Group: Group ${counts.groups - index - 1}`,
    )
  const chainHeadings = (parity: number): string[] => {
    return groups
      .flatMap((_, index) => (index % 2 === parity ? [index] : []))
      .toReversed()
      .map((index, depth) => `${"#".repeat(Math.min(2 + depth, 6))} Group: Group ${index}`)
  }
  const readingGroups = [...chainHeadings(1), ...chainHeadings(0)]
  const nested = [
    overview,
    ...content,
    ...(counts.shape === "depth" ? depthGroups : readingGroups),
  ].join("\n\n")
  const expected =
    counts.shape === "separated" ? [overview, ...groups, ...content].join("\n\n") : nested
  return () => {
    const actual = linearizeCanvas(json)

    if (actual !== expected)
      throw new Error("canvas rendition differs from the complete expected output")
  }
}

const runFixture = (fixture: string): unknown => {
  if (fixture === "canvas-cycle") {
    const nodes = [
      { id: "a", type: "group", label: "Outer A", x: 0, y: 0, width: 30, height: 30 },
      { id: "b", type: "group", label: "B", x: 1, y: 1, width: 20, height: 20 },
      { id: "a", type: "group", label: "Inner A", x: 2, y: 2, width: 10, height: 10 },
    ]
    assert.equal(
      linearizeCanvas(JSON.stringify({ nodes, edges: [] })),
      [
        "# Canvas: 3 nodes, 0 edges",
        "## Group: Outer A",
        "### Group: B",
        "#### Group: Inner A",
      ].join("\n\n"),
    )
    return { fixture, node: process.version, semantics: "exact" }
  }
  if (fixture === "canvas-duplicate-ids") {
    const levels = 14
    const nodes = Array.from({ length: levels }, (_, level) => {
      return [0, 1].map((copy) => ({
        id: `g${String(level).padStart(3, "0")}`,
        type: "group",
        label: `level-${level}-copy-${copy}`,
        x: -level,
        y: -level,
        width: 10 + level * 2,
        height: 10 + level * 2,
      }))
    }).flat()
    const json = JSON.stringify({ nodes, edges: [] })
    const firstCopies = Array.from({ length: levels }, (_, depth) => {
      return `${"#".repeat(Math.min(2 + depth, 6))} Group: level-${levels - depth - 1}-copy-0`
    })
    const secondCopies = Array.from({ length: levels }, (_, level) => {
      return `${"#".repeat(Math.min(2 + levels - level - 1, 6))} Group: level-${level}-copy-1`
    })
    const expected = ["# Canvas: 28 nodes, 0 edges", ...firstCopies, ...secondCopies].join("\n\n")
    const render = (): number => {
      const actual = linearizeCanvas(json)
      const headingCount = actual.split("\n").filter((line) => line.includes("Group:")).length
      assert.equal(headingCount, nodes.length)
      assert.equal(actual, expected)
      return headingCount
    }
    const headingCount = render()
    const medianMs = measureCpuMedian(() => {
      render()
    })
    return {
      fixture,
      node: process.version,
      inputBytes: Buffer.byteLength(json),
      nodeCount: nodes.length,
      headingCount,
      medianMs,
      semantics: "exact",
    }
  }
  if (fixture === "canvas-edge-names") {
    // Scaling the edge count and both names' lengths together makes a
    // rendering that rescans a name for each edge grow quadratically.
    const scales = [1, 2, 4]
    const mediansMs = measureCpuMedians({
      sizes: scales,
      prepareRun: (scale) => {
        const { json, expected } = edgeNamesCase(scale)
        return () => {
          assert.equal(linearizeCanvas(json), expected)
        }
      },
    })
    const largest = edgeNamesCase(4)

    assertLinearGrowth({
      label: fixture,
      sizes: scales,
      medians: mediansMs,
      floorMs: TIMING_FLOOR_MS,
    })
    return {
      fixture,
      node: process.version,
      inputBytes: Buffer.byteLength(largest.json),
      outputChars: largest.expected.length,
      scales,
      mediansMs,
      semantics: "exact",
    }
  }
  if (fixture === "yaml-unique" || fixture === "yaml-duplicate") {
    const duplicate = fixture === "yaml-duplicate"
    const sizes = [25_000, 50_000, 100_000]
    // Three rounds keep the child well inside its deadline: one parse of
    // 100,000 keys takes over a second.
    const mediansMs = measureCpuMedians({
      sizes,
      prepareRun: (size) => yamlCase(size, duplicate),
      rounds: 3,
    })

    assertLinearGrowth({ label: fixture, sizes, medians: mediansMs, floorMs: TIMING_FLOOR_MS })
    return { fixture, node: process.version, sizes, mediansMs, semantics: "exact" }
  }
  if (fixture === "canvas-depth") {
    // Nesting tests every group against every other, so the work is linear in
    // the group pairs: the square of the group count. Quadrupling the groups
    // multiplies the pairs by 16, so the bound allows 32 times the smaller
    // median, while a cost cubic in the group count grows 64 times.
    const groupCounts = [500, 2_000]
    const mediansMs = measureCpuMedians({
      sizes: groupCounts,
      prepareRun: (groups) => canvasCase({ groups, contentNodes: 0, shape: "depth" }),
    })

    assertLinearGrowth({
      label: fixture,
      sizes: groupCounts.map((groups) => groups * groups),
      medians: mediansMs,
      floorMs: TIMING_FLOOR_MS,
    })
    return { fixture, node: process.version, groupCounts, mediansMs, semantics: "exact" }
  }
  if (fixture === "canvas-flat") {
    // Every canvas here is past the pair budget, so it renders flat in reading
    // order, in time linear in its node count up to the sort's log factor.
    const contentCounts = [25_000, 50_000, 100_000]
    const groups = 2_000
    const mediansMs = measureCpuMedians({
      sizes: contentCounts,
      prepareRun: (contentNodes) => canvasCase({ groups, contentNodes, shape: "separated" }),
    })

    assertLinearGrowth({
      label: fixture,
      sizes: contentCounts.map((contentNodes) => groups + contentNodes),
      medians: mediansMs,
      floorMs: TIMING_FLOOR_MS,
    })
    return { fixture, node: process.version, contentCounts, mediansMs, semantics: "exact" }
  }
  if (fixture === "canvas-cross") {
    // Each group is tested against every group and card, so the work is linear
    // in groups × (groups + cards), and the larger canvas sits at the pair
    // budget. Quadrupling the groups multiplies the pairs by 16, so the bound
    // allows 32 times the smaller median, while a cost cubic in the group
    // count grows 64 times.
    const groupCounts = [500, 2_000]
    const mediansMs = measureCpuMedians({
      sizes: groupCounts,
      prepareRun: (groups) => canvasCase({ groups, contentNodes: 3 * groups, shape: "cross" }),
    })

    assertLinearGrowth({
      label: fixture,
      sizes: groupCounts.map((groups) => groups * 4 * groups),
      medians: mediansMs,
      floorMs: TIMING_FLOOR_MS,
    })
    return {
      fixture,
      node: process.version,
      checksPerCanvas: 16_000_000,
      groupCounts,
      mediansMs,
      semantics: "exact",
    }
  }
  if (fixture === "canvas-multiple") {
    const run = canvasCase({ groups: 2000, contentNodes: 6000, shape: "cross" })
    const copyCounts = [1, 5]

    // Every copy is the same input, so input size cannot widen the gap between
    // one render and five; only state a render leaves behind can. A leak that
    // slows each later render by a few percent of the first stays under twice
    // linear growth here, so this check allows less than the default.
    const repeatedRenderAllowance = 1.5

    // Timed one count after the other, not interleaved, so state a render
    // leaves behind to slow the next renders shows in the five-copy median.
    const mediansMs = copyCounts.map((copies) => {
      return measureCpuMedian(() => {
        for (let index = 0; index < copies; index++) run()
      })
    })

    assertLinearGrowth({
      label: fixture,
      sizes: copyCounts,
      medians: mediansMs,
      floorMs: TIMING_FLOOR_MS,
      allowance: repeatedRenderAllowance,
    })
    return {
      fixture,
      node: process.version,
      checksPerCanvas: 16_000_000,
      copyCounts,
      mediansMs,
      semantics: "exact",
    }
  }
  throw new Error(`unknown adversarial fixture: ${fixture}`)
}

if (process.argv[1] === parserWorkerPath) {
  const fixture = process.argv[2]

  if (!fixture) throw new Error("missing adversarial fixture")
  process.stdout.write(`${JSON.stringify(runFixture(fixture))}\n`)
}
