import { isDeepStrictEqual } from "node:util"
import * as fc from "fast-check"
import { describe, expect, it } from "vitest"
import { isRecord } from "../../../utils/is-record.js"
import { extractCanvasLinks, rewriteCanvasLinks } from "../canvas.js"
import { fixedRuns } from "./helpers/property-test-settings.js"
import { markdownLines } from "./helpers/random-markdown.js"

const OLD_PATH = "Folder/Old.md"
const NEW_PATH = 'New "folder"/Néw\\1.md'
const OLD_LINK = `[[${OLD_PATH}]]`
const NEW_LINK = "[[Moved]]"

/** A value JSON writes and reads back as itself, which -0 is not. */
const jsonValue = fc.jsonValue({ maxDepth: 1 }).map((value): unknown => {
  return JSON.parse(JSON.stringify(value))
})

/** Keys and values of other apps, which a rewrite has to keep. */
const otherProperties = fc.dictionary(fc.string(), jsonValue, {
  maxKeys: 2,
  noNullPrototype: true,
})

const cardFrame = fc.record({
  id: fc.string(),
  x: fc.integer(),
  y: fc.integer(),
  width: fc.nat(),
  height: fc.nat(),
})

const textCard = fc
  .tuple(otherProperties, cardFrame, markdownLines, fc.boolean())
  .map(([others, frame, lines, holdsOldLink]) => {
    // The link comes first, because a code block among the lines would hide it
    const text = [...(holdsOldLink ? [OLD_LINK] : []), ...lines].join("\n")
    return { ...others, ...frame, type: "text", text }
  })

const fileCard = fc
  .tuple(otherProperties, cardFrame, fc.constantFrom(OLD_PATH, "Other.md", "image.png"))
  .map(([others, frame, file]) => ({ ...others, ...frame, type: "file", file }))

const group = fc
  .tuple(
    otherProperties,
    cardFrame,
    fc.constantFrom({}, { background: OLD_PATH }, { background: "image.png" }),
  )
  .map(([others, frame, background]) => {
    return { ...others, ...frame, type: "group", label: OLD_LINK, ...background }
  })

const canvas = fc
  .tuple(
    otherProperties,
    fc.array(fc.oneof(textCard, fileCard, group, jsonValue), { maxLength: 6 }),
    fc.array(jsonValue, { maxLength: 3 }),
  )
  .map(([others, nodes, edges]) => ({ ...others, nodes, edges }))

/** The node a move from OLD_PATH to NEW_PATH should leave. */
const moveNode = (node: unknown): unknown => {
  if (!isRecord(node)) return node
  if (node.type === "file" && node.file === OLD_PATH) return { ...node, file: NEW_PATH }
  if (node.type === "group" && node.background === OLD_PATH) {
    return { ...node, background: NEW_PATH }
  }
  if (node.type === "text" && typeof node.text === "string") {
    return { ...node, text: node.text.replace(OLD_LINK, () => NEW_LINK) }
  }
  return node
}

/** The types of the nodes in which extractCanvasLinks, given each node alone,
 *  reads the moved file's new path or link. */
const listNodeTypesWithNewLink = (canvasJson: string): unknown[] => {
  const { nodes }: { nodes: unknown[] } = JSON.parse(canvasJson)

  return nodes.flatMap((node) => {
    const { exactPaths, textCardLinks } = extractCanvasLinks(JSON.stringify({ nodes: [node] }))
    const holdsNewLink = exactPaths.includes(NEW_PATH) || textCardLinks.includes("Moved")
    return isRecord(node) && holdsNewLink ? [node.type] : []
  })
}

const rewriteCardText = (text: string): { text: string; linksRewritten: number } => {
  return {
    text: text.replace(OLD_LINK, () => NEW_LINK),
    linksRewritten: text.includes(OLD_LINK) ? 1 : 0,
  }
}

const rewriteExactPath = (exactPath: string): string | null => {
  return exactPath === OLD_PATH ? NEW_PATH : null
}

describe("rewriteCanvasLinks on random canvases", () => {
  it("changes the moved links and nothing else", async () => {
    const movedCounts = new Set<number>()

    await fc.assert(
      fc.property(canvas, fc.constantFrom(undefined, 2, "\t"), (canvasData, indent) => {
        const canvasJson = JSON.stringify(canvasData, null, indent)
        const movedNodes = canvasData.nodes.map(moveNode)
        const movedCount = movedNodes.filter((node, nodeIndex) => {
          return !isDeepStrictEqual(node, canvasData.nodes[nodeIndex])
        }).length

        const rewritten = rewriteCanvasLinks({ canvasJson, rewriteCardText, rewriteExactPath })
        movedCounts.add(Math.min(movedCount, 2))

        // A canvas without a moved link is not written again
        if (movedCount === 0) {
          expect(rewritten).toBeNull()
          return
        }

        expect(rewritten?.linksRewritten).toBe(movedCount)
        expect(JSON.parse(rewritten?.content ?? "")).toEqual({ ...canvasData, nodes: movedNodes })
      }),
      fixedRuns(200),
    )

    // Some canvases held no moved link, some one, and some several
    expect(movedCounts).toEqual(new Set([0, 1, 2]))
  })

  it("writes a canvas that reads back with the new links in place of the old ones", async () => {
    const nodeTypesWithNewLink = new Set<unknown>()

    await fc.assert(
      fc.property(canvas, (canvasData) => {
        const canvasJson = JSON.stringify(canvasData)
        const before = extractCanvasLinks(canvasJson)
        const rewritten = rewriteCanvasLinks({ canvasJson, rewriteCardText, rewriteExactPath })
        const canvasAfter = rewritten?.content ?? canvasJson
        const after = extractCanvasLinks(canvasAfter)

        for (const nodeType of listNodeTypesWithNewLink(canvasAfter)) {
          nodeTypesWithNewLink.add(nodeType)
        }

        expect(after.exactPaths).toEqual(
          before.exactPaths.map((path) => (path === OLD_PATH ? NEW_PATH : path)),
        )
        expect(after.textCardLinks).toEqual(
          before.textCardLinks.map((target) => (target === OLD_PATH ? "Moved" : target)),
        )
      }),
      fixedRuns(200),
    )

    // A moved link was read back from each type of node that can hold one
    expect(nodeTypesWithNewLink).toEqual(new Set(["file", "group", "text"]))
  })
})
