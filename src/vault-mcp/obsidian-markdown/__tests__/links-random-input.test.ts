import * as fc from "fast-check"
import { describe, expect, it } from "vitest"
import { links } from "../links.js"
import { fixedRuns } from "./helpers/property-test-settings.js"

/** Characters a file name can hold, most of which mean something in a link. It
 *  leaves out the three kinds that encodeMarkdownDestination cannot write: `#`
 *  and `:`, a no-break space, and spaces at a path's edges (see vaultPath). */
const FILE_NAME_PIECES = [
  ..."ab7_~=*$&;()[]<>{}`'\"\\^|%!+@,.-",
  " ",
  "é",
  "e\u0301",
  "日本",
  "👩‍💻",
  "&amp;",
  "%20",
  "%2",
  "../",
  "x.y",
] as const

const fileName = fc
  .array(fc.constantFrom(...FILE_NAME_PIECES), { minLength: 1, maxLength: 8 })
  .map((pieces) => pieces.join(""))

const vaultPath = fc
  .tuple(fc.array(fileName, { maxLength: 2 }), fileName, fc.constantFrom("", ".md", ".png"))
  .map(([folders, name, extension]) => `${[...folders, name].join("/")}${extension}`)
  .filter((path) => path.trim() === path)

/** The target the move's rewriter reads from a link matchLinksInLine found. */
const readTargetAsRewriter = ({ kind, text }: { kind: string; text: string }): string => {
  const target =
    kind === "wikilink"
      ? links.splitWikilink(text)?.target.trim()
      : links.splitMarkdownLink(text)?.storedTarget

  if (!target) throw new Error(`the rewriter reads no target in ${JSON.stringify(text)}`)
  return target
}

/** Pieces that build links of every kind, whole or broken, one inside another. */
const LINK_PIECES = [
  ...'[]()!|#\\`"<> a',
  "[[",
  "]]",
  "](",
  "![i](p.png)",
  "[[w]]",
  "](x.md)",
  "<%",
  "%>",
] as const

const linkLine = fc
  .array(fc.constantFrom(...LINK_PIECES), { minLength: 1, maxLength: 14 })
  .map((pieces) => pieces.join(""))

describe("extractRewritableFromBody on random lines", () => {
  // The move finds the notes to rewrite with extractRewritableFromBody and
  // rewrites them with matchLinksInLine and the two split functions.
  it("returns the targets the rewriter reads", async () => {
    await fc.assert(
      fc.property(linkLine, (line) => {
        // A leading word keeps the line from opening a fenced code block.
        const body = `See ${line}`
        const rewriterTargets = links.matchLinksInLine(body).map(readTargetAsRewriter)

        expect(links.extractRewritableFromBody(body)).toEqual([...new Set(rewriterTargets)])
      }),
      fixedRuns(5_000),
    )
  })
})

describe("encodeMarkdownDestination on random paths", () => {
  it("writes a bare destination that a note reads back as the same path", async () => {
    await fc.assert(
      fc.property(vaultPath, fc.constantFrom("", "#Part"), (path, heading) => {
        const destination = links.encodeMarkdownDestination(path, "bare")

        expect(links.extractFromBody(`See [text](${destination}${heading}).`)).toEqual([path])
      }),
      fixedRuns(1_000),
    )
  })

  it("writes an angle destination that a note reads back as the same path", async () => {
    await fc.assert(
      fc.property(vaultPath, fc.constantFrom("", "#Part"), (path, heading) => {
        const destination = links.encodeMarkdownDestination(path, "angle")

        expect(links.extractFromBody(`See [text](<${destination}${heading}>).`)).toEqual([path])
      }),
      fixedRuns(1_000),
    )
  })
})
