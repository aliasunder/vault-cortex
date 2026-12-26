import { describe, expect, it } from "vitest"
import { deviceAdvisory, linkAdvisory } from "../../../../__tests__/helpers/new-name-messages.js"
import { appendSentences, formatAssetWriteResult } from "../write-result-text.js"

const SHA256 = "a".repeat(64)

describe("appendSentences", () => {
  it("returns the confirmation as given when there is nothing to add", () => {
    expect(appendSentences("Wrote Notes/plan.md", [])).toBe("Wrote Notes/plan.md")
  })

  it("ends the confirmation with a full stop and puts a space between sentences", () => {
    expect(appendSentences("Wrote Notes/plan.md", ["First sentence.", "Second sentence."])).toBe(
      "Wrote Notes/plan.md. First sentence. Second sentence.",
    )
  })
})

describe("formatAssetWriteResult", () => {
  it("names only the path for a text file with an ordinary name", () => {
    expect(formatAssetWriteResult("data/rows.csv", { kind: "text", advisories: [] })).toBe(
      "Wrote data/rows.csv",
    )
  })

  it("adds the size and SHA-256 for an image", () => {
    expect(
      formatAssetWriteResult("chart.png", {
        kind: "binary",
        bytes: 2048,
        sha256: SHA256,
        advisories: [],
      }),
    ).toBe(`Wrote chart.png (2048 bytes, SHA-256 ${SHA256})`)
  })

  it("puts both advisories after an image's size and SHA-256", () => {
    const deviceSentence = deviceAdvisory({ quotedCharacter: '"|"', addedPath: "a | b.png" })
    const linkSentence = linkAdvisory({ quotedCharacter: '"|"', addedPath: "a | b.png" })

    expect(
      formatAssetWriteResult("a | b.png", {
        kind: "binary",
        bytes: 2048,
        sha256: SHA256,
        advisories: [deviceSentence, linkSentence],
      }),
    ).toBe(`Wrote a | b.png (2048 bytes, SHA-256 ${SHA256}). ${deviceSentence} ${linkSentence}`)
  })
})
