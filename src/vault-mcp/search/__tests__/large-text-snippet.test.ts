import { describe, expect, it } from "vitest"
import {
  assertLinearGrowth,
  measureCpuMedians,
  TIMING_FLOOR_MS,
} from "../../obsidian-markdown/__tests__/helpers/linear-timing.js"
import { buildLargeTextSnippet } from "../large-text-snippet.js"

/** Lines that share only common words with the queries below, so no content word matches them. */
const plainLines = (count: number): string => "The garden needs water again today.\n".repeat(count)

describe("buildLargeTextSnippet", () => {
  it("returns the passage that holds most of the query's words, wherever it lies", () => {
    const text = [
      plainLines(2_000),
      "A harbor is quiet in winter.\n",
      plainLines(2_000),
      "The harbor crane lifts the copper bell at noon.\n",
      plainLines(2_000),
    ].join("")

    const snippet = buildLargeTextSnippet({
      text,
      query: "harbor crane with the copper bell",
      snippetTokens: 12,
    })

    expect(snippet).toBe("...The harbor crane lifts the copper bell at noon.\nThe garden needs...")
  })

  it("matches another form of a word, as the keyword search does", () => {
    const text = `${plainLines(3_000)}Two boats were renamed last spring.\n${plainLines(3_000)}`

    const snippet = buildLargeTextSnippet({ text, query: "renaming", snippetTokens: 6 })

    expect(snippet).toBe("...Two boats were renamed last spring...")
  })

  it.each([
    { label: "none of its words is in the text", query: "lighthouse" },
    { label: "it holds only common words", query: "to the" },
  ])("returns the start of the text when $label", ({ query }) => {
    const text = `First line of the note.\n${plainLines(3_000)}`

    const snippet = buildLargeTextSnippet({ text, query, snippetTokens: 5 })

    expect(snippet).toBe("First line of the note...")
  })

  it("finds a word in a text with no line break or space, and splits no emoji", () => {
    // The leading letter puts every full-length cut inside an emoji
    const text = `x${"🌊".repeat(20_000)} harbor ${"🌊".repeat(20_000)}`

    const snippet = buildLargeTextSnippet({ text, query: "harbor", snippetTokens: 5 })

    expect(snippet).toContain("harbor")
    // SQLite gives back half an emoji as U+FFFD
    expect(snippet).not.toContain("\uFFFD")
  })

  it.each([
    { label: "spaces", separator: " " },
    { label: "commas and no space", separator: "," },
  ])("finds every word of a line with $label, so none is lost where it is cut", ({ separator }) => {
    const words = Array.from({ length: 1_500 }, (_, index) => `word${index}`)
    const text = words.join(separator)

    const foundWords = words.filter((word) => {
      return buildLargeTextSnippet({ text, query: word, snippetTokens: 1 }).includes(word)
    })

    expect(foundWords).toEqual(words)
  })

  it("keeps a hyphenated name whole wherever it lies in a line with spaces", () => {
    const words = "garden water ".repeat(3_000)
    // Moves the name over the place where the first part ends, one character at a time
    const nameStarts = Array.from({ length: 40 }, (_, offset) => 8_160 + offset)

    const startsWithoutName = nameStarts.filter((nameStart) => {
      const text = `${words.slice(0, nameStart - 1)} vault-cortex ${words}`
      return !buildLargeTextSnippet({ text, query: "vault-cortex", snippetTokens: 5 }).includes(
        "vault-cortex",
      )
    })

    expect(startsWithoutName).toEqual([])
  })

  it("takes the passage that satisfies closeMatchQuery over one that ranks better", () => {
    const text = [
      `${"harbor crane ".repeat(40)}\n`,
      plainLines(1_000),
      "The harbor at noon, and a crane.\n",
      plainLines(1_000),
    ].join("")
    const params = { text, query: "harbor crane", snippetTokens: 7 }

    const bestRanked = buildLargeTextSnippet(params)
    const closeMatch = buildLargeTextSnippet({
      ...params,
      closeMatchQuery: "harbor AND noon AND crane",
    })

    expect(bestRanked).toBe("harbor crane harbor crane harbor crane harbor...")
    expect(closeMatch).toBe("...The harbor at noon, and a crane...")
  })

  it("falls back to the query's words when no part satisfies closeMatchQuery", () => {
    const text = `${plainLines(1_000)}A harbor in winter.\n${plainLines(1_000)}The crane stands.\n`

    const snippet = buildLargeTextSnippet({
      text,
      query: "harbor lantern",
      snippetTokens: 4,
      closeMatchQuery: "NEAR(harbor crane, 30)",
    })

    expect(snippet).toBe("...A harbor in winter...")
  })

  it("finds a common word when the query holds nothing else", () => {
    const text = `${plainLines(3_000)}Will signs for us.\n${plainLines(3_000)}`

    const snippet = buildLargeTextSnippet({ text, query: "Will", snippetTokens: 4 })

    expect(snippet).toBe("...today.\nWill signs for...")
  })

  it("takes time that grows with the text's size, not with its square", () => {
    const sizes = [100_000, 800_000]

    const medians = measureCpuMedians({
      sizes,
      prepareRun: (size) => {
        const text = "high tide ".repeat(size / 10)
        return () => {
          buildLargeTextSnippet({ text, query: "tide", snippetTokens: 30 })
        }
      },
    })

    assertLinearGrowth({
      label: "buildLargeTextSnippet",
      sizes,
      medians,
      floorMs: TIMING_FLOOR_MS,
    })
  }, 60_000)
})
