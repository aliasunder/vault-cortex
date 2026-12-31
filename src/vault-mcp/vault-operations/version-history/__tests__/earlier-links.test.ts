import { afterEach, describe, expect, it, vi } from "vitest"
import { links } from "../../../obsidian-markdown/links.js"
import { wouldLinkElsewhere } from "../earlier-links.js"

/** Asks about the note Home.md, after Work/Plan.md was moved away and back. */
const askAboutHome = (texts: {
  earlierText: string
  textNow: string
  allPaths: string[]
}): boolean => {
  return wouldLinkElsewhere({
    path: "Home.md",
    earlierText: Buffer.from(texts.earlierText),
    textNow: Buffer.from(texts.textNow),
    movedFilePath: "Work/Plan.md",
    vaultPaths: { allPaths: texts.allPaths, allAssetPaths: [] },
  })
}

describe("wouldLinkElsewhere", () => {
  afterEach(() => {
    vi.restoreAllMocks()
  })

  it("is false while the earlier link leads to the moved file", () => {
    const wouldLeadElsewhere = askAboutHome({
      earlierText: "see [[plan]]\n",
      textNow: "see [[Plan]]\n",
      allPaths: ["Home.md", "Work/Plan.md"],
    })

    expect(wouldLeadElsewhere).toBe(false)
  })

  it("is false when the earlier link leads to the moved file, and the line now does not", () => {
    const wouldLeadElsewhere = askAboutHome({
      earlierText: "see [[Plan]]\n",
      textNow: "see [[Other]]\n",
      allPaths: ["Home.md", "Other.md", "Work/Plan.md"],
    })

    expect(wouldLeadElsewhere).toBe(false)
  })

  it("is false when the earlier link leads to the file that the line leads to now", () => {
    const wouldLeadElsewhere = askAboutHome({
      earlierText: "see [[Other]]\n",
      textNow: "see [[Sub/Other]]\n",
      allPaths: ["Home.md", "Sub/Other.md", "Work/Plan.md"],
    })

    expect(wouldLeadElsewhere).toBe(false)
  })

  it("is true when the earlier link leads to a file that only another line leads to now", () => {
    const wouldLeadElsewhere = askAboutHome({
      earlierText: "see [[Plan]]\nand [[Plan]]\n",
      textNow: "see [[Plan]]\nand [[Work/Plan]]\n",
      allPaths: ["Home.md", "Plan.md", "Work/Plan.md"],
    })

    expect(wouldLeadElsewhere).toBe(true)
  })

  it("compares a Canvas as one line, because its cards can be laid out anew", () => {
    const allPaths = ["Board.canvas", "Other.md", "Sub/Real.md", "Work/Plan.md"]
    const askAboutBoard = (paths: string[]): boolean => {
      return wouldLinkElsewhere({
        path: "Board.canvas",
        // The layout of another program, then the one the move writes
        earlierText: Buffer.from(
          '{\n"nodes": [\n{"id":"1","type":"text",\n"text":"[[Real]] [[Plan]]","x":0,"y":0,"width":1,"height":1}\n]\n}',
        ),
        textNow: Buffer.from(
          '{\n\t"nodes":[\n\t\t{"id":"1","type":"text","text":"[[Sub/Real]] [[Work/Plan]]","x":0,"y":0,"width":1,"height":1}\n\t]\n}',
        ),
        movedFilePath: "Work/Plan.md",
        vaultPaths: { allPaths: paths, allAssetPaths: [] },
      })
    }

    expect(askAboutBoard(allPaths)).toBe(false)
    expect(askAboutBoard([...allPaths, "Plan.md"])).toBe(true)
  })

  it("is true when the earlier link leads to a note made since", () => {
    const wouldLeadElsewhere = askAboutHome({
      earlierText: "see [[Plan]]\n",
      textNow: "see [[Work/Plan]]\n",
      allPaths: ["Home.md", "Plan.md", "Work/Plan.md"],
    })

    expect(wouldLeadElsewhere).toBe(true)
  })

  it("reads the links of only the lines that the move changed", () => {
    const extractFromBody = vi.spyOn(links, "extractFromBody")
    const unchangedLines = "- [[Other]]\n".repeat(1_000)

    const wouldLeadElsewhere = askAboutHome({
      earlierText: `see [[plan]]\n${unchangedLines}`,
      textNow: `see [[Plan]]\n${unchangedLines}`,
      allPaths: ["Home.md", "Other.md", "Work/Plan.md"],
    })

    expect(wouldLeadElsewhere).toBe(false)
    expect(extractFromBody).toHaveBeenCalledTimes(2)
    expect(extractFromBody).toHaveBeenCalledWith("see [[plan]]")
    expect(extractFromBody).toHaveBeenCalledWith("see [[Plan]]")
  })
})
