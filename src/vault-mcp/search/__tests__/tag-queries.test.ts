import { describe, expect, it, vi } from "vitest"
import { logger } from "../../../logger.js"
import type { Embedder } from "../embedder.js"
import { createSearchIndex, type SearchIndex } from "../search-index.js"
import { withBodyTags } from "./body-tag-test-helpers.js"
import { createTopicEmbedder } from "./helpers/topic-embedder.js"

const createTagIndex = async (
  notes: ReadonlyArray<{ notePath: string; rawContent: string }>,
  embedder?: Embedder,
): Promise<SearchIndex> => {
  const index = createSearchIndex(":memory:", embedder)
  for (const { notePath, rawContent } of notes) {
    const sourceVersion = index.upsertNote(
      withBodyTags({
        filePath: notePath,
        rawContent,
        fileStat: { mtimeMs: 1000, size: rawContent.length },
      }),
      logger,
    )
    await index.embedNote({ sourceVersion, notePath, rawContent }, logger)
  }
  return index
}

describe("searchTags", () => {
  it("finds a tag by its meaning when no word is shared, nearest first", async () => {
    const embedder = createTopicEmbedder({ security: 10, bugfix: 40, garden: 80 })
    const index = await createTagIndex(
      [
        { notePath: "a.md", rawContent: "---\ntags: [garden, bugfix]\n---\n" },
        { notePath: "b.md", rawContent: "---\ntags: [security]\n---\n" },
      ],
      embedder,
    )

    await vi.waitFor(async () => {
      expect(await index.searchTags({ query: "vulnerabilities", limit: 20 }, logger)).toEqual([
        { tag: "security", count: 1 },
        { tag: "bugfix", count: 1 },
        { tag: "garden", count: 1 },
      ])
    })
  })

  it("finds a hyphenated or nested tag by one of its words without embeddings", async () => {
    const index = await createTagIndex([
      { notePath: "a.md", rawContent: "---\ntags: [job-search, project/blog, garden]\n---\n" },
      { notePath: "b.md", rawContent: "---\ntags: [job-search]\n---\n" },
    ])

    expect(await index.searchTags({ query: "hunting for jobs", limit: 20 }, logger)).toEqual([
      { tag: "job-search", count: 2 },
    ])
    expect(await index.searchTags({ query: "blogs", limit: 20 }, logger)).toEqual([
      { tag: "project/blog", count: 1 },
    ])
  })

  it("returns a tag under its most-used spelling, with the count of the unfiltered list", async () => {
    const index = await createTagIndex([
      { notePath: "a.md", rawContent: "---\ntags: [Garden]\n---\n" },
      { notePath: "b.md", rawContent: "#garden\n" },
      { notePath: "c.md", rawContent: "#garden\n" },
    ])

    const foundTags = await index.searchTags({ query: "garden", limit: 20 }, logger)

    expect(foundTags).toEqual([{ tag: "garden", count: 3 }])
    expect(foundTags).toEqual(index.listAllTags({}, logger))
  })

  it("returns nothing when no tag holds a query word and embeddings are off", async () => {
    const index = await createTagIndex([
      { notePath: "a.md", rawContent: "---\ntags: [garden]\n---\n" },
    ])

    expect(await index.searchTags({ query: "vulnerabilities", limit: 20 }, logger)).toEqual([])
  })

  it("returns at most limit tags, keeping the most used of equal matches", async () => {
    // tag-00 is on one note and tag-24 on 25, so the unfiltered list starts at tag-24
    const notes = Array.from({ length: 25 }, (_, noteNumber) => {
      const tags = Array.from({ length: noteNumber + 1 }, (_tag, offset) => {
        return `tag-${String(24 - offset).padStart(2, "0")}`
      })
      return { notePath: `${noteNumber}.md`, rawContent: `---\ntags: [${tags.join(", ")}]\n---\n` }
    })
    const index = await createTagIndex(notes)

    const foundTags = await index.searchTags({ query: "tag", limit: 3 }, logger)

    expect(foundTags).toEqual([
      { tag: "tag-24", count: 25 },
      { tag: "tag-23", count: 24 },
      { tag: "tag-22", count: 23 },
    ])
  })
})
