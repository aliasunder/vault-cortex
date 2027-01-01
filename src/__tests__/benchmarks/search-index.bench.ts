/**
 * The search index: writing notes into SQLite (startup indexing and watcher
 * updates) and the keyword, link, tag and task queries behind the MCP tools.
 * The index runs without the embedding models, so hybridSearch answers from
 * its keyword leg, as it does before the models load.
 */
import { describe, test } from "vitest"
import { logger } from "../../logger.js"
import { parseBodyTags } from "../../vault-mcp/obsidian-markdown/body-tags.js"
import { splitPropertiesBlock } from "../../vault-mcp/obsidian-markdown/frontmatter.js"
import { createSearchIndex } from "../../vault-mcp/search/search-index.js"
import type { SearchIndex } from "../../vault-mcp/search/search-index.js"
import { buildSyntheticVault } from "./synthetic-vault.js"
import type { SyntheticNote } from "./synthetic-vault.js"

/** upsertNote params, with the body tags the body-tag worker would send. */
const toUpsertParams = (note: SyntheticNote, mtimeMs: number) => ({
  filePath: note.path,
  rawContent: note.rawContent,
  fileStat: { mtimeMs, size: note.rawContent.length },
  bodyTags: parseBodyTags(splitPropertiesBlock(note.rawContent).body),
})

const indexingNotes = buildSyntheticVault(50).map((note) => toUpsertParams(note, 1000))

const queryVault = buildSyntheticVault(300)
const buildQueryIndex = (): SearchIndex => {
  const index = createSearchIndex(":memory:")
  for (const note of queryVault) index.upsertNote(toUpsertParams(note, 1000), logger)
  return index
}

describe("search index writes", () => {
  test("startup indexing", async ({ bench }) => {
    await bench("index 50 notes into a new index", () => {
      const index = createSearchIndex(":memory:")
      for (const params of indexingNotes) index.upsertNote(params, logger)
    }).run()
  })

  test("watcher update", async ({ bench }) => {
    const index = buildQueryIndex()
    const edited = queryVault[0]

    if (!edited) throw new Error("empty synthetic vault")
    // Two versions of one note, swapped on each iteration, so every upsert
    // changes the stored rows as an edit in Obsidian does.
    const versions = [
      toUpsertParams(edited, 2000),
      toUpsertParams({ ...edited, rawContent: `${edited.rawContent}\nEdited paragraph.\n` }, 3000),
    ] as const
    let iteration = 0
    await bench("re-index one edited note", () => {
      index.upsertNote(versions[iteration++ % 2] ?? versions[0], logger)
    }).run()
  })
})

describe("search index queries", () => {
  const index = buildQueryIndex()

  test("keyword search", async ({ bench }) => {
    await bench("fullTextSearch", () => {
      index.fullTextSearch({ query: "roadmap budget review" }, logger)
    }).run()
  })

  test("hybrid search", async ({ bench }) => {
    await bench("hybridSearch without models", async () => {
      await index.hybridSearch({ query: "lessons from the travel itinerary" }, logger)
    }).run()
  })

  test("backlinks", async ({ bench }) => {
    const target = queryVault[7]?.path ?? ""
    await bench("getBacklinks", () => {
      index.getBacklinks({ path: target }, logger)
    }).run()
  })

  test("tags", async ({ bench }) => {
    await bench("listAllTags", () => {
      index.listAllTags({}, logger)
    }).run()
  })

  test("tasks", async ({ bench }) => {
    await bench("listTasks due this month", () => {
      index.listTasks({ due: { after: "2026-01-01", before: "2026-01-31" }, limit: 50 }, logger)
    }).run()
  })

  test("orphans", async ({ bench }) => {
    await bench("findOrphans", () => {
      index.findOrphans({}, logger)
    }).run()
  })
})
