// ── Hybrid search pipeline ─────────────────────────────────────

import type { Logger } from "../../logger.js"
import { describeError } from "../../utils/describe-error.js"
import { compareByUtf8Bytes } from "../../utils/compare-utf8-bytes.js"
import { blendScores } from "./reranker.js"
import type { Reranker } from "./reranker.js"
import { embedQueryForKnn } from "./embedder.js"
import type { SearchResult, HybridSearchResult, SearchFilters } from "./search-index.js"
import type { SearchQueryContext } from "./search-queries.js"
import { retrieveSearchCandidates } from "./search-retrieval.js"

/** The fewest results a search ranks for. At a smaller `limit` the search still ranks this many,
 *  then returns the first `limit` of them.
 *  - Each leg's rows and the reranker's candidates are sized from the number ranked. Below five
 *    they are so few that the right result, such as a file only its keywords match, is cut more
 *    often before the reranker reads it.
 *  - On queries that each look for one known note or file, a minimum of five found about as many
 *    as ten or twenty did, with half the reranking or less. A minimum of three left searches at
 *    limit 3 unimproved. */
export const MIN_RANKING_LIMIT = 5

/** Attempts cross-encoder reranking with position-aware blending.
 *  Returns null on failure — the caller falls back to RRF-only ordering. */
const tryRerank = async (
  params: {
    reranker: Reranker
    query: string
    candidates: readonly SearchResult[]
    /** One text per candidate, in candidate order. */
    documentTexts: readonly string[]
  },
  logger: Logger,
): Promise<SearchResult[] | null> => {
  const { reranker, query, candidates, documentTexts } = params

  try {
    const rerankScores = await reranker.rerankPairs(query, documentTexts)

    if (rerankScores.length !== candidates.length) {
      logger.warn("reranker returned mismatched score count", {
        expected: candidates.length,
        received: rerankScores.length,
      })
      return null
    }

    // blendScores weighs each candidate by its fused rank and rescales the scores over the
    // candidates it gets, so the number of candidates changes the scores too
    const rrfScores = candidates.map((result) => result.score)
    const rrfRanks = candidates.map((_result, index) => index + 1)

    const blendedScores = blendScores({ rrfScores, rerankScores, rrfRanks })

    const scoredResults = candidates.map((result, index) => {
      const score = blendedScores[index]

      if (score === undefined) {
        throw new Error(`blended score missing at index ${index}`)
      }
      return { ...result, score }
    })

    // Blended scores can tie when the fused scores differ. Ties sort by path,
    // as computeRrfScores (rrf.ts) sorts them.
    return scoredResults.toSorted((resultA, resultB) => {
      if (resultA.score !== resultB.score) {
        return resultB.score - resultA.score
      }
      return compareByUtf8Bytes(resultA.path, resultB.path)
    })
  } catch (error) {
    logger.warn("reranker failed, using RRF-only ordering", {
      error: describeError(error),
    })
    return null
  }
}

/** Searches notes and files by keyword (FTS5) and by meaning (sqlite-vec), fuses the ranks with
 *  RRF and reranks the top results with the cross-encoder.
 *  - The query is embedded before the index is read, so no wait for the model separates two reads.
 *  - Ranks at least MIN_RANKING_LIMIT results, then returns the first `limit` of them.
 *  - When no vector matches or the query cannot be embedded, returns keyword results without
 *    reranking, with search_mode "fts". */
export const hybridSearch = async (
  context: SearchQueryContext,
  params: {
    query: string
    filters?: SearchFilters | undefined
    limit?: number | undefined
    snippet_tokens?: number | undefined
    include_leading_callout?: boolean | undefined
  },
  logger: Logger,
): Promise<HybridSearchResult> => {
  const { query } = params
  const userLimit = Math.max(0, Math.floor(params.limit ?? 20))

  const embedStartMs = performance.now()
  const queryEmbedding = await embedQueryForKnn(context.vector.embedder, query, logger)
  const embedMs = Math.round(performance.now() - embedStartMs)

  const { candidates, searchMode, rerankTexts, warnings, counts, timings } =
    retrieveSearchCandidates(context, {
      query,
      filters: params.filters,
      rankingLimit: Math.max(userLimit, MIN_RANKING_LIMIT),
      snippetTokens: params.snippet_tokens ?? 30,
      includeLeadingCallout: params.include_leading_callout ?? false,
      queryEmbedding,
      needsRerankTexts: Boolean(context.reranker),
    })

  for (const { message, error } of warnings) logger.warn(message, { error })

  const rerankStartMs = performance.now()
  const rerankedResults =
    context.reranker && rerankTexts
      ? await tryRerank(
          { reranker: context.reranker, query, candidates, documentTexts: rerankTexts },
          logger,
        )
      : null
  const rerankMs = Math.round(performance.now() - rerankStartMs)

  const results = (rerankedResults ?? candidates).slice(0, userLimit)
  const reranked = Boolean(rerankedResults)

  logger.info("hybrid search", {
    query,
    searchMode,
    reranked,
    ...counts,
    returnedResults: results.length,
    embedMs,
    ...timings,
    rerankMs,
  })
  return { results, search_mode: searchMode, reranked }
}
