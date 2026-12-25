/** The embedding tier boots the real server with the embedding model and the
 *  reranker over a synthetic vault, then checks that each search ranks its
 *  expected result within the query's max rank. Run it with
 *  `npm run test:embedding`; `npm test` excludes it. */

import { readFileSync } from "node:fs"
import { cp, mkdtemp, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join, resolve } from "node:path"
import { setTimeout as delay } from "node:timers/promises"
import type { Client } from "@modelcontextprotocol/client"
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest"
import { z } from "zod"

import {
  assertHealthyEvalResult,
  countUnexpectedFilesInWindow,
  judgmentFileSchema,
  maxRankFor,
  POLLUTION_WINDOW,
  rankOfFirstExpected,
  rankWithinMaxRank,
  RERANKER_WARM_UP_TIMEOUT_MS,
  searchUntilReranked,
} from "../../../scripts/search-eval-plan.js"
import type { EvalSearchProblem, JudgmentQuery } from "../../../scripts/search-eval-plan.js"
import {
  callTool,
  createTestClient,
  freePort,
  startServer,
  textContent,
} from "../integration/test-harness.js"
import { MAX_SEARCH_ROW_TEXT_BYTES } from "../../vault-mcp/search/search-row-text.js"
import { SMALLEST_LEG_POOL } from "../../vault-mcp/search/__tests__/helpers/smallest-leg-pool.js"

const FIXTURE_VAULT = resolve(import.meta.dirname, "fixtures/vault")
const JUDGMENT_FILE = resolve(import.meta.dirname, "fixtures/judgment.json")

// Shared by every run on one machine, so the models download once. CI points
// it at the folder its cache step restores.
const MODEL_CACHE_DIR =
  process.env.EMBEDDING_TEST_MODEL_CACHE ?? join(tmpdir(), "vault-cortex-embedding-test-models")

// Each server's beforeAll hook gives its slow steps their own budgets.
const EMBEDDING_PASS_TIMEOUT_MS = 240_000
// The hook's own limit covers the harness's two 15 s boot steps, the wait, the
// warm-up and 30 s to spare, so a stalled step fails with its own message.
const BEFORE_ALL_TIMEOUT_MS =
  2 * 15_000 + EMBEDDING_PASS_TIMEOUT_MS + RERANKER_WARM_UP_TIMEOUT_MS + 30_000
const EMBEDDING_PASS_POLL_MS = 250

// The limits the eval reads by default. At 20 the search ranks more candidates
// than at 5, and at 3 it ranks as many as at 5 and cuts the list to three, so a
// judgment query must pass at all three.
const LIMITS = [20, 5, 3] as const

const WARM_UP_QUERY = "embedding tier warm-up probe"

// The CSV's first 100 KiB, its search row and the text its vectors come from, holds none of
// these words but "the"; five unrelated tickets past it hold the others, more than 30 words apart. So keyword
// search must not match the file, and the file-weight precision query must keep it out of its
// top results.
const LARGE_CSV = "Observatory/mount-tickets.csv"
const DEEP_DECOY_FOLDER = "Observatory"
const DEEP_DECOY_QUERY = "battery charging rota for the night shift"

// Two fixture notes are the only ones holding every word of this query. One
// ranks first by keywords and second by vectors, the other the reverse, so
// their fusion scores tie exactly and the path order puts the jam log first.
// The reranker breaks the tie for the procedure.
const RERANK_QUERY = "reset the badge printer after a paper jam"
const JAM_LOG_NOTE = "Guides/Badge printer jam log.md"
const RESET_PROCEDURE_NOTE = "Guides/Resetting the badge printer.md"

// The out-of-folder decoys under Workshop/Kiln/ hold all three words; each
// in-folder target lacks "kiln", so only its folder's vectors can reach it.
const FOLDER_QUERY = "kiln relining schedule"
const KILN_DECOY_FOLDER = "Workshop/Kiln"

const folderCases = [
  {
    label: "the folder as written",
    folder: "Archive/Field Notes",
    expectedPath: "Archive/Field Notes/Furnace upkeep.md",
  },
  {
    label: "the folder in another letter case",
    folder: "archive/field notes",
    expectedPath: "Archive/Field Notes/Furnace upkeep.md",
  },
  {
    label: "a folder that holds only files",
    folder: "Archive/Scans",
    expectedPath: "Archive/Scans/furnace-upkeep.txt",
  },
]

// Search keeps only this image's name, with no text and no vector. Every
// query word is in the name, so the file keyword leg finds it at half the
// weight the note legs get in fusion. Notes found by their vectors take the
// first three fused places, and the reranker's score of the image's title lifts
// it above them, so at limit 3 it is found only while the reranker reads more
// than three candidates.
const NAME_ONLY_IMAGE_QUERY: JudgmentQuery = {
  id: "name-only-image",
  class: "recall",
  query: "mist line layout",
  expected_any: ["Garden/mist-line-layout.png"],
}

// The ticket ID sits only in the large CSV, past its search row. At limit 1 the
// CSV is found only while the search ranks more than one candidate.
const DEEP_TICKET_QUERY = "OBS-4417 declination motor stall"

// The page's bytes are not UTF-8, so search keeps only its name, with no
// vector. The meaning query lacks "guide", so only a vector for the name
// could reach the page.
const NAME_ONLY_PAGE = "Manuals/greenhouse-misting-guide.html"
const NAME_ONLY_PAGE_FOLDER = "Manuals"
const NAME_ONLY_PAGE_NAME_QUERY = "greenhouse misting guide"
const NAME_ONLY_PAGE_MEANING_QUERY = "how to run the greenhouse misting system"

// Neither query shares a word with its answer, by keyword stem either, so only the answer's vector reaches it. The board
// holds 70 tasks, and the vault's other tags name other subjects.
const TASK_BOARD = "Projects/willow-ferry/Board.md"
const TASK_MEANING_QUERY = "alternative energy"
const TAG_MEANING_QUERY = "money and invoices"
// Tasks and tags are embedded after the notes, so past the "embedding pass complete" line
const TASK_TAG_EMBEDDING_WAIT = { timeout: 45_000, interval: 500 }

// No memory entry holds "I", so the all-terms keyword match finds nothing and
// only the entry vectors reach the deep-work entry. Without those vectors,
// recall falls back to any-term keyword matching and reports "fts".
const MEMORY_QUERY = "when do I do deep work"
const EXPECTED_MEMORY_ENTRIES = [
  {
    file: "Preferences",
    section: "Work habits (newest first)",
    date: "2026-02-10",
    text: "- **2026-02-10**: Schedules deep work before noon, when concentration is highest",
  },
]

// Every entry in the apiary log holds "quillfeather", so a recall scoped to that file has 230
// keyword hits: the cross-encoder scores the first 200, and the other 30 stay in the result
// unscored.
const WINDOW_QUERY = "quillfeather"
const WINDOW_FILE = "Apiary log"
const WINDOW_ENTRY_COUNT = 230
const UNSCORED_ENTRY_COUNT = 30
const WINDOW_SECTION = "Inspections (newest first)"

/** Matches one entry line of the apiary log, `- **YYYY-MM-DD**: text`. */
const APIARY_ENTRY_LINE = /^- \*\*(?<date>\d{4}-\d{2}-\d{2})\*\*: /

// Every entry has its own date, so a keyword hit that is dropped or returned twice changes this
// list. The log lists its entries newest first, and recall returns them oldest first.
const EXPECTED_WINDOW_ENTRIES = readFileSync(
  resolve(FIXTURE_VAULT, "About Me", `${WINDOW_FILE}.md`),
  "utf8",
)
  .split("\n")
  .flatMap((line) => {
    const date = APIARY_ENTRY_LINE.exec(line)?.groups?.date
    return date ? [{ file: WINDOW_FILE, section: WINDOW_SECTION, date, text: line }] : []
  })
  .toReversed()

type ServerHandle = Awaited<ReturnType<typeof startServer>>

const logLineSchema = z.looseObject({
  level: z.string(),
  message: z.string(),
  embeddingEnabled: z.boolean().optional(),
  embedErrors: z.number().optional(),
  unscoredKeywordHits: z.number().optional(),
})

type LogLine = z.infer<typeof logLineSchema>

// The logger writes each line as compact JSON that opens with its timestamp,
// so other text on a stream, such as a Node warning on stderr, is skipped.
const LOG_LINE_START = '{"timestamp":'

/** One stream's complete log lines so far. A line still being written has no
 *  newline yet, so it waits for the next read. */
const completeLogLines = (streamText: string): LogLine[] => {
  const completeText = streamText.slice(0, streamText.lastIndexOf("\n") + 1)
  const lines = completeText.split("\n").filter((line) => line.startsWith(LOG_LINE_START))
  return lines.map((line) => logLineSchema.parse(JSON.parse(line)))
}

/** The logger writes error lines to stderr and every other level to stdout. */
const serverLogLines = (server: ServerHandle): LogLine[] => {
  return [...completeLogLines(server.stdout()), ...completeLogLines(server.stderr())]
}

const isProblemLine = (line: LogLine): boolean => line.level === "warn" || line.level === "error"

const toEvalProblem = (line: LogLine): EvalSearchProblem => ({
  level: line.level === "error" ? "error" : "warn",
  message: line.message,
})

// Matches the server's warn and error lines for a model that failed to load
// or a chunk that failed to embed. A renamed message without these words
// would slip past this check, as it would past the eval's.
const EMBED_PROBLEM_PATTERN = /embed|rerank|search model/i

/** Throws when the logged lines show the embedding pass cannot finish cleanly,
 *  and returns whether it has finished. */
const embeddingPassFinished = (lines: ReadonlyArray<LogLine>): boolean => {
  const embeddingsOff = lines.some((line) => {
    return line.message === "config loaded" && line.embeddingEnabled === false
  })

  if (embeddingsOff) {
    throw new Error("the server booted with embeddings off, so no embedding pass will run")
  }

  const embedProblem = lines.find((line) => {
    return isProblemLine(line) && EMBED_PROBLEM_PATTERN.test(line.message)
  })

  if (embedProblem) {
    const levelWithArticle = embedProblem.level === "error" ? "an error" : "a warn"
    throw new Error(`the server logged ${levelWithArticle}: ${embedProblem.message}`)
  }

  const completion = lines.find((line) => line.message === "embedding pass complete")

  if (completion?.embedErrors) {
    throw new Error(`the embedding pass failed on ${completion.embedErrors} note(s)`)
  }
  return Boolean(completion)
}

/** Waits for the server's "embedding pass complete" line. Scoring a partly
 *  embedded index would measure indexing order, not ranking. */
const waitForEmbeddingPass = async (server: ServerHandle): Promise<void> => {
  const deadline = Date.now() + EMBEDDING_PASS_TIMEOUT_MS
  while (Date.now() < deadline) {
    if (embeddingPassFinished(serverLogLines(server))) return
    await delay(EMBEDDING_PASS_POLL_MS)
  }
  // The logger writes error lines to stderr, and a crashing server prints its
  // stack trace there, so the cause of a stalled pass is in either tail.
  const stdoutTail = server.stdout().slice(-2_000)
  const stderrTail = server.stderr().slice(-2_000)
  throw new Error(
    `no "embedding pass complete" line within ${EMBEDDING_PASS_TIMEOUT_MS / 1000} s; stdout tail:\n${stdoutTail}\nstderr tail:\n${stderrTail}`,
  )
}

const taskSearchSchema = z.object({
  tasks: z.array(z.object({ description: z.string() })),
  search_mode: z.string(),
})

const tagSearchSchema = z.array(z.object({ tag: z.string(), count: z.number() }))

const searchResponseSchema = z.object({
  results: z.array(
    z.object({
      path: z.string(),
      kind: z.enum(["note", "file"]),
      score: z.number(),
      snippet: z.string(),
    }),
  ),
  search_mode: z.enum(["hybrid", "fts"]),
  reranked: z.boolean(),
})

type SearchResponse = z.infer<typeof searchResponseSchema>

type SearchArgs = {
  query: string
  limit: number
  filters?: JudgmentQuery["filters"]
}

/** One vault_search call, with the warn and error lines the server logged
 *  while it ran. */
const searchVault = async ({
  client,
  server,
  args,
}: {
  client: Client
  server: ServerHandle
  args: SearchArgs
}): Promise<{ response: SearchResponse; problems: EvalSearchProblem[] }> => {
  const stdoutLinesBefore = completeLogLines(server.stdout()).length
  const stderrLinesBefore = completeLogLines(server.stderr()).length
  const toolResult = await callTool({
    client,
    name: "vault_search",
    args,
  })
  const response = searchResponseSchema.parse(JSON.parse(textContent(toolResult)))
  const linesDuringCall = [
    ...completeLogLines(server.stdout()).slice(stdoutLinesBefore),
    ...completeLogLines(server.stderr()).slice(stderrLinesBefore),
  ]
  return { response, problems: linesDuringCall.filter(isProblemLine).map(toEvalProblem) }
}

/** Adds kiln decoys to a copy of the fixture vault: as many notes, and as many text files, as a
 *  vector leg reads at limit 1. With the committed ones they fill every row it reads, so the
 *  folder cases fail when a folder filter runs after the read. */
const addKilnDecoys = async (vaultPath: string): Promise<void> => {
  const decoyNumbers = Array.from({ length: SMALLEST_LEG_POOL * 2 }, (_, index) => index + 1)
  for (const decoyNumber of decoyNumbers) {
    const decoyPath = join(vaultPath, KILN_DECOY_FOLDER, `relining-week-${decoyNumber}`)
    const decoyText = `Kiln relining schedule, week ${decoyNumber}.\n`
    await writeFile(`${decoyPath}.md`, decoyText)
    await writeFile(`${decoyPath}.txt`, decoyText)
  }
}

/** Boots a server with embeddings on over a copy of the fixture vault with
 *  more kiln decoys, using the shared model folder. The caller waits for the
 *  embedding pass. */
const bootEmbeddingServer = async (rerankMode: "blended" | "none"): Promise<ServerHandle> => {
  const vaultWithDecoys = await mkdtemp(join(tmpdir(), "vc-embedding-vault-"))
  try {
    await cp(FIXTURE_VAULT, vaultWithDecoys, { recursive: true })
    await addKilnDecoys(vaultWithDecoys)
    // startServer boots over its own copy, so this one can go once it returns
    return await startServer(
      await freePort(),
      { EMBEDDING_ENABLED: "true", RERANK_MODE: rerankMode },
      { fixtureVault: vaultWithDecoys, modelCacheDir: MODEL_CACHE_DIR },
    )
  } finally {
    await rm(vaultWithDecoys, { recursive: true, force: true })
  }
}

const topPaths = (response: SearchResponse): string[] => {
  return response.results.slice(0, POLLUTION_WINDOW).map((result) => result.path)
}

const judgment = judgmentFileSchema.parse(JSON.parse(readFileSync(JUDGMENT_FILE, "utf8")))

// The server indexes the whole fixture vault, while the eval reads the vault
// and exclusions the judgment file names, so any other setting would make the
// two score different notes.
const judgmentScoresFixtureVault =
  resolve(judgment.vault_path) === FIXTURE_VAULT &&
  judgment.exclude_paths.length === 0 &&
  judgment.exclude_prefixes.length === 0

if (!judgmentScoresFixtureVault) {
  throw new Error(
    "judgment.json must name the fixture vault and exclude nothing, because the tier indexes every fixture note",
  )
}

const rankingCases = [...judgment.queries, NAME_ONLY_IMAGE_QUERY].flatMap((judgmentQuery) => {
  return LIMITS.map((limit) => ({ id: judgmentQuery.id, limit, judgmentQuery }))
})

// A precision query also fails when its top results hold files it does not
// expect, the count the eval reports for its precision class.
const precisionCases = rankingCases.filter((rankingCase) => {
  return rankingCase.judgmentQuery.class === "precision"
})

const judgmentSearchArgs = (judgmentQuery: JudgmentQuery, limit: number): SearchArgs => ({
  query: judgmentQuery.query,
  limit,
  ...(judgmentQuery.filters ? { filters: judgmentQuery.filters } : {}),
})

// The deep-file-ticket judgment query tests the deep search only while its ticket sits past the
// CSV's search row, so the bound follows the search row's size rather than a copy of it
it("keeps the deep-file-ticket's ticket past the large CSV's search row", () => {
  const csvBytes = readFileSync(join(FIXTURE_VAULT, LARGE_CSV))

  expect(csvBytes.indexOf("OBS-4417")).toBeGreaterThan(MAX_SEARCH_ROW_TEXT_BYTES)
})

describe("hybrid search with the embedding model and the reranker", () => {
  // let: beforeAll assigns both, and a server boot is too slow to repeat per test.
  let server: ServerHandle | undefined
  let client: Client | undefined

  beforeAll(async () => {
    const blendedServer = await bootEmbeddingServer("blended")
    server = blendedServer
    await waitForEmbeddingPass(blendedServer)
    const blendedClient = await createTestClient(blendedServer.port)
    client = blendedClient

    const warmUp = await searchUntilReranked(async () => {
      const { response, problems } = await searchVault({
        client: blendedClient,
        server: blendedServer,
        args: { query: WARM_UP_QUERY, limit: 20 },
      })
      return { response, problems, reranked: response.reranked }
    })
    assertHealthyEvalResult({
      queryId: "warm-up",
      searchResult: warmUp.response,
      problems: warmUp.problems,
    })
  }, BEFORE_ALL_TIMEOUT_MS)

  afterAll(async () => {
    try {
      await client?.close()
    } finally {
      await server?.cleanup()
    }
  })

  const connected = (): { client: Client; server: ServerHandle } => {
    if (!client || !server) throw new Error("the server did not boot")
    return { client, server }
  }

  it.each(rankingCases)(
    "ranks the expected result for $id at limit $limit",
    async ({ limit, judgmentQuery }) => {
      const { response, problems } = await searchVault({
        ...connected(),
        args: judgmentSearchArgs(judgmentQuery, limit),
      })
      assertHealthyEvalResult({ queryId: judgmentQuery.id, searchResult: response, problems })

      const rank = rankOfFirstExpected(response.results, judgmentQuery)
      const maxRank = maxRankFor(judgmentQuery)
      const diagnosis = `rank ${String(rank)}, max rank ${maxRank}, top results: ${topPaths(response).join(", ")}`
      expect(rankWithinMaxRank({ rank, maxRank }), diagnosis).toBe(true)
    },
  )

  it.each(precisionCases)(
    "keeps unexpected files out of the top results for $id at limit $limit",
    async ({ limit, judgmentQuery }) => {
      const { response, problems } = await searchVault({
        ...connected(),
        args: judgmentSearchArgs(judgmentQuery, limit),
      })
      assertHealthyEvalResult({ queryId: judgmentQuery.id, searchResult: response, problems })

      const unexpectedFiles = countUnexpectedFilesInWindow(
        response.results,
        judgmentQuery,
        POLLUTION_WINDOW,
      )
      expect(unexpectedFiles, `top results: ${topPaths(response).join(", ")}`).toBe(0)
    },
  )

  it.each(folderCases)(
    "finds the in-folder result only its vectors reach, in $label, at limit 1",
    async ({ folder, expectedPath }) => {
      const { response, problems } = await searchVault({
        ...connected(),
        args: { query: FOLDER_QUERY, limit: 1, filters: { folder } },
      })
      assertHealthyEvalResult({ queryId: folder, searchResult: response, problems })

      expect(response.results.map((result) => result.path)).toEqual([expectedPath])
    },
  )

  it("finds the file that holds a ticket ID when only one result is asked for", async () => {
    const { response, problems } = await searchVault({
      ...connected(),
      args: { query: DEEP_TICKET_QUERY, limit: 1 },
    })
    assertHealthyEvalResult({ queryId: "deep-ticket", searchResult: response, problems })

    expect(response.results.map((result) => result.path)).toEqual([LARGE_CSV])
  })

  it("leaves the precision decoy's scattered words in the large CSV unmatched by keyword", async () => {
    const { response, problems } = await searchVault({
      ...connected(),
      args: { query: DEEP_DECOY_QUERY, limit: 5, filters: { folder: DEEP_DECOY_FOLDER } },
    })
    assertHealthyEvalResult({ queryId: "deep-decoy", searchResult: response, problems })

    // The folder's file vectors still reach the CSV, with a snippet from its first 100 KiB,
    // which holds none of the query's words but "the"; a deep part's snippet shows at least one
    // of the others
    expect(response.results.map((result) => result.path)).toEqual([LARGE_CSV])
    expect(response.results[0]?.snippet).not.toMatch(/\b(?:battery|charging|rota|night|shift)\b/iu)
  })

  it("puts the reranker's pick first when two notes tie on fusion score", async () => {
    const { response, problems } = await searchVault({
      ...connected(),
      args: { query: RERANK_QUERY, limit: 20 },
    })
    assertHealthyEvalResult({ queryId: "rerank", searchResult: response, problems })

    expect(response.results[0]?.path).toBe(RESET_PROCEDURE_NOTE)
  })

  it("finds a name-only page by every word of its name, never by its name's meaning", async () => {
    const byName = await searchVault({
      ...connected(),
      args: {
        query: NAME_ONLY_PAGE_NAME_QUERY,
        limit: 5,
        filters: { folder: NAME_ONLY_PAGE_FOLDER },
      },
    })
    const byMeaning = await searchVault({
      ...connected(),
      args: {
        query: NAME_ONLY_PAGE_MEANING_QUERY,
        limit: 5,
        filters: { folder: NAME_ONLY_PAGE_FOLDER },
      },
    })

    // A search reports "fts" when no vector contributed. The folder holds only
    // the page, so a vector for its name would make both searches "hybrid".
    expect({
      problems: [...byName.problems, ...byMeaning.problems],
      searchModes: [byName.response.search_mode, byMeaning.response.search_mode],
      byNamePaths: byName.response.results.map((result) => result.path),
      byMeaningPaths: byMeaning.response.results.map((result) => result.path),
    }).toEqual({
      problems: [],
      searchModes: ["fts", "fts"],
      byNamePaths: [NAME_ONLY_PAGE],
      byMeaningPaths: [],
    })
  })

  it("finds a task by its meaning when they share no word", async () => {
    await vi.waitFor(async () => {
      const toolResult = await callTool({
        ...connected(),
        name: "vault_list_tasks",
        args: { query: TASK_MEANING_QUERY, path: TASK_BOARD, limit: 3 },
      })
      const { tasks, search_mode: searchMode } = taskSearchSchema.parse(
        JSON.parse(textContent(toolResult)),
      )

      expect({ searchMode, nearestTask: tasks[0]?.description }).toEqual({
        searchMode: "hybrid",
        nearestTask: "Put solar panels on the flat roof",
      })
    }, TASK_TAG_EMBEDDING_WAIT)
  })

  it("finds a tag by its meaning when they share no word", async () => {
    await vi.waitFor(async () => {
      const toolResult = await callTool({
        ...connected(),
        name: "vault_list_tags",
        args: { query: TAG_MEANING_QUERY },
      })
      const tagCounts = tagSearchSchema.parse(JSON.parse(textContent(toolResult)))

      expect(tagCounts[0]).toEqual({ tag: "finances", count: 1 })
    }, TASK_TAG_EMBEDDING_WAIT)
  })

  it("recalls the matching memory entry through its vectors", async () => {
    const toolResult = await callTool({
      ...connected(),
      name: "vault_memory_recall",
      args: { query: MEMORY_QUERY },
    })
    const recall: unknown = JSON.parse(textContent(toolResult))

    // reranked: true rules out the fallback that keeps vector hits by distance
    // alone when the reranker fails.
    expect(recall).toEqual({
      entries: EXPECTED_MEMORY_ENTRIES,
      total: 1,
      truncated: false,
      search_mode: "hybrid",
      reranked: true,
    })
  })

  it("keeps every keyword hit when a recall has more than the cross-encoder scores", async () => {
    const { client, server } = connected()
    const stdoutLinesBefore = completeLogLines(server.stdout()).length

    const toolResult = await callTool({
      client,
      name: "vault_memory_recall",
      args: { query: WINDOW_QUERY, file: WINDOW_FILE, limit: WINDOW_ENTRY_COUNT },
    })
    const recall: unknown = JSON.parse(textContent(toolResult))
    const rerankLines = completeLogLines(server.stdout())
      .slice(stdoutLinesBefore)
      .filter((line) => line.message === "memory recall rerank")

    expect({
      recall,
      unscoredKeywordHits: rerankLines.map((line) => line.unscoredKeywordHits),
    }).toEqual({
      recall: {
        entries: EXPECTED_WINDOW_ENTRIES,
        total: WINDOW_ENTRY_COUNT,
        truncated: false,
        search_mode: "hybrid",
        reranked: true,
      },
      unscoredKeywordHits: [UNSCORED_ENTRY_COUNT],
    })
  })
})

describe("hybrid search without the reranker", () => {
  // let: beforeAll assigns both, and a server boot is too slow to repeat per test.
  let server: ServerHandle | undefined
  let client: Client | undefined

  beforeAll(async () => {
    server = await bootEmbeddingServer("none")
    await waitForEmbeddingPass(server)
    client = await createTestClient(server.port)
  }, BEFORE_ALL_TIMEOUT_MS)

  afterAll(async () => {
    try {
      await client?.close()
    } finally {
      await server?.cleanup()
    }
  })

  it("orders two notes that tie on fusion score by path", async () => {
    if (!client || !server) throw new Error("the server did not boot")

    const { response, problems } = await searchVault({
      client,
      server,
      args: { query: RERANK_QUERY, limit: 20 },
    })
    const [first, second] = response.results

    expect({
      problems,
      searchMode: response.search_mode,
      reranked: response.reranked,
      topTwoPaths: [first?.path, second?.path],
      tied: first?.score === second?.score,
    }).toEqual({
      problems: [],
      searchMode: "hybrid",
      reranked: false,
      topTwoPaths: [JAM_LOG_NOTE, RESET_PROCEDURE_NOTE],
      tied: true,
    })
  })
})
