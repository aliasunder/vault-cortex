import { describe, expect, it } from "vitest"
import {
  assertLinearGrowth,
  measureCpuMedians,
  TIMING_FLOOR_MS,
} from "../../obsidian-markdown/__tests__/helpers/linear-timing.js"
import { buildLargeNoteSnippet } from "../large-note-snippet.js"

/** Lines that share no word with the queries below. */
const plainLines = (count: number): string => "The garden needs water again today.\n".repeat(count)

describe("buildLargeNoteSnippet", () => {
  it("returns the passage that holds most of the query's words, wherever it lies", () => {
    const noteText = [
      plainLines(2_000),
      "A harbor is quiet in winter.\n",
      plainLines(2_000),
      "The harbor crane lifts the copper bell at noon.\n",
      plainLines(2_000),
    ].join("")

    const snippet = buildLargeNoteSnippet({
      noteText,
      query: "harbor crane with the copper bell",
      snippetTokens: 12,
    })

    expect(snippet).toBe("...The harbor crane lifts the copper bell at noon.\nThe garden needs...")
  })

  it("matches another form of a word, as the keyword search does", () => {
    const noteText = `${plainLines(3_000)}Two boats were renamed last spring.\n${plainLines(3_000)}`

    const snippet = buildLargeNoteSnippet({ noteText, query: "renaming", snippetTokens: 6 })

    expect(snippet).toBe("...Two boats were renamed last spring...")
  })

  it.each([
    { label: "none of its words is in the text", query: "lighthouse" },
    { label: "it holds only common words", query: "to the" },
  ])("returns the start of the note when $label", ({ query }) => {
    const noteText = `First line of the note.\n${plainLines(3_000)}`

    const snippet = buildLargeNoteSnippet({ noteText, query, snippetTokens: 5 })

    expect(snippet).toBe("First line of the note...")
  })

  it("finds a word in a text with no line break or space, and splits no emoji", () => {
    // The leading letter puts every full-length cut inside an emoji
    const noteText = `x${"🌊".repeat(20_000)} harbor ${"🌊".repeat(20_000)}`

    const snippet = buildLargeNoteSnippet({ noteText, query: "harbor", snippetTokens: 5 })

    expect(snippet).toContain("harbor")
    // SQLite gives back half an emoji as U+FFFD
    expect(snippet).not.toContain("\uFFFD")
  })

  it("finds every word, so none is lost where the note is cut", () => {
    const words = Array.from({ length: 1_500 }, (_, index) => `word${index}`)
    const noteText = words.join(" ")

    const foundWords = words.filter((word) => {
      return buildLargeNoteSnippet({ noteText, query: word, snippetTokens: 1 }).includes(word)
    })

    expect(foundWords).toEqual(words)
  })

  it("finds a common word when the query holds nothing else", () => {
    const noteText = `${plainLines(3_000)}Will signs for us.\n${plainLines(3_000)}`

    const snippet = buildLargeNoteSnippet({ noteText, query: "Will", snippetTokens: 4 })

    expect(snippet).toBe("...today.\nWill signs for...")
  })

  it("takes time that grows with the note's size, not with its square", () => {
    const sizes = [100_000, 800_000]

    const medians = measureCpuMedians({
      sizes,
      prepareRun: (size) => {
        const noteText = "high tide ".repeat(size / 10)
        return () => {
          buildLargeNoteSnippet({ noteText, query: "tide", snippetTokens: 30 })
        }
      },
    })

    assertLinearGrowth({
      label: "buildLargeNoteSnippet",
      sizes,
      medians,
      floorMs: TIMING_FLOOR_MS,
    })
  }, 60_000)
})
