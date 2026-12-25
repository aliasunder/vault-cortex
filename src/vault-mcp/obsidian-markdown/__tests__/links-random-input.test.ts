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
