// The search eval's logic that other modules import: the judgment file
// schema, the wait for the reranker to load, the health check and scoring of
// each search, and the run plan of scripts/search-eval.ts. That script and the
// embedding tests both import this file.

import { existsSync } from "node:fs"
import { join } from "node:path"
import { tmpdir } from "node:os"
import { setTimeout as delay } from "node:timers/promises"
import { z } from "zod"
import { isHarnessSnapshot } from "./search-eval-snapshot.js"
import { caseFoldPath } from "../src/utils/case-fold-path.js"
import type {
  HybridSearchResult,
  SearchFilters,
  SearchResult,
} from "../src/vault-mcp/search/search-index.js"

// The schemas are strict because a plain schema would strip a typoed key
// (a misspelled expectation or filter field) and silently score a
// different query shape than the judgment file describes.
const judgmentDateFilterSchema = z.strictObject({
  before: z.string().min(1).optional(),
  on: z.string().min(1).optional(),
  after: z.string().min(1).optional(),
})

const judgmentFiltersSchema = z.strictObject({
  folder: z.string().min(1).optional(),
  tags: z.array(z.string().min(1)).optional(),
  related: z.array(z.string().min(1)).optional(),
  type: z.string().min(1).optional(),
  properties: z.record(z.string(), z.union([z.string(), z.number(), z.boolean()])).optional(),
  created: judgmentDateFilterSchema.optional(),
  modified: judgmentDateFilterSchema.optional(),
})

const hasNarrowingFilter = (filters: SearchFilters | undefined): boolean => {
  if (!filters) return false

  const narrowingFilters = [
    Boolean(filters.folder),
    Boolean(filters.type),
    (filters.tags ?? []).length > 0,
    (filters.related ?? []).length > 0,
    Object.keys(filters.properties ?? {}).length > 0,
    Boolean(filters.created?.before || filters.created?.on || filters.created?.after),
    Boolean(filters.modified?.before || filters.modified?.on || filters.modified?.after),
  ]
  return narrowingFilters.includes(true)
}

const judgmentQuerySchema = z
  .strictObject({
    id: z.string().min(1),
    class: z.enum(["recall", "precision", "sentinel", "filtered"]),
    query: z.string().min(1),
    expected_any: z.array(z.string().min(1)).min(1).optional(),
    expected_prefix: z.string().min(1).optional(),
    filters: judgmentFiltersSchema.optional(),
    // maxRankFor applies the default, so the schema sets none and a parsed
    // query holds only the fields its judgment file wrote.
    max_rank: z.number().int().min(1).optional(),
  })
  .refine((query) => Boolean(query.expected_any || query.expected_prefix), {
    message: "each query needs expected_any or expected_prefix",
  })
  .refine((query) => query.class !== "filtered" || hasNarrowingFilter(query.filters), {
    message: "a filtered query needs at least one filter that narrows results",
  })

export const judgmentFileSchema = z.strictObject({
  vault_path: z.string().min(1),
  exclude_paths: z.array(z.string().min(1)),
  exclude_prefixes: z.array(z.string().min(1)),
  queries: z.array(judgmentQuerySchema).min(1),
})

export type JudgmentQuery = z.infer<typeof judgmentQuerySchema>

export type EvalSearchProblem = { level: "warn" | "error"; message: string }

/** How long searchUntilReranked waits for the first reranked search. With an empty model folder,
 *  the wait includes the download of the default reranker, about 23 MB. */
export const RERANKER_WARM_UP_TIMEOUT_MS = 120_000

/** A shorter pause would run more whole searches while the reranker downloads. A longer pause would
 *  keep the caller of searchUntilReranked waiting after the download has ended. */
const PAUSE_BETWEEN_WARM_UP_SEARCHES_MS = 1_000

/** Repeats a search until its results come back reranked.
 *  - The first search to need the reranker starts the reranker's download. A search that stops
 *    waiting before the download ends returns results that are not reranked.
 *  - After RERANKER_WARM_UP_TIMEOUT_MS, searchUntilReranked returns the last search even when that
 *    search was not reranked, so the caller's own health check reports the reason. */
export const searchUntilReranked = async <Search extends Readonly<{ reranked: boolean }>>(
  runSearch: () => Promise<Search>,
): Promise<Search> => {
  const deadlineMs = performance.now() + RERANKER_WARM_UP_TIMEOUT_MS
  // let: the loop keeps only the latest search
  let latestSearch = await runSearch()
  while (!latestSearch.reranked && performance.now() < deadlineMs) {
    await delay(PAUSE_BETWEEN_WARM_UP_SEARCHES_MS)
    latestSearch = await runSearch()
  }
  return latestSearch
}

/** The fields scoring reads from a search result, so the embedding tests can
 *  score the vault_search tool's JSON response the same way the eval scores
 *  the index's own results. */
type ScoredResult = Pick<SearchResult, "path" | "kind">

type ScoredSearch = Pick<HybridSearchResult, "search_mode" | "reranked"> & {
  results: ReadonlyArray<ScoredResult>
}

/** Fails a scored query that logged a warning or error, returned results without the vector
 *  leg, or returned several results without reranking. Empty results may skip both stages,
 *  and a single result may skip reranking. */
export const assertHealthyEvalResult = (params: {
  queryId: string
  searchResult: ScoredSearch
  problems: ReadonlyArray<EvalSearchProblem>
}): void => {
  const { queryId, searchResult, problems } = params

  if (problems.length > 0) {
    const problemMessages = problems.map((problem) => `[${problem.level}] ${problem.message}`)
    throw new Error(`query ${queryId} logged problem(s): ${problemMessages.join("; ")}`)
  }

  const nonemptyResultNotHybrid =
    searchResult.results.length > 0 && searchResult.search_mode !== "hybrid"

  if (nonemptyResultNotHybrid) {
    throw new Error(
      `query ${queryId} ran search_mode=${searchResult.search_mode} — expected hybrid for nonempty results`,
    )
  }

  const multipleResultsSkippedReranking = searchResult.results.length > 1 && !searchResult.reranked

  if (multipleResultsSkippedReranking) {
    throw new Error(`query ${queryId} ran reranked=false — expected reranking for multiple results`)
  }
}

// ── Scoring ────────────────────────────────────────────────────

/** The rank a query's first expected result must reach when the query sets no
 *  max_rank of its own. */
const DEFAULT_MAX_RANK = 3

export const maxRankFor = (judgmentQuery: JudgmentQuery): number => {
  return judgmentQuery.max_rank ?? DEFAULT_MAX_RANK
}

/** A miss (no expected result in the window) never passes. */
export const rankWithinMaxRank = ({
  rank,
  maxRank,
}: {
  rank: number | null
  maxRank: number
}): boolean => {
  return rank !== null && rank <= maxRank
}

/** True when the path is one of the judgment entry's expected answers —
 *  an exact `expected_any` match, or `expected_prefix` at a path-segment
 *  boundary ("docs" never swallows "docs2/noise.txt"). Both sides are
 *  case-folded like the judgment file's exclude_paths and exclude_prefixes,
 *  so a hand-typed "docs" matches an on-disk "Docs/"; the cost is that paths
 *  differing only in case both credit on a case-sensitive vault. */
const matchesExpectedPath = (judgmentQuery: JudgmentQuery, path: string): boolean => {
  const foldedPath = caseFoldPath(path)
  const foldedExpectedPaths = judgmentQuery.expected_any?.map(caseFoldPath)

  if (foldedExpectedPaths?.includes(foldedPath)) return true

  const expectedPrefix = judgmentQuery.expected_prefix

  if (!expectedPrefix) return false

  // The prefix always names a folder, with a slash added when missing, so
  // paths inside the folder match, but the folder path itself never does.
  const folderPrefix = expectedPrefix.endsWith("/") ? expectedPrefix : `${expectedPrefix}/`
  return foldedPath.startsWith(caseFoldPath(folderPrefix))
}

export const rankOfFirstExpected = (
  results: ReadonlyArray<ScoredResult>,
  judgmentQuery: JudgmentQuery,
): number | null => {
  const index = results.findIndex((result) => {
    return matchesExpectedPath(judgmentQuery, result.path)
  })
  return index === -1 ? null : index + 1
}

/** How many top results the pollution count checks for files the query does
 *  not expect. */
export const POLLUTION_WINDOW = 5

/** Skips the files the query expects, so a query whose answer is a file does
 *  not count its own answer. A precision query expects only notes, so for it
 *  every file in the window counts. */
export const countUnexpectedFilesInWindow = (
  results: ReadonlyArray<ScoredResult>,
  judgmentQuery: JudgmentQuery,
  windowSize: number,
): number => {
  return results.slice(0, windowSize).filter((result) => {
    return result.kind === "file" && !matchesExpectedPath(judgmentQuery, result.path)
  }).length
}

type EvalCliArgs = {
  judgment?: string | undefined
  "file-leg-weight"?: string | undefined
  limits: string
  "work-dir"?: string | undefined
  "enrich-metadata": boolean
  "reuse-snapshot": boolean
  "reuse-index": boolean
}

type EvalRunPlan = {
  judgmentPath: string
  limits: number[]
  fileLegWeight: number | undefined
  workDir: string
  snapshotDir: string
  indexDbPath: string
  snapshotReused: boolean
  indexReused: boolean
}

/** Parses a --file-leg-weight value, throwing unless it is a finite number
 *  >= 0. Blank and whitespace-only values are rejected explicitly because
 *  Number() coerces them to 0, which would silently disable the file legs;
 *  an actual 0 is valid and does exactly that on purpose. */
const parseFileLegWeight = (rawWeight: string): number => {
  const weight = Number(rawWeight)
  const weightIsValid = rawWeight.trim() !== "" && Number.isFinite(weight) && weight >= 0

  if (!weightIsValid) {
    throw new Error("--file-leg-weight must be a finite number >= 0")
  }
  return weight
}

/** Validates the CLI arguments and decides snapshot/index reuse from the
 *  work directory's current state, before anything opens the index
 *  database — createSearchIndex creates the file, so a later existence
 *  check would always report true. Throws on any invalid combination. */
export const resolveEvalRunPlan = (cliArgs: EvalCliArgs): EvalRunPlan => {
  if (!cliArgs.judgment) {
    throw new Error("--judgment <path> is required (a local judgment JSON — see the file header)")
  }

  const limits = cliArgs.limits.split(",").map((limitText) => {
    const limit = Number(limitText.trim())

    if (!Number.isInteger(limit) || limit < 1) {
      throw new Error(`--limits entries must be positive integers: ${limitText}`)
    }
    return limit
  })

  // An absent flag means the server default applies; a present flag must
  // parse cleanly, so a blank value (--file-leg-weight= with an unset shell
  // variable) rejects instead of silently falling back.
  const rawFileLegWeight = cliArgs["file-leg-weight"]
  const fileLegWeight =
    rawFileLegWeight === undefined ? undefined : parseFileLegWeight(rawFileLegWeight)

  // A reused index over a freshly copied snapshot would score a corpus the
  // index never saw — the two reuse flags only make sense together.
  if (cliArgs["reuse-index"] && !cliArgs["reuse-snapshot"]) {
    throw new Error("--reuse-index requires --reuse-snapshot")
  }

  const workDir = cliArgs["work-dir"] ?? join(tmpdir(), "vault-cortex-search-eval")
  const snapshotDir = join(workDir, "vault-snapshot")
  // Enrichment changes every note chunk's text, so it gets its own index
  // file — the plain index stays reusable for weight sweeps.
  const indexDbPath = join(
    workDir,
    cliArgs["enrich-metadata"] ? "search-eval-enriched.db" : "search-eval.db",
  )

  // Only a directory the harness created may be adopted — an operator's own
  // vault-snapshot folder must not silently become the scored corpus.
  const snapshotReused = cliArgs["reuse-snapshot"] && isHarnessSnapshot(snapshotDir)

  // An index can only be reused over the snapshot it was built from — when
  // the snapshot is absent (or not harness-created) it gets rebuilt this
  // run, and the index would describe a corpus that no longer exists.
  if (cliArgs["reuse-index"] && !snapshotReused) {
    throw new Error(
      "--reuse-index requires the snapshot it was built from, but the snapshot would be rebuilt this run — re-run without --reuse-index",
    )
  }

  // A missing index file is built this run, as the enriched index is on its
  // first --enrich-metadata run over a reused snapshot.
  const indexReused = cliArgs["reuse-index"] && existsSync(indexDbPath)

  return {
    judgmentPath: cliArgs.judgment,
    limits,
    fileLegWeight,
    workDir,
    snapshotDir,
    indexDbPath,
    snapshotReused,
    indexReused,
  }
}
