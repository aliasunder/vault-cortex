import { describe, expect, it } from "vitest"
import { listPathsBeforeAndAfterMove, rewriteLinksForMove } from "../link-rewriter.js"
import type { PathsBeforeAndAfterMove } from "../link-rewriter.js"
import { formatCanvas } from "./helpers/canvas-text.js"
import { assertLinearGrowth, measureCpuMedians, TIMING_FLOOR_MS } from "./helpers/linear-timing.js"

// One moved path at a time, and every form a link can take, are covered through
// the note and file moves in vault-operations/__tests__/mover.test.ts.

/** The paths of a move that takes every listed path under oldFolder to newFolder. */
const listPathsForFolderMove = (params: {
  oldFolder: string
  newFolder: string
  notePaths: string[]
  assetPaths?: string[]
}): PathsBeforeAndAfterMove => {
  const { oldFolder, newFolder, notePaths, assetPaths = [] } = params
  const movedPaths = [...notePaths, ...assetPaths].filter((path) => {
    return path.startsWith(`${oldFolder}/`)
  })
  return listPathsBeforeAndAfterMove({
    allNotePaths: notePaths,
    allAssetPaths: assetPaths,
    newPathsByOldPath: new Map(
      movedPaths.map((path) => [path, `${newFolder}${path.slice(oldFolder.length)}`]),
    ),
  })
}

describe("listPathsBeforeAndAfterMove", () => {
  it("lists every path after the move and the names a link to a moved path can write", () => {
    const pathsBeforeAndAfter = listPathsBeforeAndAfterMove({
      allNotePaths: ["Keep.md", "Old/Plan.md"],
      allAssetPaths: ["Old/Trip Route.canvas", "top.png"],
      newPathsByOldPath: new Map([
        ["Old/Plan.md", "New/Agenda.md"],
        ["Old/Trip Route.canvas", "New/Trip Route.canvas"],
      ]),
    })

    expect(pathsBeforeAndAfter).toEqual({
      allNotePaths: ["Keep.md", "Old/Plan.md"],
      allNotePathsAfter: ["Keep.md", "New/Agenda.md"],
      allAssetPaths: ["Old/Trip Route.canvas", "top.png"],
      allAssetPathsAfter: ["New/Trip Route.canvas", "top.png"],
      newPathsByOldPath: new Map([
        ["Old/Plan.md", "New/Agenda.md"],
        ["Old/Trip Route.canvas", "New/Trip Route.canvas"],
      ]),
      linkNamesMoveCanAffect: new Set(["plan", "agenda", "trip route.canvas", "trip route"]),
    })
  })
})

describe("rewriteLinksForMove with several moved paths", () => {
  it("rewrites path links between two moved notes and leaves the ones that still reach them", () => {
    const pathsBeforeAndAfter = listPathsForFolderMove({
      oldFolder: "Old",
      newFolder: "Area/New",
      notePaths: ["Old/Alpha.md", "Old/Beta.md"],
    })
    const rawContent = [
      "---",
      'related: "[[Old/Beta]]"',
      "---",
      "[[Old/Beta]] [[Beta]] [b](Beta.md) [b](./Beta.md) [b](Old/Beta.md) [[Old/Alpha#H|me]]",
      "",
    ].join("\n")

    expect(
      rewriteLinksForMove({ sourcePath: "Old/Alpha.md", rawContent }, pathsBeforeAndAfter),
    ).toEqual({
      content: [
        "---",
        'related: "[[Area/New/Beta]]"',
        "---",
        "[[Area/New/Beta]] [[Beta]] [b](Beta.md) [b](./Beta.md) [b](Area/New/Beta.md) [[Area/New/Alpha#H|me]]",
        "",
      ].join("\n"),
      linksRewritten: 4,
    })
  })

  it("keeps a moved note's relative link on a file that stays", () => {
    const pathsBeforeAndAfter = listPathsForFolderMove({
      oldFolder: "Old",
      newFolder: "Area/New",
      notePaths: ["Area/Outside.md", "Old/Alpha.md", "Side/Outside.md"],
    })
    const rawContent = "[o](../Side/Outside.md) [[../Area/Outside]]\n"

    expect(
      rewriteLinksForMove({ sourcePath: "Old/Alpha.md", rawContent }, pathsBeforeAndAfter),
    ).toEqual({
      content: "[o](../../Side/Outside.md) [[../Outside]]\n",
      linksRewritten: 2,
    })
  })

  it("rewrites links to a moved note and a moved file from a note that stays", () => {
    const pathsBeforeAndAfter = listPathsForFolderMove({
      oldFolder: "Old",
      newFolder: "New",
      notePaths: ["Old/Alpha.md", "Outside.md"],
      assetPaths: ["Old/Trip Route.canvas", "Old/img/photo.png"],
    })
    const rawContent =
      "[[Old/Alpha]] ![[Old/img/photo.png]] [p](Old/img/photo) [[Old/Trip Route]] [[Trip Route]]\n"

    expect(
      rewriteLinksForMove({ sourcePath: "Outside.md", rawContent }, pathsBeforeAndAfter),
    ).toEqual({
      content:
        "[[New/Alpha]] ![[New/img/photo.png]] [p](New/img/photo) [[New/Trip Route]] [[Trip Route]]\n",
      linksRewritten: 4,
    })
  })

  it("keeps a link on the file it reached when a moved note would take it", () => {
    const pathsBeforeAndAfter = listPathsForFolderMove({
      oldFolder: "Old",
      newFolder: "Area/New",
      notePaths: ["Area/T.md", "Old/Deep/Take.md", "Side/Take.md"],
    })

    expect(
      rewriteLinksForMove(
        { sourcePath: "Area/T.md", rawContent: "take [[Take]]\n" },
        pathsBeforeAndAfter,
      ),
    ).toEqual({ content: "take [[Side/Take]]\n", linksRewritten: 1 })
  })

  it("keeps a link without an extension on its moved file when a moved note would take it", () => {
    const pathsBeforeAndAfter = listPathsForFolderMove({
      oldFolder: "Old",
      newFolder: "Area/Sub",
      notePaths: ["Hub.md", "Old/photo.md"],
      assetPaths: ["Old/Sub/photo.png"],
    })

    // After the move, [[Sub/photo]] would reach the note Area/Sub/photo.md.
    expect(
      rewriteLinksForMove(
        { sourcePath: "Hub.md", rawContent: "[[Sub/photo]]\n" },
        pathsBeforeAndAfter,
      ),
    ).toEqual({ content: "[[Area/Sub/Sub/photo]]\n", linksRewritten: 1 })
  })

  it("rewrites a moved canvas's cards, backgrounds and card links, and leaves a bare-name card", () => {
    const pathsBeforeAndAfter = listPathsForFolderMove({
      oldFolder: "Old",
      newFolder: "Area/New",
      notePaths: ["Old/Beta.md", "Outside.md"],
      assetPaths: ["Old/Board.canvas", "Old/pic.png"],
    })
    const canvasWith = (values: { note: string; background: string; text: string }): string => {
      return formatCanvas([
        `"type":"file","file":"${values.note}"`,
        '"type":"file","file":"Outside.md"',
        '"type":"file","file":"Beta.md"',
        `"type":"group","background":"${values.background}"`,
        `"type":"text","text":"${values.text}"`,
      ])
    }

    expect(
      rewriteLinksForMove(
        {
          sourcePath: "Old/Board.canvas",
          rawContent: canvasWith({
            note: "Old/Beta.md",
            background: "Old/pic.png",
            text: "[[Old/Beta]] [o](../Outside.md)",
          }),
        },
        pathsBeforeAndAfter,
      ),
    ).toEqual({
      content: canvasWith({
        note: "Area/New/Beta.md",
        background: "Area/New/pic.png",
        text: "[[Area/New/Beta]] [o](../../Outside.md)",
      }),
      linksRewritten: 4,
    })
  })

  it("returns null for a note that stays and links to nothing that moves", () => {
    const pathsBeforeAndAfter = listPathsForFolderMove({
      oldFolder: "Old",
      newFolder: "New",
      notePaths: ["Keep.md", "Old/Alpha.md", "Outside.md"],
    })

    expect(
      rewriteLinksForMove(
        { sourcePath: "Outside.md", rawContent: "[[Keep]] [[Gone]]\n" },
        pathsBeforeAndAfter,
      ),
    ).toBeNull()
  })

  it("throws on a canvas whose JSON does not parse", () => {
    const pathsBeforeAndAfter = listPathsForFolderMove({
      oldFolder: "Old",
      newFolder: "New",
      notePaths: ["Old/A.md"],
    })

    expect(() => {
      return rewriteLinksForMove(
        { sourcePath: "Board.canvas", rawContent: "{" },
        pathsBeforeAndAfter,
      )
    }).toThrow(/^invalid \.canvas JSON: /)
  })
})

// Obsidian 1.16.2 writes the same links when it renames CSharp to C#, recorded
// from the running app on a throwaway vault.
describe("a folder whose name no link can write", () => {
  it("writes the file name alone", () => {
    const pathsBeforeAndAfter = listPathsForFolderMove({
      oldFolder: "CSharp",
      newFolder: "C#",
      notePaths: ["CSharp/Plan.md", "Outside.md"],
      assetPaths: ["CSharp/photo.png"],
    })
    const rawContent = "[[CSharp/Plan#H|a]] [m](CSharp/Plan.md) ![[CSharp/photo.png]]\n"

    expect(
      rewriteLinksForMove({ sourcePath: "Outside.md", rawContent }, pathsBeforeAndAfter),
    ).toEqual({
      content: "[[Plan#H|a]] [m](Plan.md) ![[photo.png]]\n",
      linksRewritten: 3,
    })
  })

  it("leaves a link as written when its bare name reaches another file", () => {
    const pathsBeforeAndAfter = listPathsForFolderMove({
      oldFolder: "CSharp",
      newFolder: "C# notes",
      notePaths: ["CSharp/Plan.md", "Outside.md", "Side/Plan.md"],
    })

    expect(
      rewriteLinksForMove(
        { sourcePath: "Outside.md", rawContent: "[[CSharp/Plan]]\n" },
        pathsBeforeAndAfter,
      ),
    ).toBeNull()
  })
})

describe("rewriteLinksForMove over a whole vault", () => {
  it("takes time linear in the vault's size when every note links the name the moved note gets", () => {
    const sizes = [500, 1_000, 2_000]
    const medians = measureCpuMedians({
      sizes,
      prepareRun: (noteCount) => {
        const linkingPaths = Array.from({ length: noteCount }, (_, index) => `p/s${index}.md`)
        return () => {
          // New lists per run, because the link lookups are cached for them
          const pathsBeforeAndAfter = listPathsBeforeAndAfterMove({
            allNotePaths: ["m/real.md", "z/draft.md", ...linkingPaths],
            allAssetPaths: [],
            newPathsByOldPath: new Map([["z/draft.md", "p/x/real.md"]]),
          })
          const rewrites = linkingPaths.map((sourcePath) => {
            return rewriteLinksForMove(
              { sourcePath, rawContent: "See [[real]].\n" },
              pathsBeforeAndAfter,
            )
          })
          expect(rewrites.every((rewrite) => rewrite?.content === "See [[m/real]].\n")).toBe(true)
        }
      },
    })

    assertLinearGrowth({ label: "redirected links", sizes, medians, floorMs: TIMING_FLOOR_MS })
  }, 60_000)
})
