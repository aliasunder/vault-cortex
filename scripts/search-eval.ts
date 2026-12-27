/** Search ranking eval harness — measures hybrid search against a local
 *  judgment file of queries with expected results.
 *
 *  The judgment file stays outside the repo because it names real vault
 *  content:
 *
 *    npx tsx scripts/search-eval.ts --judgment ~/.config/vault-cortex/search-eval.json
 *
 *  Method, in order:
 *  1. Copy the vault once to a snapshot directory, skipping the judgment
 *     file's `exclude_paths`/`exclude_prefixes` — notes that quote the eval
 *     queries verbatim (research notes, session logs) would otherwise match
 *     their own documentation. Reruns reuse the snapshot via
 *     --reuse-snapshot so every configuration sees an identical corpus.
 *  2. Build the search index with real ONNX models and await the embedding
 *     pass, because scoring a partially embedded index measures indexing
 *     order, not ranking. Any embedding error fails the run. The body-tag
 *     pass is stopped at once, so tag filters in the judgment file match
 *     frontmatter tags only.
 *  3. Assert a probe query returns search_mode "hybrid" with reranked true.
 *  4. Run every judgment query at each --limits value, reporting the rank
 *     of the first expected result, file pollution in the top 5 (or the
 *     limit when smaller — the report labels the measured window), and
 *     latency. The requested limit shapes the candidate and rerank
 *     windows, so vault_search's default limit (20) is the primary reading,
 *     and the smaller limits show which expected results drop out. The
 *     windows never shrink below their size at MIN_RANKING_LIMIT (5, in
 *     hybrid-search.ts), so a limit-3 run ranks the same candidates as a
 *     limit-5 run and returns the first three.
 *
 *  Ranking overrides map to createSearchIndex's `ranking` option:
 *  - --file-leg-weight sets how much the keyword and vector ranks over file
 *    content count when the ranks are fused, and --kind-prefix labels each file's text with its file kind
 *    before reranking. Both are query-time and default to the shipped
 *    runtime values (0.5 / off), so one built index serves a whole sweep
 *    via --reuse-snapshot --reuse-index.
 *  - --enrich-metadata defaults off, which keeps the default run's index
 *    byte-identical to production chunking. It is index-time — it
 *    prefixes note chunks with frontmatter type/tags before embedding,
 *    builds its own index file (search-eval-enriched.db), and re-embeds
 *    every note on its first run.
 *
 *  Judgment file fields (validated by judgmentFileSchema in
 *  scripts/search-eval-plan.ts): vault_path, exclude_paths,
 *  exclude_prefixes, and queries — each query carries id, class
 *  (recall/precision/sentinel/filtered), query, expected_any or
 *  expected_prefix, optional SearchFilters, and an optional max_rank its
 *  first expected result must reach (3 when absent). The filtered class
 *  requires at least one filter that narrows results.
 *
 *  Usage:
 *    npx tsx scripts/search-eval.ts --judgment <path> [--label baseline]
 *      [--file-leg-weight 0.5] [--kind-prefix] [--enrich-metadata]
 *      [--limits 20,5,3] [--work-dir <dir>] [--reuse-snapshot]
 *      [--reuse-index] [--json-out <path>]
 */

import { parseArgs } from "node:util"
import { mkdirSync, writeFileSync } from "node:fs"
import { readFile } from "node:fs/promises"
import { join } from "node:path"
import {
  assertHealthyEvalResult,
  countUnexpectedFilesInWindow,
  judgmentFileSchema,
  maxRankFor,
  POLLUTION_WINDOW,
  rankOfFirstExpected,
  rankWithinMaxRank,
  resolveEvalRunPlan,
  searchUntilReranked,
} from "./search-eval-plan.js"
import type { EvalSearchProblem, JudgmentQuery } from "./search-eval-plan.js"
import { createVaultSnapshot, snapshotMatchesProvenance } from "./search-eval-snapshot.js"
import type { Logger } from "../src/logger.js"
import { loadConfig } from "../src/vault-mcp/config.js"
import { createPdfExtractor } from "../src/vault-mcp/vault-operations/pdf-extractor.js"
import { DEFAULT_EMBEDDER_SETTINGS } from "../src/vault-mcp/search/embedder.js"
import { DEFAULT_RERANKER_SETTINGS } from "../src/vault-mcp/search/reranker.js"
import { createSearchModels } from "../src/vault-mcp/search/search-models.js"
import { createSearchIndex } from "../src/vault-mcp/search/search-index.js"
import {
  BODY_TAG_PARSE_TIMEOUT_MS,
  createBodyTagParser,
} from "../src/vault-mcp/search/body-tag-parser.js"

// ── Recording logger ───────────────────────────────────────────

/** Silences the index's per-query info logs, records warn/error lines so
 *  embedding and scored queries can be failed on logged problems, and keeps each
 *  "hybrid search" line's note vector counts for the diversity report. */
const createRecordingLogger = (): {
  logger: Logger
  loggedProblems: EvalSearchProblem[]
  loggedVectorSearchStats: { vectorChunks: number; vectorHits: number }[]
} => {
  const loggedProblems: EvalSearchProblem[] = []
  const loggedVectorSearchStats: { vectorChunks: number; vectorHits: number }[] = []
  const recordProblem = (
    level: "warn" | "error",
    message: string,
    data: Record<string, unknown> | undefined,
  ): void => {
    loggedProblems.push({ level, message })
    if (data) {
      console.error(`[${level}] ${message}`, data)
      return
    }
    console.error(`[${level}] ${message}`)
  }
  const logger: Logger = {
    debug: () => {},
    info: (message, data) => {
      // hybridSearch in hybrid-search.ts logs this summary once per search.
      if (message !== "hybrid search") return

      const vectorChunks = data?.vectorChunks
      const vectorHits = data?.vectorHits
      const hasNumericCounts = typeof vectorChunks === "number" && typeof vectorHits === "number"

      if (hasNumericCounts) {
        loggedVectorSearchStats.push({ vectorChunks, vectorHits })
      }
    },
    warn: (message, data) => {
      recordProblem("warn", message, data)
    },
    error: (message, data) => {
      recordProblem("error", message, data)
    },
    child: () => logger,
  }
  return { logger, loggedProblems, loggedVectorSearchStats }
}

// ── Scoring ────────────────────────────────────────────────────

type QueryScore = {
  id: string
  class: JudgmentQuery["class"]
  query: string
  limit: number
  expectedRank: number | null
  maxRank: number
  // Results are truncated to the query's limit before the pollution count,
  // so the window records how deep the count actually saw.
  pollutionWindow: number
  // This counts only the files the query does not expect.
  filesInWindow: number
  latencyMs: number
  // As deep as the pollution window, so the paths include every file it counted.
  topPaths: string[]
}

const formatMissedIds = (misses: readonly QueryScore[]): string => {
  if (misses.length === 0) return ""
  return ` (${misses.map((entry) => entry.id).join(", ")})`
}

// ── Main ───────────────────────────────────────────────────────

const main = async (): Promise<void> => {
  const { values: cliArgs } = parseArgs({
    options: {
      judgment: { type: "string" },
      label: { type: "string", default: "run" },
      "file-leg-weight": { type: "string" },
      "kind-prefix": { type: "boolean", default: false },
      "enrich-metadata": { type: "boolean", default: false },
      limits: { type: "string", default: "20,5,3" },
      "work-dir": { type: "string" },
      "reuse-snapshot": { type: "boolean", default: false },
      "reuse-index": { type: "boolean", default: false },
      "json-out": { type: "string" },
    },
  })

  // Validation and the snapshot/index reuse decisions live in the plan
  // resolver (search-eval-plan.ts) so they are testable — this script's
  // top-level await makes it unimportable.
  const {
    judgmentPath,
    limits,
    fileLegWeight,
    workDir,
    snapshotDir,
    indexDbPath,
    snapshotReused,
    indexReused,
  } = resolveEvalRunPlan(cliArgs)

  const judgmentRaw: unknown = JSON.parse(await readFile(judgmentPath, "utf8"))
  const judgment = judgmentFileSchema.parse(judgmentRaw)
  // The work dir is created owner-only because it holds a full copy of a
  // private vault under a predictable temp-dir name — default modes would
  // expose it to every local user on a shared host.
  mkdirSync(workDir, { recursive: true, mode: 0o700 })

  if (snapshotReused) {
    // A marker-bearing snapshot may still have been built from another
    // vault or other exclusion lists — scoring it would attribute the
    // numbers to a judgment file that describes a different corpus.
    const provenanceMatches = snapshotMatchesProvenance(snapshotDir, {
      vaultPath: judgment.vault_path,
      excludePaths: judgment.exclude_paths,
      excludePrefixes: judgment.exclude_prefixes,
    })

    if (!provenanceMatches) {
      throw new Error(
        "--reuse-snapshot found a snapshot built from a different vault or exclusion lists — re-run without --reuse-snapshot to rebuild it",
      )
    }
    console.log(`reusing snapshot: ${snapshotDir} (vault ${judgment.vault_path})`)
  } else {
    console.log(`snapshotting vault ${judgment.vault_path} → ${snapshotDir}`)
    createVaultSnapshot({
      vaultPath: judgment.vault_path,
      snapshotDir,
      excludePaths: judgment.exclude_paths,
      excludePrefixes: judgment.exclude_prefixes,
    })
  }

  const { logger, loggedProblems, loggedVectorSearchStats } = createRecordingLogger()

  // The work dir outlives each run, so later runs reuse the downloaded models. The eval scores the
  // default models only, so an EMBEDDING_* or RERANKER_* variable in the shell doesn't change the
  // scores.
  const { embedder, reranker } = await createSearchModels(
    {
      embeddingEnabled: true,
      embedderSettings: DEFAULT_EMBEDDER_SETTINGS,
      rerankMode: "blended",
      rerankerSettings: DEFAULT_RERANKER_SETTINGS,
      modelCacheDir: join(workDir, "models"),
    },
    logger,
  )
  const search = createSearchIndex(indexDbPath, embedder, reranker, {
    // "About Me" is the server's default MEMORY_DIR, so memory notes index as
    // a default server indexes them.
    memoryDir: "About Me",
    fileToolsEnabled: true,
    ranking: {
      fileLegWeight,
      rerankKindPrefix: cliArgs["kind-prefix"],
      enrichChunkMetadata: cliArgs["enrich-metadata"],
    },
  })

  if (indexReused) {
    console.log(`reusing index: ${indexDbPath}`)
  } else {
    console.log("updating index (FTS + embedding — a first run takes minutes)…")
    const updateStartMs = performance.now()
    const bodyTagParser = createBodyTagParser({ timeoutMs: BODY_TAG_PARSE_TIMEOUT_MS })
    const { maxFileBytes } = loadConfig()
    const pdfExtractor = createPdfExtractor({
      vaultPath: snapshotDir,
      maxFileBytes,
    })

    // PDF index requests wait in a queue until this call, which the server
    // makes once it is listening. The eval serves no clients, so it starts now.
    pdfExtractor.startIndexing()
    try {
      const { count, embedding, bodyTags, pdfPass, deepPartPass, rereadKeptFiles } =
        await search.updateFromVault(
          { vaultPath: snapshotDir, bodyTagParser, pdfExtractor, maxFileBytes },
          logger,
        )

      // Closing the parser settles every pending and later parse as "closed", so this body-tag pass
      // and the re-read pass's end without parsing the remaining notes. Tag filters therefore match frontmatter tags only.
      await bodyTagParser.close()
      await bodyTags

      // Scoring against a partially embedded or partly filled index measures indexing order,
      // not ranking — wait for the background passes and fail on any error.
      await Promise.all([embedding, pdfPass, deepPartPass, rereadKeptFiles()])

      // A failed embedding skews every rank, so the embedding pass's warn and
      // error lines fail the run, while a real vault's other warnings do not.
      // The lines are found by their wording, so a message renamed without
      // "embed" in it would slip past the check.
      // rereadKeptFiles never rejects, so its failure shows only in the log too.
      const embedProblems = loggedProblems.filter((problem) => {
        return problem.message.includes("embed") || problem.message === "vault re-read pass failed"
      })

      if (embedProblems.length > 0) {
        throw new Error(
          `embedding pass logged ${embedProblems.length} problem(s) — fix before scoring`,
        )
      }
      const updateSeconds = Math.round((performance.now() - updateStartMs) / 1000)
      console.log(
        `index up to date in ${updateSeconds}s (${count} notes were new, changed or memory files)`,
      )
    } finally {
      await pdfExtractor.close()
      // A second close after the one above is a no-op; this one covers the failure paths.
      await bodyTagParser.close()
    }
  }

  // The run is only meaningful fully hybrid + reranked, so a probe query
  // checks the pipeline before scoring. A fixed probe string keeps the
  // check independent of the judgment file's query order — with a healthy
  // index, KNN returns neighbors for any text.
  const PROBE_QUERY = "vault search eval probe"
  const probe = await searchUntilReranked(() => {
    return search.hybridSearch({ query: PROBE_QUERY }, logger)
  })

  if (probe.search_mode !== "hybrid" || !probe.reranked) {
    throw new Error(
      `probe query ran search_mode=${probe.search_mode} reranked=${String(probe.reranked)} — expected hybrid + reranked (is the index fully embedded, and did the reranker load?)`,
    )
  }

  // The probe's vault-wide KNN rows would dilute the diversity ratio, so only
  // stats recorded from here on belong to the scoring runs.
  const vectorSearchStatsBeforeScoring = loggedVectorSearchStats.length

  const scores: QueryScore[] = []
  for (const judgmentQuery of judgment.queries) {
    for (const limit of limits) {
      const problemsBeforeQuery = loggedProblems.length
      const queryStartMs = performance.now()
      const searchResult = await search.hybridSearch(
        {
          query: judgmentQuery.query,
          limit,
          ...(judgmentQuery.filters ? { filters: judgmentQuery.filters } : {}),
        },
        logger,
      )
      const latencyMs = Math.round(performance.now() - queryStartMs)

      assertHealthyEvalResult({
        queryId: judgmentQuery.id,
        searchResult,
        problems: loggedProblems.slice(problemsBeforeQuery),
      })

      const pollutionWindow = Math.min(POLLUTION_WINDOW, limit)
      scores.push({
        id: judgmentQuery.id,
        class: judgmentQuery.class,
        query: judgmentQuery.query,
        limit,
        expectedRank: rankOfFirstExpected(searchResult.results, judgmentQuery),
        maxRank: maxRankFor(judgmentQuery),
        pollutionWindow,
        filesInWindow: countUnexpectedFilesInWindow(
          searchResult.results,
          judgmentQuery,
          pollutionWindow,
        ),
        latencyMs,
        topPaths: searchResult.results.slice(0, pollutionWindow).map((result) => result.path),
      })
    }
  }

  // ── Report ──────────────────────────────────────────────────
  const [primaryLimit] = limits

  // resolveEvalRunPlan never returns an empty list; this guard narrows the type.
  if (!primaryLimit) {
    throw new Error("--limits resolved to an empty list")
  }

  console.log(
    `\n=== ${cliArgs.label} · fileLegWeight=${fileLegWeight ?? "default"} · kindPrefix=${String(cliArgs["kind-prefix"])} ===`,
  )
  console.log(`per-query results at limit ${primaryLimit}:`)
  for (const score of scores.filter((entry) => entry.limit === primaryLimit)) {
    const rankText = score.expectedRank === null ? "MISS" : `#${score.expectedRank}`
    const gate = rankWithinMaxRank({ rank: score.expectedRank, maxRank: score.maxRank })
      ? "pass"
      : "FAIL"
    const pollutionText =
      score.class === "precision" ? ` files@${score.pollutionWindow}=${score.filesInWindow}` : ""
    console.log(
      `  [${score.class}] ${score.id}: expected ${rankText} (top-${score.maxRank} ${gate})${pollutionText} ${score.latencyMs}ms`,
    )
  }

  // The note-KNN diversity ratio covers the scoring runs. When a repeated
  // metadata prefix lets one note's chunks flood the window, hits rise
  // while unique notes fall, so a shrinking ratio is the warning sign.
  const scoringVectorSearchStats = loggedVectorSearchStats.slice(vectorSearchStatsBeforeScoring)
  const totalKnnHits = scoringVectorSearchStats.reduce((sum, stats) => sum + stats.vectorChunks, 0)
  const totalPerQueryUniqueNotes = scoringVectorSearchStats.reduce(
    (sum, stats) => sum + stats.vectorHits,
    0,
  )

  if (totalKnnHits > 0) {
    console.log(
      `note-KNN diversity: ${totalPerQueryUniqueNotes} unique notes from ${totalKnnHits} chunk hits (${((100 * totalPerQueryUniqueNotes) / totalKnnHits).toFixed(1)}%)`,
    )
  }

  const otherLimits = limits.slice(1)
  for (const limit of otherLimits) {
    const missesAtLimit = scores.filter(
      (entry) => entry.limit === limit && entry.expectedRank === null,
    )
    console.log(
      `at limit ${limit}: ${missesAtLimit.length} queries lose their expected result${formatMissedIds(missesAtLimit)}`,
    )
  }

  if (cliArgs["json-out"]) {
    writeFileSync(
      cliArgs["json-out"],
      JSON.stringify(
        {
          label: cliArgs.label,
          fileLegWeight: fileLegWeight ?? null,
          kindPrefix: cliArgs["kind-prefix"],
          // enrichMetadata is index-time — with indexReused true, the scored
          // index kept whatever enrichment it was built with, regardless of
          // this value.
          enrichMetadata: cliArgs["enrich-metadata"],
          indexDbPath,
          indexReused,
          snapshotReused,
          knnDiversity: { totalKnnHits, totalUniqueNotes: totalPerQueryUniqueNotes },
          scores,
        },
        null,
        2,
      ),
    )
    console.log(`full results written to ${cliArgs["json-out"]}`)
  }
}

await main()
