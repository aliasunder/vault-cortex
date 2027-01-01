import Database from "better-sqlite3"
import { describe, expect, it, onTestFinished, vi } from "vitest"
import { logger } from "../../../logger.js"
import { measureCpuMedians } from "../../obsidian-markdown/__tests__/helpers/linear-timing.js"
import { retrieveSearchCandidates } from "../search-retrieval.js"
import type { SearchRetrieval, SearchRetrievalParams } from "../search-retrieval.js"
import { prepareSearchStatements, registerSearchExtensions } from "../search-statements.js"
import type { SearchRetrievalSettings } from "../search-statements.js"
import {
  createFileBackedIndex,
  FILE_BACKED_INDEX_SETTINGS,
  indexFile,
  indexNote,
} from "./helpers/file-backed-index.js"
import { WORD_EMBEDDER } from "./helpers/word-embedder.js"

/** Opens a read-only connection of its own to the index, with its search statements prepared. */
const openReadOnlyContext = (params: {
  indexDbPath: string
  settings: SearchRetrievalSettings
}) => {
  const db = new Database(params.indexDbPath, { readonly: true })
  onTestFinished(() => {
    db.close()
  })
  registerSearchExtensions(db)
  return { db, statements: prepareSearchStatements(db, params.settings) }
}

/** Runs one retrieval through a read-only connection of its own. */
const retrieveThroughReadOnlyConnection = async (params: {
  indexDbPath: string
  settings: SearchRetrievalSettings
  request: Pick<SearchRetrievalParams, "query" | "filters">
}): Promise<SearchRetrieval> => {
  const { indexDbPath, settings, request } = params
  const context = openReadOnlyContext({ indexDbPath, settings })
  const queryVector = await WORD_EMBEDDER.embedQuery(request.query)

  return retrieveSearchCandidates(context, {
    ...request,
    rankingLimit: 20,
    snippetTokens: 30,
    includeLeadingCallout: false,
    queryEmbedding: Buffer.from(queryVector.buffer),
    needsRerankTexts: true,
  })
}

const createKitchenIndex = async (options?: Parameters<typeof createFileBackedIndex>[0]) => {
  const fixture = await createFileBackedIndex(options)
  await indexNote(fixture.index, {
    path: "Recipes/bread.md",
    content: "---\ntags: [Baking/Bread]\n---\nKnead the dough, then rest the dough for an hour.",
  })
  await indexNote(fixture.index, {
    path: "Recipes/soup.md",
    content: "Simmer the stock for an hour. #cooking",
  })
  await indexNote(fixture.index, {
    path: "Garden/beds.md",
    content: "Rest the soil for an hour before sowing. #baking",
  })
  await indexFile(fixture.index, {
    path: "Recipes/oven.csv",
    content: "dough,oven\nsourdough,hot",
  })
  await indexFile(fixture.index, { path: "Garden/seeds.csv", content: "seed,depth\nbean,shallow" })
  return fixture
}

describe("retrieveSearchCandidates", () => {
  it.each([
    {
      label: "no filter, files included",
      request: { query: "rest the dough", filters: undefined },
      expectedPaths: [
        "Recipes/bread.md",
        "Garden/beds.md",
        "Recipes/soup.md",
        "Recipes/oven.csv",
        "Garden/seeds.csv",
      ],
    },
    {
      label: "a tag filter in another letter case",
      request: { query: "rest the dough", filters: { tags: ["BAKING"] } },
      expectedPaths: ["Recipes/bread.md", "Garden/beds.md"],
    },
    {
      label: "a folder filter",
      request: { query: "rest the dough", filters: { folder: "Recipes" } },
      expectedPaths: ["Recipes/bread.md", "Recipes/soup.md", "Recipes/oven.csv"],
    },
  ])(
    "finds through a read-only connection what the index's own connection finds, with $label",
    async ({ request, expectedPaths }) => {
      // Records its texts and then fails, so the index returns the fused order the retrieval gives
      const rerankPairs = vi.fn(async (): Promise<number[]> => {
        throw new Error("no scores")
      })
      const { index, indexDbPath } = await createKitchenIndex({ reranker: { rerankPairs } })

      const ownSearch = await index.hybridSearch(request, logger)
      const retrieval = await retrieveThroughReadOnlyConnection({
        indexDbPath,
        settings: FILE_BACKED_INDEX_SETTINGS,
        request,
      })

      expect(retrieval.candidates.map((candidate) => candidate.path)).toEqual(expectedPaths)
      expect(retrieval.searchMode).toBe("hybrid")
      expect(retrieval.candidates).toEqual(ownSearch.results)
      expect(rerankPairs).toHaveBeenCalledExactlyOnceWith(request.query, retrieval.rerankTexts)
    },
  )

  it("builds snippets only for the files the keyword search keeps", async () => {
    const matchingFileCount = 30
    const pathsBestFirst = Array.from(
      { length: matchingFileCount },
      (_, place) => `logs/tides-${matchingFileCount - 1 - place}.csv`,
    )
    const { index, indexDbPath } = await createFileBackedIndex()
    for (let i = 0; i < matchingFileCount; i++) {
      await indexFile(index, {
        path: `logs/tides-${i}.csv`,
        // - A snippet's cost grows with the square of how often the word occurs, so it far exceeds
        //   the cost of the match.
        // - Each file is shorter than the one before and ranks above it, so each is the best
        //   match so far when the search reaches it.
        content: `${"high tide ".repeat(1_000)}${"calm ".repeat(200 * (matchingFileCount - i))}`,
      })
    }
    const context = openReadOnlyContext({ indexDbPath, settings: FILE_BACKED_INDEX_SETTINGS })

    const [threeFilesMs = 0, everyFileMs = 0] = measureCpuMedians({
      sizes: [1, matchingFileCount],
      // The keyword search keeps three files for each result
      prepareRun: (rankingLimit) => () => {
        const { candidates } = retrieveSearchCandidates(context, {
          query: "tide",
          filters: undefined,
          rankingLimit,
          snippetTokens: 30,
          includeLeadingCallout: false,
          queryEmbedding: null,
          needsRerankTexts: false,
        })
        expect(candidates.map((candidate) => candidate.path)).toEqual(
          pathsBestFirst.slice(0, rankingLimit),
        )
      },
      rounds: 3,
    })

    expect(threeFilesMs).toBeLessThan(everyFileMs / 4)
  }, 60_000)

  it.each([
    { label: "the whole text of a 32,768-byte file", bytes: 32_768, snippet: "harbor alpha..." },
    { label: "the best part of a 32,769-byte file", bytes: 32_769, snippet: "...harbor omega" },
  ])("takes a file's snippet from $label", async ({ bytes, snippet }) => {
    // snippet() takes the first of two equal matches. The file's last part is the shortest, so the
    // keyword ranking puts its match first.
    const opening = "harbor alpha\n"
    const ending = "\nharbor omega"
    const filler = "x ".repeat(bytes).slice(0, bytes - opening.length - ending.length)
    const { index, indexDbPath } = await createFileBackedIndex()
    await indexFile(index, { path: "logs/harbor-log.csv", content: opening + filler + ending })

    const { candidates } = retrieveSearchCandidates(
      openReadOnlyContext({ indexDbPath, settings: FILE_BACKED_INDEX_SETTINGS }),
      {
        query: "harbor",
        filters: undefined,
        rankingLimit: 1,
        snippetTokens: 2,
        includeLeadingCallout: false,
        queryEmbedding: null,
        needsRerankTexts: false,
      },
    )

    expect(candidates.map((candidate) => candidate.snippet)).toEqual([snippet])
  })

  it("reads no rows of a feature the settings turn off", async () => {
    const { indexDbPath } = await createKitchenIndex()
    const request = { query: "dough", filters: undefined }

    const everythingOn = await retrieveThroughReadOnlyConnection({
      indexDbPath,
      settings: FILE_BACKED_INDEX_SETTINGS,
      request,
    })
    const everythingOff = await retrieveThroughReadOnlyConnection({
      indexDbPath,
      settings: { fileToolsEnabled: false, embeddingEnabled: false },
      request,
    })

    expect(everythingOn.counts).toEqual({
      ftsResults: 1,
      vectorChunks: 3,
      vectorHits: 3,
      fileContentResults: 1,
      fileContentVectorChunks: 2,
      fileContentVectorHits: 2,
      mergedResults: 5,
    })
    expect(everythingOff.counts).toEqual({
      ftsResults: 1,
      vectorChunks: 0,
      vectorHits: 0,
      fileContentResults: 0,
      fileContentVectorChunks: 0,
      fileContentVectorHits: 0,
      mergedResults: 1,
    })
  })
})
