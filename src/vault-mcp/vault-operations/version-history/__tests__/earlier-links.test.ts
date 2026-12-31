import { afterEach, describe, expect, it, vi } from "vitest"
import { links } from "../../../obsidian-markdown/links.js"
import { wouldLinkElsewhere } from "../earlier-links.js"

/** Asks about the note Home.md, after Plan.md was moved away and back. */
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
    expect(extractFromBody.mock.calls).toEqual([["see [[Plan]]"], ["see [[plan]]"]])
  })
})
