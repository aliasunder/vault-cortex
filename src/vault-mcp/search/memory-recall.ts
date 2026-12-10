// Finds the dated memory entries that answer a query, by keyword and by meaning, and returns
// them oldest first as the evidence set behind vault_memory_recall.

import type { Logger } from "../../logger.js"
import { describeError } from "../../utils/describe-error.js"
import { compareByUtf8Bytes } from "../../utils/compare-utf8-bytes.js"
import { sanitizeFtsQuery, sanitizeFtsQueryAnyTerm } from "./fts-query.js"
import { computeRrfScores } from "./rrf.js"
import { sigmoid } from "./reranker.js"
import type { Reranker } from "./reranker.js"
import type { Embedder } from "./embedder.js"
import { memoryEntryModelText } from "./chunker.js"
import type { MemoryRecallEntry, MemoryRecallResult } from "./search-index.js"
import type {
  MemoryEntryRow,
  MemoryEntryVectorHitRow,
  SearchQueryContext,
} from "./search-queries.js"

/** The vector leg keeps this many candidates per recall.
 *  - An entry outside a topic's 100 nearest that shares no query word is effectively
 *    unrelated, and the cross-encoder cannot rescue an entry it never scores.
 *  - readMemoryVectorRows fetches twice this many, which sqlite-vec scans in about 1ms at
 *    memory-layer scale. */
const MEMORY_VECTOR_CANDIDATE_LIMIT = 100

/** memoryRecall builds the candidate list in fused order. It adds a vector-only candidate only
 *  while the list holds fewer than this many candidates, keyword hits included, and it always
 *  adds a keyword hit. So no vector-only candidate sits past this position, and
 *  MEMORY_RERANK_WINDOW covers every one. */
const MEMORY_VECTOR_ONLY_ADMISSION_LIMIT = 120

/** The cross-encoder scores at most this many admitted candidates per recall, in fused order;
 *  keyword hits past it stay in the result unscored.
 *  - A pair costs about 30–45 ms of model time for an ordinary memory entry, so the window
 *    bounds a broad one-word query at about 8 s instead of scoring every entry that holds the
 *    word. A window of entries at the model's 512-token input limit costs about four times that.
 *  - It is at least MEMORY_VECTOR_ONLY_ADMISSION_LIMIT, so every vector-only candidate is
 *    scored and the relevance floor sees the same candidates whatever the window cuts. */
const MEMORY_RERANK_WINDOW = 200

/** A keyword hit past MEMORY_RERANK_WINDOW gets this relevance, which is below every
 *  probability, so it is selected only after every scored entry, and buildMemoryRecallResult
 *  keeps such hits in their fused order. It is finite, because two -Infinity values subtract to
 *  NaN in the sort comparator. */
const UNSCORED_RELEVANCE = -1

/** Hard lower bound on the adaptive relevance floor — sigmoid(-6.9).
 *  Blocks genuinely irrelevant content even when a vague query produces
 *  universally low cross-encoder scores. Without it, a query whose best
 *  probability is 0.0003 would set the floor at 0.00003, letting noise
 *  through. */
const MEMORY_RECALL_SANITY_FLOOR = 0.001

/** Maximum value the adaptive floor can take — caps the floor so
 *  high-confidence queries (best probability near 1.0) don't push it above
 *  the absolute cut that already works for strong-signal queries. */
const MEMORY_RECALL_MAX_FLOOR = 0.05

/** Keeps an entry scoring at least this fraction of the
 *  best vector-only probability. 0.1 (10%) tracks the empirical cluster
 *  gap: on "how I like agents to communicate with me", genuine entries
 *  score 0.03–0.30 while irrelevant content scores < 0.001 — a 10:1
 *  ratio cleanly separates the two. */
const MEMORY_RECALL_RELATIVE_RATIO = 0.1

/** Fallback cut when no reranker is available: keep vector hits within this
 *  cosine distance of the best hit.
 *  - Tuned to the default embedding model, whose on-topic distances cluster
 *    within ~0.10–0.25 of the best match. A model whose distances sit closer
 *    together keeps more off-topic entries.
 *  - Known weaker on drifted-vocabulary origins (a bi-encoder can't distinguish
 *    paraphrase from different-topic), which is the documented cost of running
 *    without the reranker. */
const MEMORY_RECALL_DISTANCE_MARGIN = 0.15

/** Default limit — ~2.5k tokens of returned entries, comfortably holding
 *  any realistic evolution arc. */
const DEFAULT_MEMORY_RECALL_LIMIT = 50

/** A recall candidate holds its hydrated row, how it was found, and its scores.
 *  Entries with matchesAllTerms survive every cut — a lexical match on a short entry is
 *  near-proof of relevance (the cross-encoder can't know a distinctive term
 *  like a project name is what the query is about). */
type MemoryRecallCandidate = {
  row: MemoryEntryRow
  /** True when this candidate came from the strict all-terms AND query;
   *  false for any-term rescue hits that bypass relevance cuts. */
  matchesAllTerms: boolean
  /** The RRF score after fusion, or the negated keyword-rank position on the keyword-only and
   *  rescue paths; a higher value ranks first either way. */
  fusedScore: number
  distance: number | undefined
}

/** The recall query's embedding for the vector leg, or null without an embedder or when embedding
 *  fails, which it logs; recall then runs on its lexical leg alone. */
const embedMemoryQuery = async (
  embedder: Embedder | undefined,
  query: string,
  logger: Logger,
): Promise<Buffer | null> => {
  if (!embedder) return null
  try {
    const queryEmbedding = await embedder.embedQuery(query)
    return Buffer.from(queryEmbedding.buffer, queryEmbedding.byteOffset, queryEmbedding.byteLength)
  } catch (error) {
    logger.warn("memory vector search failed, falling back to lexical-only", {
      error: describeError(error),
    })
    return null
  }
}

/** KNN over memory-entry vectors for an embedded query. A failed read returns [] so recall
 *  degrades to its lexical leg instead of failing the call. */
const readMemoryVectorRows = (
  memory: NonNullable<SearchQueryContext["memory"]>,
  params: { queryEmbedding: Buffer; file?: string | undefined },
  logger: Logger,
): MemoryEntryVectorHitRow[] => {
  // sqlite-vec picks its k rows before ORDER BY sorts them. With k at twice the limit, ties at
  // the slice below sort by (file, entry_index), the ORDER BY of both KNN statements in
  // search-index.ts. A tie that runs past row k keeps scan order.
  const overFetchedK = MEMORY_VECTOR_CANDIDATE_LIMIT * 2

  try {
    const overFetchedRows =
      params.file === undefined
        ? (memory.knnStmt?.all(params.queryEmbedding, overFetchedK) ?? [])
        : (memory.knnInFileStmt?.all(params.queryEmbedding, overFetchedK, params.file) ?? [])
    return overFetchedRows.slice(0, MEMORY_VECTOR_CANDIDATE_LIMIT)
  } catch (error) {
    logger.warn("memory vector search failed, falling back to lexical-only", {
      error: describeError(error),
    })
    return []
  }
}

/** Runs an any-term (OR) keyword query over the entry index, best bm25 match first.
 *  - memoryRecall runs it only where the result would otherwise be empty: without vectors when
 *    no entry matches every query word, and after a rerank cut that kept nothing.
 *  - Its rows carry matchesAllTerms: false, because a hit on one query word is no
 *    evidence of relevance. They bypass the relevance cuts only as the last resort before an
 *    empty result. */
const anyTermLexicalCandidates = (
  memory: NonNullable<SearchQueryContext["memory"]>,
  params: { query: string; matchesFileFilter: (row: MemoryEntryRow) => boolean },
): MemoryRecallCandidate[] => {
  return memory.ftsSearchStmt
    .all(sanitizeFtsQueryAnyTerm(params.query))
    .filter(params.matchesFileFilter)
    .map((row, bm25Position) => ({
      row,
      matchesAllTerms: false,
      fusedScore: -bm25Position,
      distance: undefined,
    }))
}

/** The cross-encoder's raw score for each candidate, in candidate order; or null when the model
 *  fails, which it logs. */
const computeRerankScores = async (
  params: {
    reranker: Reranker
    query: string
    candidates: readonly MemoryRecallCandidate[]
  },
  logger: Logger,
): Promise<number[] | null> => {
  try {
    return await params.reranker.rerankPairs(
      params.query,
      params.candidates.map((candidate) => memoryEntryModelText(candidate.row)),
    )
  } catch (error) {
    logger.warn("memory recall rerank failed, using distance margin", {
      error: describeError(error),
    })
    return null
  }
}

/** Scores the first MEMORY_RERANK_WINDOW admitted candidates with the cross-encoder and applies
 *  the relevance floor. Returns the kept candidates, the keyword hits past the window appended
 *  unscored, and a relevance scorer; or null on failure, when the caller falls back to the
 *  distance-margin cut. Logs the floor diagnostics so the caller doesn't need them. */
const tryRerankMemoryCandidates = async (
  params: {
    reranker: Reranker
    query: string
    candidates: readonly MemoryRecallCandidate[]
  },
  logger: Logger,
): Promise<{
  kept: MemoryRecallCandidate[]
  relevance: (candidate: MemoryRecallCandidate) => number
} | null> => {
  const scoredCandidates = params.candidates.slice(0, MEMORY_RERANK_WINDOW)
  // Only keyword hits sit past the window while it is at least
  // MEMORY_VECTOR_ONLY_ADMISSION_LIMIT, and a keyword hit survives the cut whatever its score;
  // the filter drops any vector-only candidate a smaller window would leave unscored.
  const unscoredKeywordHits = params.candidates
    .slice(MEMORY_RERANK_WINDOW)
    .filter((candidate) => candidate.matchesAllTerms)

  const rerankScores = await computeRerankScores(
    { reranker: params.reranker, query: params.query, candidates: scoredCandidates },
    logger,
  )

  if (!rerankScores) return null

  // Convert raw reranker scores to probabilities (0–1) via sigmoid —
  // raw scores are unbounded (-10 to +10 typical); sigmoid maps them to
  // a 0–1 scale where the adaptive floor comparisons work.
  const probabilityByCandidate = new Map<MemoryRecallCandidate, number>(
    scoredCandidates.flatMap((candidate, candidateIndex) => {
      const score = rerankScores[candidateIndex]
      return score === undefined ? [] : [[candidate, sigmoid(score)] as const]
    }),
  )

  // A candidate with no probability sorts after every scored one: a keyword hit past the
  // window, or a scores/candidates length mismatch that cannot normally happen.
  const getRerankProbability = (candidate: MemoryRecallCandidate): number => {
    return probabilityByCandidate.get(candidate) ?? UNSCORED_RELEVANCE
  }

  // Keyword hits survive whatever their score, so only vector-only candidates set the floor.
  const vectorOnlyCandidates = scoredCandidates.filter((candidate) => !candidate.matchesAllTerms)
  // The window holds at most MEMORY_RERANK_WINDOW candidates, so spreading them into
  // Math.max stays far below the stack limit.
  const bestProbability =
    vectorOnlyCandidates.length > 0
      ? Math.max(...vectorOnlyCandidates.map(getRerankProbability))
      : MEMORY_RECALL_MAX_FLOOR
  const scaledFloor = bestProbability * MEMORY_RECALL_RELATIVE_RATIO
  const effectiveFloor = Math.min(
    MEMORY_RECALL_MAX_FLOOR,
    Math.max(MEMORY_RECALL_SANITY_FLOOR, scaledFloor),
  )

  const keptScoredCandidates = scoredCandidates.filter(
    (candidate) => candidate.matchesAllTerms || getRerankProbability(candidate) >= effectiveFloor,
  )
  // After the scored ones, so the stable sort by relevance keeps them last and in fused order.
  const kept = [...keptScoredCandidates, ...unscoredKeywordHits]

  logger.info("memory recall rerank", {
    // Without a vector-only candidate, bestProbability is a stand-in, not a score.
    ...(vectorOnlyCandidates.length > 0 ? { bestProbability } : {}),
    effectiveFloor,
    ...(unscoredKeywordHits.length > 0 ? { unscoredKeywordHits: unscoredKeywordHits.length } : {}),
  })

  return { kept, relevance: getRerankProbability }
}

/** Ascending chronological order for the final evidence set: lexicographic
 *  ISO date (chronological for YYYY-MM-DD), then file and document position
 *  for same-date determinism — same-date entries have no knowable order. */
const compareMemoryEntriesChronologically = (a: MemoryEntryRow, b: MemoryEntryRow): number => {
  return (
    compareByUtf8Bytes(a.entry_date, b.entry_date) ||
    compareByUtf8Bytes(a.file, b.file) ||
    a.entry_index - b.entry_index
  )
}

/** Fusion identifier for RRF and its lookup maps: a stable content key.
 *  Rowids are reassigned when the index is rebuilt, and computeRrfScores
 *  breaks equal-score ties by identifier — a rowid key would let a rebuild
 *  reorder tied entries. NUL cannot appear in file names, so the key never
 *  collides across files. The index is zero-padded to six digits so the
 *  identifier's byte order equals numeric entry order (unpadded, entry 10
 *  would sort before entry 9) for up to 999,999 entries in a file. */
const memoryEntryFusionKey = (row: MemoryEntryRow): string =>
  `${row.file}\u0000${String(row.entry_index).padStart(6, "0")}`

const memoryEntryRowToWireEntry = (row: MemoryEntryRow): MemoryRecallEntry => ({
  file: row.file,
  section: row.section,
  date: row.entry_date,
  text: row.entry_text,
})

/** Orders kept candidates most-relevant-first, truncates to limit, and
 *  sorts the survivors chronologically. Selection is relevance-based but
 *  output is chronological — truncation must drop the LEAST-RELEVANT
 *  entries, never a date end: cutting oldest silently destroys arc origins,
 *  cutting newest destroys current state, and both do it invisibly. Candidates of equal
 *  relevance keep their input order. */
const buildMemoryRecallResult = ({
  keptCandidates,
  relevance,
  limit,
  searchMode,
  reranked,
}: {
  keptCandidates: readonly MemoryRecallCandidate[]
  relevance: (candidate: MemoryRecallCandidate) => number
  limit: number
  searchMode: "hybrid" | "fts"
  reranked: boolean
}): MemoryRecallResult => {
  const byRelevanceDescending = keptCandidates.toSorted((a, b) => relevance(b) - relevance(a))
  const survivors = byRelevanceDescending.slice(0, limit)
  const entries = survivors
    .map((candidate) => candidate.row)
    .toSorted(compareMemoryEntriesChronologically)
    .map(memoryEntryRowToWireEntry)
  return {
    entries,
    total: keptCandidates.length,
    truncated: keptCandidates.length > entries.length,
    search_mode: searchMode,
    reranked,
  }
}

/**
 * Entry-granular hybrid recall over the memory layer — the evidence set
 * behind vault_memory_recall.
 *
 * The pipeline runs lexical (FTS5) + vector (KNN) → RRF fusion → rerank or
 * distance-margin cut → chronological output. Lexical hits always survive
 * the cut; the cross-encoder scores at most MEMORY_RERANK_WINDOW candidates,
 * and lexical hits past it are kept unscored, below every scored entry.
 * Truncation drops the least relevant entries, never a date end.
 * A result that would otherwise be empty degrades to any-term (OR) keyword
 * matching before giving up — an empty rescue stays empty.
 */
export const memoryRecall = async (
  context: SearchQueryContext,
  params: {
    query: string
    file?: string | undefined
    limit?: number | undefined
  },
  logger: Logger,
): Promise<MemoryRecallResult> => {
  const memory = context.memory

  if (memory === null) {
    throw new Error(
      "memory recall is not available: the memory layer is disabled (MEMORY_ENABLED=false)",
    )
  }
  const limit = Math.max(1, Math.floor(params.limit ?? DEFAULT_MEMORY_RECALL_LIMIT))
  const matchesFileFilter = (row: MemoryEntryRow): boolean =>
    params.file === undefined || row.file === params.file

  // The embedding is the only await before the two legs read the index, so both legs read one
  // index state. A write landing between the reads would otherwise give the same entry two fusion
  // keys (its entry_index shifts), and it would be returned twice.
  const queryEmbedding = await embedMemoryQuery(context.vector.embedder, params.query, logger)

  // The vector query already searches only the requested file, so only the lexical
  // rows below need matchesFileFilter.
  const vectorRows = queryEmbedding
    ? readMemoryVectorRows(memory, { queryEmbedding, file: params.file }, logger)
    : []

  // Lexical leg: ALL matches, no limit — implicit AND keeps multi-word
  // queries tight, and a lexical hit on a short entry is strong evidence.
  const ftsRows = memory.ftsSearchStmt.all(sanitizeFtsQuery(params.query)).filter(matchesFileFilter)

  const logRecallResult = (
    result: MemoryRecallResult,
    { anyTermRescue }: { anyTermRescue: boolean },
  ): void => {
    logger.info("memory recall", {
      query: params.query,
      searchMode: result.search_mode,
      reranked: result.reranked,
      ftsHits: ftsRows.length,
      vectorHits: vectorRows.length,
      matched: result.total,
      returned: result.entries.length,
      ...(anyTermRescue ? { anyTermRescue: true } : {}),
    })
  }

  // Without vector candidates (no embedder, a failed vector search, or no embedded entries in
  // scope), keep every lexical match, FTS-rank ordered. When
  // the all-terms leg is empty, degrade to any-term matching before returning
  // empty. (A single-token query re-runs identically and still finds nothing
  // — one redundant FTS query on an already-empty path.)
  if (vectorRows.length === 0) {
    const allTermsCandidates = ftsRows.map((row, ftsRank) => ({
      row,
      matchesAllTerms: true,
      fusedScore: -ftsRank,
      distance: undefined,
    }))
    const lexicalCandidates =
      allTermsCandidates.length > 0
        ? allTermsCandidates
        : anyTermLexicalCandidates(memory, { query: params.query, matchesFileFilter })
    const anyTermRescueUsed = allTermsCandidates.length === 0 && lexicalCandidates.length > 0
    const result = buildMemoryRecallResult({
      keptCandidates: lexicalCandidates,
      relevance: (candidate) => candidate.fusedScore,
      limit,
      searchMode: "fts",
      reranked: false,
    })
    logRecallResult(result, { anyTermRescue: anyTermRescueUsed })
    return result
  }

  // RRF fusion dedupes by content key and orders most-agreed-first.
  const fusedScores = computeRrfScores({
    rankedLists: [
      {
        items: ftsRows.map((row) => ({
          identifier: memoryEntryFusionKey(row),
        })),
      },
      {
        items: vectorRows.map((row) => ({
          identifier: memoryEntryFusionKey(row),
        })),
      },
    ],
  })
  const rowsByKey = new Map<string, MemoryEntryRow>([
    ...ftsRows.map((row): [string, MemoryEntryRow] => [memoryEntryFusionKey(row), row]),
    ...vectorRows.map((row): [string, MemoryEntryRow] => [memoryEntryFusionKey(row), row]),
  ])
  const distancesByKey = new Map(vectorRows.map((row) => [memoryEntryFusionKey(row), row.distance]))
  const ftsKeys = new Set(ftsRows.map((row) => memoryEntryFusionKey(row)))

  // Past the admission limit, only vector-only candidates are skipped, because skipping a keyword
  // hit would lose a match on a distinctive name.
  const candidates: MemoryRecallCandidate[] = []
  for (const { identifier: entryKey, score } of fusedScores) {
    const row = rowsByKey.get(entryKey)

    if (!row) throw new Error(`fused memory entry key has no row: ${JSON.stringify(entryKey)}`)
    const matchesAllTerms = ftsKeys.has(entryKey)

    if (!matchesAllTerms && candidates.length >= MEMORY_VECTOR_ONLY_ADMISSION_LIMIT) continue
    candidates.push({
      row,
      matchesAllTerms,
      fusedScore: score,
      distance: distancesByKey.get(entryKey),
    })
  }

  // The cross-encoder's relevance floor is the primary cut, because it keeps drifted-vocabulary
  // arc origins that cosine distance would lose.
  const rerankOutcome = context.reranker
    ? await tryRerankMemoryCandidates(
        { reranker: context.reranker, query: params.query, candidates },
        logger,
      )
    : null

  if (rerankOutcome) {
    // An empty keep-set gets an any-term rescue:
    //  - It means no entry matched every query word, since such a match always survives the
    //    cut, and the cross-encoder rejected every vector candidate, as happens on meta-phrased
    //    queries ("opinions on testing").
    //  - When the any-term query finds nothing too, the empty reranked result is returned.
    const rescueCandidates =
      rerankOutcome.kept.length === 0
        ? anyTermLexicalCandidates(memory, { query: params.query, matchesFileFilter })
        : []

    if (rescueCandidates.length > 0) {
      const result = buildMemoryRecallResult({
        keptCandidates: rescueCandidates,
        relevance: (candidate) => candidate.fusedScore,
        limit,
        searchMode: "fts",
        reranked: false,
      })
      logRecallResult(result, { anyTermRescue: true })
      return result
    }
    const result = buildMemoryRecallResult({
      keptCandidates: rerankOutcome.kept,
      relevance: rerankOutcome.relevance,
      limit,
      searchMode: "hybrid",
      reranked: true,
    })
    logRecallResult(result, { anyTermRescue: false })
    return result
  }

  // Without a rerank outcome, the cut keeps lexical hits and vector hits within the distance
  // margin. At most MEMORY_VECTOR_CANDIDATE_LIMIT distances exist, so the Math.min spread is safe.
  // This cut never comes back empty, so it needs no any-term rescue: every keyword hit survives
  // it, and without one the nearest vector row tops the fused order, so it is admitted, and its
  // own distance is in the margin.
  const keepableDistance = Math.min(...distancesByKey.values()) + MEMORY_RECALL_DISTANCE_MARGIN
  const marginCutCandidates = candidates.filter((candidate) => {
    return (
      candidate.matchesAllTerms ||
      (candidate.distance !== undefined && candidate.distance <= keepableDistance)
    )
  })
  const result = buildMemoryRecallResult({
    keptCandidates: marginCutCandidates,
    relevance: (candidate) => candidate.fusedScore,
    limit,
    searchMode: "hybrid",
    reranked: false,
  })
  logRecallResult(result, { anyTermRescue: false })
  return result
}
