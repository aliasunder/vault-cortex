import { describe, expect, it } from "vitest"
import { createMovePlan, extractLinks, rewriteLinksForMove } from "../link-rewriter.js"
import type { MovePlan } from "../link-rewriter.js"

// One moved path at a time, and every form a link can take, are covered through
// the note and file moves in vault-operations/__tests__/mover.test.ts.

/** A plan that moves every listed path under oldFolder to newFolder. */
const planFolderMove = (params: {
  oldFolder: string
  newFolder: string
  notePaths: string[]
  assetPaths?: string[]
}): MovePlan => {
  const { oldFolder, newFolder, notePaths, assetPaths = [] } = params
  const movedPaths = [...notePaths, ...assetPaths].filter((path) => {
    return path.startsWith(`${oldFolder}/`)
  })
  return createMovePlan({
    allNotePaths: notePaths,
    allAssetPaths: assetPaths,
    newPathsByOldPath: new Map(
      movedPaths.map((path) => [path, `${newFolder}${path.slice(oldFolder.length)}`]),
    ),
  })
}

/** The place and size every canvas node needs to be read as one. */
const NODE_BOX = '"x":0,"y":0,"width":200,"height":100'

describe("createMovePlan", () => {
  it("lists every path after the move and the names a link to a moved path can write", () => {
    const plan = createMovePlan({
      allNotePaths: ["Keep.md", "Old/Plan.md"],
      allAssetPaths: ["Old/Trip Route.canvas", "top.png"],
      newPathsByOldPath: new Map([
        ["Old/Plan.md", "New/Agenda.md"],
        ["Old/Trip Route.canvas", "New/Trip Route.canvas"],
      ]),
    })

    expect(plan).toEqual({
      allNotePaths: ["Keep.md", "Old/Plan.md"],
      allNotePathsAfter: ["Keep.md", "New/Agenda.md"],
      allAssetPaths: ["Old/Trip Route.canvas", "top.png"],
      allAssetPathsAfter: ["New/Trip Route.canvas", "top.png"],
      newPathsByOldPath: new Map([
        ["Old/Plan.md", "New/Agenda.md"],
        ["Old/Trip Route.canvas", "New/Trip Route.canvas"],
      ]),
      movedLinkNames: new Set(["plan", "agenda", "trip route.canvas", "trip route"]),
    })
  })
})

describe("rewriteLinksForMove with several moved paths", () => {
  it("rewrites path links between two moved notes and leaves the ones that still reach them", () => {
    const plan = planFolderMove({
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

    expect(rewriteLinksForMove({ sourcePath: "Old/Alpha.md", rawContent }, plan)).toEqual({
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
    const plan = planFolderMove({
      oldFolder: "Old",
      newFolder: "Area/New",
      notePaths: ["Area/Outside.md", "Old/Alpha.md", "Side/Outside.md"],
    })
    const rawContent = "[o](../Side/Outside.md) [[../Area/Outside]]\n"

    expect(rewriteLinksForMove({ sourcePath: "Old/Alpha.md", rawContent }, plan)).toEqual({
      content: "[o](../../Side/Outside.md) [[../Outside]]\n",
      linksRewritten: 2,
    })
  })

  it("rewrites links to a moved note and a moved file from a note that stays", () => {
    const plan = planFolderMove({
      oldFolder: "Old",
      newFolder: "New",
      notePaths: ["Old/Alpha.md", "Outside.md"],
      assetPaths: ["Old/Trip Route.canvas", "Old/img/photo.png"],
    })
    const rawContent =
      "[[Old/Alpha]] ![[Old/img/photo.png]] [p](Old/img/photo) [[Old/Trip Route]] [[Trip Route]]\n"

    expect(rewriteLinksForMove({ sourcePath: "Outside.md", rawContent }, plan)).toEqual({
      content:
        "[[New/Alpha]] ![[New/img/photo.png]] [p](New/img/photo) [[New/Trip Route]] [[Trip Route]]\n",
      linksRewritten: 4,
    })
  })

  it("keeps a link on the file it reached when a moved note would take it", () => {
    const plan = planFolderMove({
      oldFolder: "Old",
      newFolder: "Area/New",
      notePaths: ["Area/T.md", "Old/Deep/Take.md", "Side/Take.md"],
    })

    expect(
      rewriteLinksForMove({ sourcePath: "Area/T.md", rawContent: "take [[Take]]\n" }, plan),
    ).toEqual({ content: "take [[Side/Take]]\n", linksRewritten: 1 })
  })

  it("keeps a link without an extension on its moved file when a moved note would take it", () => {
    const plan = planFolderMove({
      oldFolder: "Old",
      newFolder: "Area/Sub",
      notePaths: ["Hub.md", "Old/photo.md"],
      assetPaths: ["Old/Sub/photo.png"],
    })

    // After the move, [[Sub/photo]] would reach the note Area/Sub/photo.md.
    expect(
      rewriteLinksForMove({ sourcePath: "Hub.md", rawContent: "[[Sub/photo]]\n" }, plan),
    ).toEqual({ content: "[[Area/Sub/Sub/photo]]\n", linksRewritten: 1 })
  })

  it("rewrites a moved canvas's cards, backgrounds and card links, and leaves a bare-name card", () => {
    const plan = planFolderMove({
      oldFolder: "Old",
      newFolder: "Area/New",
      notePaths: ["Old/Beta.md", "Outside.md"],
      assetPaths: ["Old/Board.canvas", "Old/pic.png"],
    })
    const canvasWith = (values: { note: string; background: string; text: string }): string => {
      return [
        "{",
        '\t"nodes":[',
        `\t\t{"id":"a",${NODE_BOX},"type":"file","file":"${values.note}"},`,
        `\t\t{"id":"b",${NODE_BOX},"type":"file","file":"Outside.md"},`,
        `\t\t{"id":"c",${NODE_BOX},"type":"file","file":"Beta.md"},`,
        `\t\t{"id":"d",${NODE_BOX},"type":"group","background":"${values.background}"},`,
        `\t\t{"id":"e",${NODE_BOX},"type":"text","text":"${values.text}"}`,
        "\t],",
        '\t"edges":[]',
        "}",
      ].join("\n")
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
        plan,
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
    const plan = planFolderMove({
      oldFolder: "Old",
      newFolder: "New",
      notePaths: ["Keep.md", "Old/Alpha.md", "Outside.md"],
    })

    expect(
      rewriteLinksForMove({ sourcePath: "Outside.md", rawContent: "[[Keep]] [[Gone]]\n" }, plan),
    ).toBeNull()
  })

  it("throws on a canvas whose JSON does not parse", () => {
    const plan = planFolderMove({ oldFolder: "Old", newFolder: "New", notePaths: ["Old/A.md"] })

    expect(() => {
      return rewriteLinksForMove({ sourcePath: "Board.canvas", rawContent: "{" }, plan)
    }).toThrow(/^invalid \.canvas JSON: /)
  })
})

// Obsidian 1.16.2 writes the same links when it renames CSharp to C#, recorded
// from the running app on a throwaway vault.
describe("a folder whose name no link can write", () => {
  it("writes the file name alone", () => {
    const plan = planFolderMove({
      oldFolder: "CSharp",
      newFolder: "C#",
      notePaths: ["CSharp/Plan.md", "Outside.md"],
      assetPaths: ["CSharp/photo.png"],
    })
    const rawContent = "[[CSharp/Plan#H|a]] [m](CSharp/Plan.md) ![[CSharp/photo.png]]\n"

    expect(rewriteLinksForMove({ sourcePath: "Outside.md", rawContent }, plan)).toEqual({
      content: "[[Plan#H|a]] [m](Plan.md) ![[photo.png]]\n",
      linksRewritten: 3,
    })
  })

  it("leaves a link as written when its bare name reaches another file", () => {
    const plan = planFolderMove({
      oldFolder: "CSharp",
      newFolder: "C# notes",
      notePaths: ["CSharp/Plan.md", "Outside.md", "Side/Plan.md"],
    })

    expect(
      rewriteLinksForMove({ sourcePath: "Outside.md", rawContent: "[[CSharp/Plan]]\n" }, plan),
    ).toBeNull()
  })
})

describe("extractLinks", () => {
  it("lists a note's links, the ones inside Templater expressions included", () => {
    expect(extractLinks({ path: "Note.md", content: "[[A]] <% [[B]] %> [c](C.md)\n" })).toEqual({
      linkTargets: ["A", "B", "C.md"],
      exactPaths: [],
    })
  })

  it("lists a canvas's card links apart from the exact paths it names", () => {
    const content = `{"nodes":[
      {"id":"a",${NODE_BOX},"type":"text","text":"[[A]]"},
      {"id":"b",${NODE_BOX},"type":"file","file":"Folder/B.md"}
    ]}`

    expect(extractLinks({ path: "Board.canvas", content })).toEqual({
      linkTargets: ["A"],
      exactPaths: ["Folder/B.md"],
    })
  })
})
