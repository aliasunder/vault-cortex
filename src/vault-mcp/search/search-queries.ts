// ── Query methods bound by createSearchIndex ─────────────────

import { posix } from "node:path"
import type Database from "better-sqlite3"
import type { Logger } from "../../logger.js"
import { classifyIsoDate } from "../../utils/classify-iso-date.js"
import { describeError } from "../../utils/describe-error.js"
import { compareByUtf8Bytes } from "../../utils/compare-utf8-bytes.js"
import { assertPathHasExtension } from "../../utils/assert-path-has-extension.js"
import { isCanvasPath } from "../obsidian-markdown/file-kinds.js"
import {
  dailyNoteFormatToNameFormat,
  matchesDailyNoteName,
} from "../obsidian-markdown/moment-format.js"
import { sanitizeFtsQuery, sanitizeFtsQueryAnyTerm } from "./fts-query.js"
import { computeRrfScores } from "./rrf.js"
import { sigmoid } from "./reranker.js"
import type { Reranker } from "./reranker.js"
import { memoryEntryModelText } from "./chunker.js"
import {
  rowToMetadata,
  rowToTaskEntry,
  noteRowToSearchResult,
  parseStringArray,
  escapeLikeWildcards,
  folderLikePattern,
  dayToEpochMsRange,
  normalizeTagQuery,
  nestedTagLikePattern,
  NESTED_TAG_PREDICATE_SQL,
  noteHasTagCondition,
  NOTE_METADATA_COLUMNS_SQL,
  EXACT_NAME_MATCH_SQL,
  toNameLookupText,
} from "./search-helpers.js"
import type { FileContentFtsRow } from "./search-helpers.js"
import { stripTrailingSlashes } from "../../utils/strip-trailing-slashes.js"
import type {
  SearchResult,
  MemoryRecallEntry,
  MemoryRecallResult,
  NoteMetadata,
  NoteRow,
  TagCount,
  PropertyKeyInfo,
  PropertyValueCount,
  VaultStats,
  SearchFilters,
  BacklinkEntry,
  OutgoingLinkEntry,
  TaskRow,
  TaskStatusFilter,
  DateFilter,
  TaskPriorityFilter,
  TaskSortKey,
  ListTasksResult,
} from "./search-index.js"
import type { Embedder } from "./embedder.js"

// ── Context ────────────────────────────────────────────────────

export type VectorHitRow = { note_path: string; chunk_text: string; distance: number }
type FileContentVectorHitRow = {
  file_path: string
  chunk_text: string
  distance: number
}

/** One memory_entries row — hydrated whole so recall never needs a second
 *  lookup per entry. */
export type MemoryEntryRow = {
  id: number
  file: string
  section: string
  entry_date: string
  entry_text: string
  entry_index: number
}

/** A memory-entry KNN hit: the full row plus its cosine distance. */
export type MemoryEntryVectorHitRow = MemoryEntryRow & { distance: number }

/** Overrides for hybridSearch's ranking constants (file-leg RRF weight,
 *  reranker kind prefix) and the index-time chunk metadata enrichment.
 *  A missing field keeps that shipped default. */
export type RankingTuning = {
  readonly fileLegWeight?: number | undefined
  readonly rerankKindPrefix?: boolean | undefined
  /** Index-time, unlike the other two: prefixes note chunk text with
   *  frontmatter type/tags before embedding, so flipping it re-embeds
   *  every note once. The prefix is stored in chunk_text, so a vector-only
   *  result's snippet shows it as note content. */
  readonly enrichChunkMetadata?: boolean | undefined
}

/** Everything a read-side query needs from the search index, handed to it
 *  as its first argument: the open database, the prepared statements the
 *  index compiled once at startup, and the optional ML models (embedder,
 *  reranker). `createSearchIndex` builds one of these in its closure and
 *  binds it into every exported query function, so the query modules stay
 *  plain functions with no state of their own. Each optional group is
 *  `null` when its feature is off, and each query degrades accordingly. */
export type SearchQueryContext = {
  /** Carries the fold_tag and property_value_text SQL functions that
   *  createSearchIndex registers. */
  readonly db: Database.Database
  readonly vector: {
    readonly embedder: Embedder | undefined
    readonly knnSearchStmt: Database.Statement<unknown[], VectorHitRow> | null
    /** Searches only chunks whose note path matches a folder LIKE pattern;
     *  hybridSearch uses it when the folder is the only filter. */
    readonly knnSearchInFolderStmt: Database.Statement<unknown[], VectorHitRow> | null
    readonly selectNoteMetadataStmt: Database.Statement<[string], NoteRow>
  }
  readonly reranker: Reranker | undefined
  /** Ranking tuning for hybridSearch — undefined means the shipped
   *  defaults in hybrid-search.ts. Set by the search-eval harness to
   *  measure candidate values against the judgment set. */
  readonly ranking?: RankingTuning | undefined
  readonly selectFirstChunkStmt: Database.Statement<[string], { chunk_text: string }> | null
  /** Null when no memory dir is configured. Both KNN statements are null
   *  without an embedder — recall degrades to its lexical leg. */
  readonly memory: {
    readonly embedder: Embedder | undefined
    readonly ftsSearchStmt: Database.Statement<[string], MemoryEntryRow>
    readonly knnStmt: Database.Statement<unknown[], MemoryEntryVectorHitRow> | null
    readonly knnInFileStmt: Database.Statement<unknown[], MemoryEntryVectorHitRow> | null
  } | null
  /** Null when FILE_TOOLS_ENABLED is off — hybridSearch skips the file
   *  content FTS leg. */
  readonly fileContentFts: {
    readonly searchStmt: Database.Statement<[number, string, string, number], FileContentFtsRow>
    /** Files one of whose deep parts satisfies the deep query, each by its best part. It
     *  excludes no file whose search row matches, so hybridSearch runs it only when the search
     *  row statement returns no file. */
    readonly deepSearchStmt: Database.Statement<[DeepFileContentSearchParams], DeepFileContentRow>
    /** A fixed-length snippet of one deep part, for the reranker. */
    readonly deepRerankSnippetStmt: Database.Statement<[string, number], { snippet: string }>
  } | null
  /** Null when FILE_TOOLS_ENABLED or embedder is off — hybridSearch skips
   *  the file content vector leg. */
  readonly fileContentVector: {
    readonly knnSearchStmt: Database.Statement<unknown[], FileContentVectorHitRow>
    /** Folder-scoped variant — see vector.knnSearchInFolderStmt. */
    readonly knnSearchInFolderStmt: Database.Statement<unknown[], FileContentVectorHitRow>
    readonly selectFirstFileChunkStmt: Database.Statement<[string], { chunk_text: string }> | null
  } | null
  /** Metadata lookup for files found only via vector search (no FTS hit). */
  readonly selectFileContentMetadataStmt: Database.Statement<
    [string],
    FileContentMetadataRow
  > | null
}

type FileContentMetadataRow = {
  path: string
  title: string
  folder: string
  mtime: number
  bytes: number
}

/** The named parameters of SearchQueryContext's deepSearchStmt. */
export type DeepFileContentSearchParams = {
  /** The query a deep part must satisfy, as sanitizeFtsNearQuery writes it. */
  deepQuery: string
  folderPattern: string
  snippetTokens: number
  limit: number
}

/** A file found only in its deep parts: its search row's metadata, a snippet of its best part,
 *  and that part's rowid, which the reranker reads a longer snippet from. */
export type DeepFileContentRow = FileContentFtsRow & { deep_part_rowid: number }

// ── Date filter validation ─────────────────────────────────────

/** Rejects a date filter bound that isn't in YYYY-MM-DD form or names a day
 *  the calendar lacks.
 *  - Used by the note created/modified filters and the task date filters
 *  - vault_search and vault_list_tasks quote both messages in their Errors sections */
const assertFilterDate = (value: string, filterName: string): void => {
  const dateClass = classifyIsoDate(value)

  if (dateClass === "calendar-date") return

  if (dateClass === "malformed") {
    throw new Error(`invalid ${filterName} date: "${value}". Use YYYY-MM-DD (e.g. 2026-07-03).`)
  }
  throw new Error(
    `${filterName} date "${value}" is not a calendar date. Pass a real date in YYYY-MM-DD format.`,
  )
}

// ── Note filters ───────────────────────────────────────────────

export type NoteFilterSql = {
  conditions: ReadonlyArray<string>
  parameters: ReadonlyArray<unknown>
  /** True when a filter other than folder is set. The file-content legs apply only folder. */
  hasNoteSpecificFilters: boolean
}

/** Each condition refers to the notes table as `n`, so the caller's query must alias it that
 *  way. `parameters` lists the bound values in placeholder order. */
// eslint-disable-next-line complexity -- this function is over the limit; split it before adding a branch
export const buildNoteFilterSql = (filters: Readonly<SearchFilters> | undefined): NoteFilterSql => {
  const conditions: string[] = []
  const parameters: unknown[] = []

  if (filters?.folder) {
    conditions.push("n.path LIKE ? ESCAPE '\\'")
    parameters.push(folderLikePattern(filters.folder))
  }

  // The file-content legs can filter by folder too, so only the conditions added below make a
  // filter note-specific. The folder condition must therefore be pushed before this count.
  const folderConditionCount = conditions.length

  if (filters?.tags) {
    // Each listed tag matches itself or a tag nested under it, in the tags property or the
    // body, as Obsidian's tag: search does.
    for (const tag of filters.tags) {
      const { condition, conditionParams } = noteHasTagCondition({
        predicate: NESTED_TAG_PREDICATE_SQL,
        boundValue: nestedTagLikePattern(tag),
      })
      conditions.push(condition)
      parameters.push(...conditionParams)
    }
  }

  if (filters?.related) {
    for (const relatedNote of filters.related) {
      conditions.push("EXISTS (SELECT 1 FROM json_each(n.related) WHERE value = ?)")
      parameters.push(relatedNote)
    }
  }

  if (filters?.type) {
    conditions.push("n.type = ?")
    parameters.push(filters.type)
  }

  /**
   * - Matching keys through json_each preserves literal dots and brackets.
   * - A list matches any equal member; a scalar must equal the value.
   * - Text "4" never matches number 4 here; searchByProperty also matches
   *   complete finite numeric input strings to numbers.
   * - Numeric JSON values compare as REAL to retain stored JavaScript precision;
   *   other JSON types keep their original value for exact text and checkbox matching.
   */
  if (filters?.properties) {
    for (const [key, value] of Object.entries(filters.properties)) {
      conditions.push(`EXISTS (
        SELECT 1 FROM json_each(n.properties) property
        WHERE property.key = ?
          AND (
            (property.type = 'array'
             AND EXISTS (
               SELECT 1 FROM json_each(property.value) element
               WHERE CASE WHEN element.type IN ('integer', 'real')
                          THEN CAST(element.value AS REAL) ELSE element.value END = ?
             ))
            OR (property.type != 'array'
                AND CASE WHEN property.type IN ('integer', 'real')
                         THEN CAST(property.value AS REAL) ELSE property.value END = ?)
          )
      )`)
      // better-sqlite3 cannot bind a JS boolean, and SQLite's JSON functions
      // read true/false as integers 1/0, so the bound value uses the same.
      const boundValue = typeof value === "boolean" ? Number(value) : value
      // One value per placeholder above: the key, the value a list member must equal, and the
      // value a scalar must equal
      parameters.push(key, boundValue, boundValue)
    }
  }

  // created stores full ISO 8601 re-expressed in the server-local zone at
  // index time; its first 10 chars are the calendar day, compared
  // lexicographically against the YYYY-MM-DD bounds. Notes with NULL created
  // never match — SQL comparison with NULL is never true.
  if (filters?.created) {
    const { on: createdOn, before: createdBefore, after: createdAfter } = filters.created

    if (createdOn !== undefined) {
      assertFilterDate(createdOn, "created.on")
      conditions.push("substr(n.created, 1, 10) = ?")
      parameters.push(createdOn)
    }
    if (createdBefore !== undefined) {
      assertFilterDate(createdBefore, "created.before")
      conditions.push("substr(n.created, 1, 10) < ?")
      parameters.push(createdBefore)
    }
    if (createdAfter !== undefined) {
      assertFilterDate(createdAfter, "created.after")
      conditions.push("substr(n.created, 1, 10) > ?")
      parameters.push(createdAfter)
    }
  }

  // mtime is epoch ms; each YYYY-MM-DD value converts to the epoch-ms window
  // that day covers in the server-local zone. Exclusive at day granularity:
  // before D matches strictly earlier days (mtime < startOf(D)), after D
  // strictly later days (mtime >= startOf(D+1)), on D matches within the day.
  if (filters?.modified) {
    const { on: modifiedOn, before: modifiedBefore, after: modifiedAfter } = filters.modified

    // assertFilterDate checks each bound before dayToEpochMsRange converts it,
    // so a bad bound gets assertFilterDate's message, never the converter's
    if (modifiedOn !== undefined) {
      assertFilterDate(modifiedOn, "modified.on")
      const dayRange = dayToEpochMsRange(modifiedOn)
      conditions.push("n.mtime >= ? AND n.mtime < ?")
      parameters.push(dayRange.startMs, dayRange.endMs)
    }
    if (modifiedBefore !== undefined) {
      assertFilterDate(modifiedBefore, "modified.before")
      conditions.push("n.mtime < ?")
      parameters.push(dayToEpochMsRange(modifiedBefore).startMs)
    }
    if (modifiedAfter !== undefined) {
      assertFilterDate(modifiedAfter, "modified.after")
      conditions.push("n.mtime >= ?")
      parameters.push(dayToEpochMsRange(modifiedAfter).endMs)
    }
  }

  return {
    conditions,
    parameters,
    hasNoteSpecificFilters: conditions.length > folderConditionCount,
  }
}

// ── Full-text search ───────────────────────────────────────────

export const fullTextSearch = (
  context: SearchQueryContext,
  params: {
    query: string
    filters?: SearchFilters | undefined
    limit?: number | undefined
    snippet_tokens?: number | undefined
    include_leading_callout?: boolean | undefined
  },
  logger: Logger,
): SearchResult[] => {
  const sanitizedQuery = sanitizeFtsQuery(params.query)
  const noteFilterSql = buildNoteFilterSql(params.filters)
  const conditions = ["notes_fts MATCH ?", ...noteFilterSql.conditions]

  const limit = Math.max(0, Math.floor(params.limit ?? 20))
  const snippetTokens = params.snippet_tokens ?? 30
  // Opt-in: the leading callout is omitted by default to keep this hot-path
  // result lean; callers triaging which note to open can request it.
  const includeLeadingCallout = params.include_leading_callout ?? false

  // The name check reads the raw query, because sanitizing it for MATCH
  // rewrites its punctuation and quoting. A query with no name text sanitizes
  // to a MATCH that finds nothing, so no row is checked against it.
  const nameLookupText = toNameLookupText(params.query)

  // Positional parameters bind in the order they appear in the SQL text: the
  // name text in the SELECT list, then the WHERE clause's, then LIMIT.
  const queryParams = [nameLookupText, sanitizedQuery, ...noteFilterSql.parameters, limit]

  // Exact-name matches sort first, then FTS5's rank orders the rest. The path
  // tie-break keeps equal-rank rows in the same order across index rebuilds;
  // without it they arrive in insertion order, which follows the directory
  // listing.
  //
  // n.title is the note's title alone, while notes_fts.title also holds its
  // aliases. snippet() takes its column by index, and 2 is the content column.
  //
  // snippetTokens is interpolated as a coerced number rather than bound, so
  // queryParams lists every bound parameter.
  const sql = `
    SELECT n.path, n.title,
           snippet(notes_fts, 2, '', '', '...', ${Number(snippetTokens)}) as snippet,
           ${EXACT_NAME_MATCH_SQL} as is_exact_name,
           rank * -1 as rank_score,
           n.tags, n.body_tags, n.folder, n.type, n.created, n.mtime,
           n.bytes${includeLeadingCallout ? ", n.leading_callout" : ""}
    FROM notes_fts
    JOIN notes n ON n.path = notes_fts.path
    WHERE ${conditions.join(" AND ")}
    ORDER BY is_exact_name DESC, rank, n.path
    LIMIT ?
  `

  // sanitizeFtsQuery leaves no search text that FTS5 rejects, so an error from
  // this query comes from the index or the filters. The error propagates through
  // hybridSearch to the tool's response, because an empty page would report
  // it as "no match".
  const rows = context.db
    .prepare<
      unknown[],
      Pick<
        NoteRow,
        "path" | "title" | "tags" | "body_tags" | "folder" | "type" | "created" | "mtime" | "bytes"
      > & {
        snippet: string
        is_exact_name: number
        rank_score: number
        leading_callout?: string | null
      }
    >(sql)
    .all(...queryParams)

  // An exact-name match adds the best negated rank among the returned rows
  // to its own. FTS5 keeps every rank below zero, so an exact-name match
  // outscores every other returned row, and the scores descend in the order
  // the query sorted the rows, so a higher score still means a more relevant
  // result.
  const bestRankScore = rows.reduce(
    // Spreading the rows into Math.max overflows the call stack past about
    // 100,000 rows.
    (bestScore, row) => Math.max(bestScore, row.rank_score),
    -Infinity,
  )

  const results: SearchResult[] = rows.map((row) => {
    const score = row.is_exact_name ? row.rank_score + bestRankScore : row.rank_score

    return noteRowToSearchResult({
      row,
      snippet: row.snippet,
      // The result contract caps scores at four significant digits; SQL ranks
      // at full precision, so returned scores can tie without reordering hits
      score: Number(score.toPrecision(4)),
      includeLeadingCallout,
    })
  })
  logger.info("full text search", {
    query: params.query,
    resultCount: results.length,
  })
  return results
}

// ── Memory recall ──────────────────────────────────────────────

/** The vector leg keeps this many candidates per recall.
 *  - An entry outside a topic's 100 nearest that shares no query word is effectively
 *    unrelated, and the cross-encoder cannot rescue an entry it never scores.
 *  - memoryVectorSearch fetches twice this many, which sqlite-vec scans in about 1ms at
 *    memory-layer scale. */
const MEMORY_VECTOR_CANDIDATE_LIMIT = 100

/** Latency safety valve on the cross-encoder pass (~10ms/pair, so ~1–2s at
 *  the cap). Lexical hits are never the ones cut — only the lowest-fused
 *  vector-only candidates fall off. */
const MEMORY_RERANK_CANDIDATE_LIMIT = 120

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

/** Relative margin: keep an entry scoring at least this fraction of the
 *  best non-ftsHit probability. 0.1 (10%) tracks the empirical cluster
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

/** One recall candidate: the hydrated row, how it was found, and its scores.
 *  ftsHit entries survive every cut — a lexical match on a short entry is
 *  near-proof of relevance (the cross-encoder can't know a distinctive term
 *  like a project name is what the query is about). */
type MemoryRecallCandidate = {
  row: MemoryEntryRow
  /** True when this candidate came from the strict all-terms AND query;
   *  false for any-term rescue hits that bypass relevance cuts. */
  ftsHit: boolean
  fusedScore: number
  distance: number | undefined
}

/** KNN over memory-entry vectors. Any failure (model load, embed error)
 *  returns [] so recall degrades to its lexical leg instead of failing the
 *  call. */
const memoryVectorSearch = async (
  memory: NonNullable<SearchQueryContext["memory"]>,
  params: { query: string; file?: string | undefined },
  logger: Logger,
): Promise<MemoryEntryVectorHitRow[]> => {
  const selectedKnnStmt = params.file === undefined ? memory.knnStmt : memory.knnInFileStmt
  const fileBindings = params.file === undefined ? [] : [params.file]

  if (!memory.embedder || !selectedKnnStmt) return []
  try {
    const queryEmbedding = await memory.embedder.embedQuery(params.query)
    const queryEmbeddingBuffer = Buffer.from(
      queryEmbedding.buffer,
      queryEmbedding.byteOffset,
      queryEmbedding.byteLength,
    )
    // sqlite-vec picks its k rows before ORDER BY sorts them. With k at twice the limit, ties at
    // the slice below sort by (file, entry_index). A tie that runs past row k keeps scan order.
    const overFetchedK = MEMORY_VECTOR_CANDIDATE_LIMIT * 2
    const overFetchedRows = selectedKnnStmt.all(queryEmbeddingBuffer, overFetchedK, ...fileBindings)
    return overFetchedRows.slice(0, MEMORY_VECTOR_CANDIDATE_LIMIT)
  } catch (error) {
    logger.warn("memory vector search failed, falling back to lexical-only", {
      error: describeError(error),
    })
    return []
  }
}

/** Relaxed lexical leg for the zero-result exits: any-term (OR) FTS over the
 *  entry index, bm25-ordered best-first. Rescue rows carry ftsHit: false — an
 *  any-term hit on a ubiquitous token ("on") is not an anchor and never earns
 *  the always-survive guarantee; these candidates bypass the relevance cuts
 *  only because they are the last resort before an empty result. */
const anyTermLexicalCandidates = (
  memory: NonNullable<SearchQueryContext["memory"]>,
  query: string,
  matchesFileFilter: (row: MemoryEntryRow) => boolean,
): MemoryRecallCandidate[] =>
  memory.ftsSearchStmt
    .all(sanitizeFtsQueryAnyTerm(query))
    .filter(matchesFileFilter)
    .map((row, bm25Position) => ({
      row,
      ftsHit: false,
      // The rescue path sorts by fusedScore, highest first, so the negated
      // position keeps the bm25 order.
      fusedScore: -bm25Position,
      distance: undefined,
    }))

/** Attempts cross-encoder reranking of memory recall candidates. Returns the
 *  kept candidates and a relevance scorer, or null on failure — the caller
 *  falls back to the distance-margin cut. Logs adaptive floor diagnostics
 *  (bestProbability, effectiveFloor) so the caller doesn't need them. */
const tryRerankMemoryCandidates = async (
  reranker: Reranker,
  query: string,
  candidates: readonly MemoryRecallCandidate[],
  logger: Logger,
): Promise<{
  kept: MemoryRecallCandidate[]
  relevance: (candidate: MemoryRecallCandidate) => number
} | null> => {
  try {
    const rerankScores = await reranker.rerankPairs(
      query,
      candidates.map((candidate) => memoryEntryModelText(candidate.row)),
    )
    // Convert raw reranker scores to probabilities (0–1) via sigmoid —
    // raw scores are unbounded (-10 to +10 typical); sigmoid maps them to
    // a 0–1 scale where the adaptive floor comparisons work.
    const probabilityByEntryId = new Map<number, number>(
      candidates.flatMap((candidate, candidateIndex) => {
        const score = rerankScores[candidateIndex]
        return score === undefined ? [] : [[candidate.row.id, sigmoid(score)] as const]
      }),
    )

    // Missing probability (a scores/candidates length mismatch that cannot
    // normally happen) sorts as least relevant, not as an error.
    const getRerankProbability = (candidate: MemoryRecallCandidate): number => {
      return probabilityByEntryId.get(candidate.row.id) ?? 0
    }

    // Adaptive floor: FTS hits always survive (lexical match = strong
    // evidence), so the floor only governs vector-only candidates. Find
    // the best score among those, then scale it down — entries scoring at
    // least 10% of the best are relevant enough to keep. Clamp the result
    // between 0.001 (block noise) and 0.05 (don't exceed what already
    // works for strong queries).
    const vectorOnlyCandidates = candidates.filter((candidate) => !candidate.ftsHit)
    // memoryRecall keeps at most MEMORY_RERANK_CANDIDATE_LIMIT vector-only
    // candidates, so spreading them into Math.max stays far below the stack limit.
    const bestProbability =
      vectorOnlyCandidates.length > 0
        ? Math.max(...vectorOnlyCandidates.map(getRerankProbability))
        : MEMORY_RECALL_MAX_FLOOR
    const scaledFloor = bestProbability * MEMORY_RECALL_RELATIVE_RATIO
    const effectiveFloor = Math.min(
      MEMORY_RECALL_MAX_FLOOR,
      Math.max(MEMORY_RECALL_SANITY_FLOOR, scaledFloor),
    )

    const kept = candidates.filter(
      (candidate) => candidate.ftsHit || getRerankProbability(candidate) >= effectiveFloor,
    )

    logger.info("memory recall rerank", { bestProbability, effectiveFloor })

    return { kept, relevance: getRerankProbability }
  } catch (error) {
    logger.warn("memory recall rerank failed, using distance margin", {
      error: describeError(error),
    })
    return null
  }
}

/** Ascending chronological order for the final evidence set: lexicographic
 *  ISO date (chronological for YYYY-MM-DD), then file and document position
 *  for same-date determinism — same-date entries have no knowable order. */
const compareMemoryEntriesChronologically = (a: MemoryEntryRow, b: MemoryEntryRow): number =>
  compareByUtf8Bytes(a.entry_date, b.entry_date) ||
  compareByUtf8Bytes(a.file, b.file) ||
  a.entry_index - b.entry_index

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
 *  cutting newest destroys current state, and both do it invisibly. */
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
 * Pipeline: lexical (FTS5) + vector (KNN) → RRF fusion → rerank or
 * distance-margin cut → chronological output. Lexical hits always survive
 * the cut. Truncation drops the least relevant entries, never a date end.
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

  // The vector query already searches only the requested file, so only the lexical
  // rows below need matchesFileFilter.
  const vectorRows = await memoryVectorSearch(memory, params, logger)

  // Lexical leg: ALL matches, no limit — implicit AND keeps multi-word
  // queries tight, and a lexical hit on a short entry is strong evidence.
  // Read after the vector leg's await so both legs observe one index state —
  // a write landing during the embed would otherwise give the same entry two
  // fusion keys (its entry_index shifts) and it would be returned twice.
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

  // No vectors available — keep every lexical match, FTS-rank ordered. When
  // the all-terms leg is empty, degrade to any-term matching before returning
  // empty. (A single-token query re-runs identically and still finds nothing
  // — one redundant FTS query on an already-empty path.)
  if (vectorRows.length === 0) {
    const allTermsCandidates = ftsRows.map((row, ftsRank) => ({
      row,
      ftsHit: true,
      fusedScore: -ftsRank,
      distance: undefined,
    }))
    const lexicalCandidates =
      allTermsCandidates.length > 0
        ? allTermsCandidates
        : anyTermLexicalCandidates(memory, params.query, matchesFileFilter)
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

  /**
   * - Lexical hits consume rerank slots because their scores select the final
   *   limit-capped entries, even though they bypass relevance rejection.
   * - Once the window fills, omit only lower-fused vector-only candidates;
   *   dropping lexical hits would lose matches on distinctive names.
   */
  const candidates: MemoryRecallCandidate[] = []
  for (const { identifier: entryKey, score } of fusedScores) {
    const row = rowsByKey.get(entryKey)

    if (!row) continue
    const ftsHit = ftsKeys.has(entryKey)

    if (!ftsHit && candidates.length >= MEMORY_RERANK_CANDIDATE_LIMIT) continue
    candidates.push({
      row,
      ftsHit,
      fusedScore: score,
      distance: distancesByKey.get(entryKey),
    })
  }

  // Primary cut: cross-encoder relevance floor (keeps drifted-vocabulary
  // arc origins that cosine distance would lose).
  const rerankOutcome = context.reranker
    ? await tryRerankMemoryCandidates(context.reranker, params.query, candidates, logger)
    : null

  if (rerankOutcome) {
    // Zero-anchor hole: an empty keep-set implies the all-terms lexical leg
    // was empty (a lexical hit always survives the cut) and the cross-encoder
    // rejected every vector candidate — typical of meta-phrased queries
    // ("opinions on testing"). Degrade to any-term keyword matching rather
    // than returning nothing; an empty rescue keeps today's exact empty shape.
    const rescueCandidates =
      rerankOutcome.kept.length === 0
        ? anyTermLexicalCandidates(memory, params.query, matchesFileFilter)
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
  const keepableDistance = Math.min(...distancesByKey.values()) + MEMORY_RECALL_DISTANCE_MARGIN
  const marginCutCandidates = candidates.filter((candidate) => {
    return (
      candidate.ftsHit ||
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

// ── Discovery queries ──────────────────────────────────────────

/** Finds notes with a tag in the tags property or the body, ignoring letter
 *  case. Unless `exact` is set, a tag nested under it matches too (`project`
 *  matches `project/a`, not `projects`). */
export const searchByTag = (
  context: SearchQueryContext,
  params: {
    tag: string
    exact?: boolean | undefined
    limit?: number | undefined
  },
  logger: Logger,
): NoteMetadata[] => {
  const limit = Math.max(0, Math.floor(params.limit ?? 20))

  const tagMatch = params.exact
    ? { predicate: "fold_tag(value) = ?", boundValue: normalizeTagQuery(params.tag) }
    : { predicate: NESTED_TAG_PREDICATE_SQL, boundValue: nestedTagLikePattern(params.tag) }
  const { condition, conditionParams } = noteHasTagCondition(tagMatch)

  const sql = `
    SELECT ${NOTE_METADATA_COLUMNS_SQL}
    FROM notes n
    WHERE ${condition}
    ORDER BY mtime DESC, path
    LIMIT ?
  `

  const rows = context.db.prepare<unknown[], NoteRow>(sql).all(...conditionParams, limit)
  const results = rows.map(rowToMetadata)
  logger.info("search by tag", {
    tag: params.tag,
    resultCount: results.length,
  })
  return results
}

/** Lists notes in a folder, optionally including subfolders. */
export const searchByFolder = (
  context: SearchQueryContext,
  params: {
    folder: string
    recursive?: boolean | undefined
    limit?: number | undefined
  },
  logger: Logger,
): NoteMetadata[] => {
  const recursive = params.recursive ?? true
  const limit = Math.max(0, Math.floor(params.limit ?? 20))

  const folderPathPattern = folderLikePattern(params.folder)

  /** LIKE's % crosses slashes, so nonrecursive browsing must exclude a second
   * slash after the folder prefix to keep subfolder notes out. */
  const condition = recursive
    ? "path LIKE ? ESCAPE '\\'"
    : "path LIKE ? ESCAPE '\\' AND path NOT LIKE ? ESCAPE '\\'"

  const queryParams: unknown[] = recursive
    ? [folderPathPattern, limit]
    : [folderPathPattern, `${folderPathPattern}/%`, limit]

  const sql = `
    SELECT ${NOTE_METADATA_COLUMNS_SQL}
    FROM notes
    WHERE ${condition}
    ORDER BY mtime DESC, path
    LIMIT ?
  `

  const rows = context.db.prepare<unknown[], NoteRow>(sql).all(...queryParams)
  const results = rows.map(rowToMetadata)
  logger.info("search by folder", {
    folder: params.folder,
    resultCount: results.length,
  })
  return results
}

// ── Task listing ───────────────────────────────────────────────

/** Date cascade priority — when the primary sort date is NULL, fall through
 *  to the next most-actionable date so dateless tasks still sort meaningfully
 *  instead of landing in arbitrary file-path order. Each date key cascades
 *  through the remaining columns in urgency order (due → scheduled → start →
 *  created), then note mtime as a final recency tiebreaker before file
 *  position. `done` is a terminal-state date that doesn't cascade — it
 *  stands alone with an mtime tiebreaker. */
const DATE_CASCADE: Record<string, readonly string[]> = {
  due: ["scheduled", "start", "created"],
  scheduled: ["due", "start", "created"],
  start: ["due", "scheduled", "created"],
  created: ["due", "scheduled", "start"],
}

/** Sort keys that default to descending — "most recent first" is the natural
 *  view for "what did I start/create/finish lately?". The remaining keys
 *  ("due", "scheduled") default ascending — soonest deadline first (overdue
 *  triage). "priority" also defaults ascending (highest priority first). */
const DESCENDING_BY_DEFAULT: ReadonlySet<string> = new Set([
  "start",
  "created",
  "done",
  "note_mtime",
])

const toSqlDirection = (direction: "asc" | "desc" | undefined): "ASC" | "DESC" | undefined => {
  if (direction === undefined) return undefined
  return direction === "desc" ? "DESC" : "ASC"
}

/** Date sorts put NULLs last and cascade through related task dates.
 *  - An explicit direction applies to every task-date column.
 *  - Without one, each task-date column uses its natural default.
 *  - Note mtime stays descending as the final recency tiebreaker. */
const buildDateOrderBy = (
  column: string,
  explicitDirection: "ASC" | "DESC" | undefined,
): string => {
  const directionFor = (dateColumn: string): "ASC" | "DESC" => {
    return explicitDirection ?? (DESCENDING_BY_DEFAULT.has(dateColumn) ? "DESC" : "ASC")
  }

  const cascade = DATE_CASCADE[column]
  const primary = `t.${column} IS NULL, t.${column} ${directionFor(column)}`

  if (cascade === undefined) {
    return `${primary}, n.mtime DESC`
  }
  const fallbacks = cascade
    .map((dateColumn) => `t.${dateColumn} IS NULL, t.${dateColumn} ${directionFor(dateColumn)}`)
    .join(", ")
  return `${primary}, ${fallbacks}, n.mtime DESC`
}

/** ORDER BY fragment per sort key. Values are trusted SQL assembled from the
 *  whitelisted TaskSortKey union — never raw user input. Date keys cascade
 *  through related date columns so dateless tasks sort by the next available
 *  date rather than falling to arbitrary file-path order; when direction is
 *  omitted each cascade column uses its own default so the primary field's
 *  direction doesn't bleed into unrelated fallbacks. Priority maps levels
 *  to the plugin's numeric order (highest=0 … lowest=5, none=3 between medium
 *  and low, the ELSE arm since none is stored as NULL). Position sorts by file
 *  path then line number — the natural order for Kanban boards. */
const TASK_ORDER_BY: Record<
  TaskSortKey,
  (explicitDirection: "ASC" | "DESC" | undefined) => string
> = {
  due: (direction) => buildDateOrderBy("due", direction),
  scheduled: (direction) => buildDateOrderBy("scheduled", direction),
  start: (direction) => buildDateOrderBy("start", direction),
  created: (direction) => buildDateOrderBy("created", direction),
  done: (direction) => buildDateOrderBy("done", direction),
  priority: (direction) =>
    `CASE t.priority WHEN 'highest' THEN 0 WHEN 'high' THEN 1 WHEN 'medium' THEN 2 WHEN 'low' THEN 4 WHEN 'lowest' THEN 5 ELSE 3 END ${direction ?? "ASC"}`,
  note_mtime: (direction) => `n.mtime ${direction ?? "DESC"}`,
  position: (direction) => {
    const sortDirection = direction ?? "ASC"
    return `n.path ${sortDirection}, t.line ${sortDirection}`
  },
}

/** Lists indexed tasks with structured filters and sorting. All filters
 *  AND-combine; the default view is actionable work (not_done = todo +
 *  in_progress), sorted overdue-first (due ascending, dateless last).
 *  Returns the total match count alongside the limited page so callers can
 *  tell "50 of 338" from "all 50". */
export const listTasks = (
  context: SearchQueryContext,
  params: {
    status?: TaskStatusFilter | TaskStatusFilter[] | undefined
    due?: DateFilter | undefined
    scheduled?: DateFilter | undefined
    start?: DateFilter | undefined
    done?: DateFilter | undefined
    created?: DateFilter | undefined
    cancelled?: DateFilter | undefined
    priority?: TaskPriorityFilter[] | undefined
    folder?: string | undefined
    tag?: string | undefined
    heading?: string | string[] | undefined
    path?: string | undefined
    topLevelOnly?: boolean | undefined
    limit?: number | undefined
    sortBy?: TaskSortKey | undefined
    sortDirection?: "asc" | "desc" | undefined
  },
  logger: Logger,
  // eslint-disable-next-line complexity -- this function is over the limit; split it before adding a branch
): ListTasksResult => {
  const conditions: string[] = []
  const queryParams: unknown[] = []

  // Normalize status to concrete DB values (todo/in_progress/done/cancelled),
  // expanding virtual values: not_done → todo + in_progress, all → skip the filter.
  const statusInput = params.status ?? "not_done"
  const statusValues = Array.isArray(statusInput) ? statusInput : [statusInput]
  const CONCRETE_STATUSES = ["todo", "in_progress", "done", "cancelled"] as const
  // Expand virtual values to concrete DB statuses, then deduplicate so
  // ["not_done", "todo"] doesn't double-bind "todo" in the IN clause.
  const statusValuesWithExpansions = statusValues.flatMap((value) => {
    if (value === "all") return [...CONCRETE_STATUSES]
    if (value === "not_done") return ["todo", "in_progress"] as const
    return [value]
  })
  const expandedStatusValues = [...new Set(statusValuesWithExpansions)]
  const coversAllStatuses = CONCRETE_STATUSES.every((status) =>
    expandedStatusValues.includes(status),
  )
  const needsStatusFilter = expandedStatusValues.length > 0 && !coversAllStatuses

  if (needsStatusFilter) {
    conditions.push(`t.status IN (${expandedStatusValues.map(() => "?").join(", ")})`)
    queryParams.push(...expandedStatusValues)
  }

  // A date filter only ever matches tasks that HAVE that date — SQL comparison
  // with NULL is never true, so undated tasks drop out automatically.
  const dateFilters: ReadonlyArray<{
    column: "due" | "scheduled" | "start" | "done" | "created" | "cancelled"
    filter: DateFilter | undefined
  }> = [
    { column: "due", filter: params.due },
    { column: "scheduled", filter: params.scheduled },
    { column: "start", filter: params.start },
    { column: "done", filter: params.done },
    { column: "created", filter: params.created },
    { column: "cancelled", filter: params.cancelled },
  ]

  // column does two jobs:
  // - names the SQL column, safe to interpolate because its type allows only
  //   the six names above
  // - names the filter in error messages, which vault_list_tasks' Errors
  //   section quotes ("invalid due.before date: …")
  for (const { column, filter } of dateFilters) {
    if (!filter) continue

    if (filter.on !== undefined) {
      assertFilterDate(filter.on, `${column}.on`)
      conditions.push(`t.${column} = ?`)
      queryParams.push(filter.on)
    }
    if (filter.before !== undefined) {
      assertFilterDate(filter.before, `${column}.before`)
      conditions.push(`t.${column} < ?`)
      queryParams.push(filter.before)
    }
    if (filter.after !== undefined) {
      assertFilterDate(filter.after, `${column}.after`)
      conditions.push(`t.${column} > ?`)
      queryParams.push(filter.after)
    }
  }

  if (params.priority !== undefined && params.priority.length > 0) {
    // Priority values OR-combine (a task has exactly one level); "none"
    // selects tasks with no priority signifier, stored as NULL.
    const namedLevels = params.priority.filter((level) => level !== "none")
    const priorityClauses: string[] = []

    if (namedLevels.length > 0) {
      priorityClauses.push(`t.priority IN (${namedLevels.map(() => "?").join(", ")})`)
      queryParams.push(...namedLevels)
    }
    if (params.priority.includes("none")) {
      priorityClauses.push("t.priority IS NULL")
    }
    conditions.push(`(${priorityClauses.join(" OR ")})`)
  }

  if (params.folder !== undefined) {
    conditions.push("t.note_path LIKE ? ESCAPE '\\'")
    queryParams.push(folderLikePattern(params.folder))
  }

  if (params.tag !== undefined) {
    // Same nested-tag semantics as searchByTag without `exact`: "project"
    // matches the stored task tags project and project/vault-cortex (kept
    // without "#"), in any letter case.
    conditions.push(`EXISTS (SELECT 1 FROM json_each(t.tags) WHERE ${NESTED_TAG_PREDICATE_SQL})`)
    queryParams.push(nestedTagLikePattern(params.tag))
  }

  if (params.heading !== undefined) {
    const headings = Array.isArray(params.heading) ? params.heading : [params.heading]

    if (headings.length > 0) {
      conditions.push(`t.heading IN (${headings.map(() => "?").join(", ")})`)
      queryParams.push(...headings)
    }
  }

  if (params.path !== undefined) {
    assertPathHasExtension(params.path, ".md")
    conditions.push("t.note_path = ?")
    queryParams.push(params.path)
  }

  if (params.topLevelOnly) {
    conditions.push("t.depth = 0")
  }

  const whereClause = conditions.length > 0 ? `WHERE ${conditions.join(" AND ")}` : ""

  const sortBy = params.sortBy ?? "due"
  const explicitDirection = toSqlDirection(params.sortDirection)
  const orderBy = TASK_ORDER_BY[sortBy](explicitDirection)

  // Math.floor: SQLite rejects a non-integer LIMIT binding with a cryptic
  // "datatype mismatch" error, so a fractional limit is floored instead.
  const limit = Math.max(0, Math.floor(params.limit ?? 50))

  const countRow = context.db
    .prepare<unknown[], { total: number }>(
      `SELECT COUNT(*) as total FROM tasks t JOIN notes n ON n.path = t.note_path ${whereClause}`,
    )
    .get(...queryParams)

  // An aggregate query with no GROUP BY returns exactly one row, even over an
  // empty table.
  if (!countRow) throw new Error("task count query returned no row")
  const { total } = countRow

  // Kanban detection: notes with kanban-plugin in frontmatter are Kanban boards,
  // so their tasks need lane moves (not checkbox toggles) to complete.
  // The children join aggregates each task's DIRECT children over the whole
  // tasks table — deliberately outside the WHERE, so a card's checklist
  // progress is unaffected by the query's filters. The group key
  // (note_path, parent_line) is unique per parent, so the join never
  // multiplies rows.
  const sql = `
    SELECT t.note_path, t.line, t.status_char, t.status, t.description,
           t.created, t.scheduled, t.start, t.due, t.done, t.cancelled,
           t.priority, t.recurrence, t.on_completion, t.task_id, t.depends_on,
           t.tags, t.block_id, t.heading, t.folder,
           t.depth, t.parent_line, t.parent_block_id,
           COALESCE(children.subtask_done, 0) AS subtask_done,
           COALESCE(children.subtask_total, 0) AS subtask_total,
           CASE WHEN json_extract(n.properties, '$.kanban-plugin') IS NOT NULL
                THEN 1 ELSE 0 END AS is_kanban_task,
           n.kanban_done_lanes
    FROM tasks t
    JOIN notes n ON n.path = t.note_path
    LEFT JOIN (
      SELECT note_path, parent_line,
             SUM(status = 'done') AS subtask_done,
             COUNT(*) AS subtask_total
      FROM tasks
      WHERE parent_line IS NOT NULL
      GROUP BY note_path, parent_line
    ) children ON children.note_path = t.note_path
               AND children.parent_line = t.line
    ${whereClause}
    ORDER BY ${orderBy}, t.note_path ASC, t.line ASC
    LIMIT ?
  `
  const rows = context.db.prepare<unknown[], TaskRow>(sql).all(...queryParams, limit)
  const taskEntries = rows.map(rowToTaskEntry)

  logger.info("list tasks", {
    status: statusInput,
    sortBy,
    resultCount: taskEntries.length,
    total,
  })
  return { total, tasks: taskEntries }
}

/** Returns all tags in the vault, from the tags property and from note bodies,
 *  with their note counts, spellings that differ only in letter case merged
 *  under the most-used spelling. */
export const listAllTags = (
  context: SearchQueryContext,
  _params: Record<string, never>,
  logger: Logger,
): TagCount[] => {
  // fold_tag below rejects a stored tag that reaches it as a number or null,
  // but json_each hands it text from a damaged column too, such as an object's
  // string values or a nested list's JSON, and those would be listed as tags.
  // Each column goes through the row parser first, which throws the
  // IndexIntegrityError every tool that reads tags back throws for it.
  const tagColumnsStmt = context.db.prepare<[], Pick<NoteRow, "tags" | "body_tags">>(
    "SELECT tags, body_tags FROM notes",
  )
  for (const tagColumns of tagColumnsStmt.iterate()) {
    parseStringArray(tagColumns.tags)
    parseStringArray(tagColumns.body_tags)
  }

  // Every tag occurrence, property and body alike, is one row. Spellings that
  // fold to the same lowercase tag form one group:
  // - the group's count is the number of distinct notes carrying any of its
  //   spellings in either place, so a note tagged both `Project` and `#project`
  //   counts once;
  // - the spelling shown is the one with the most occurrences, a repeat within
  //   one note counting again, which is Obsidian's Tags view rule;
  // - a tie goes to the spelling first in SQLite's default BINARY collation
  //   (byte order).
  // `notes.path` is qualified because json_each has a `path` column of its own.
  const sql = `
    WITH occurrence AS (
      SELECT notes.path AS note_path, value AS tag FROM notes, json_each(notes.tags)
      UNION ALL
      SELECT notes.path AS note_path, value AS tag FROM notes, json_each(notes.body_tags)
    ),
    spelling AS (
      SELECT fold_tag(tag) AS folded, tag, COUNT(*) AS occurrences
      FROM occurrence
      GROUP BY folded, tag
    ),
    folded_count AS (
      SELECT fold_tag(tag) AS folded, COUNT(DISTINCT note_path) AS count
      FROM occurrence
      GROUP BY folded
    ),
    ranked AS (
      SELECT spelling.folded, spelling.tag,
             ROW_NUMBER() OVER (PARTITION BY spelling.folded ORDER BY spelling.occurrences DESC, spelling.tag) AS rank
      FROM spelling
    )
    SELECT ranked.tag AS tag, folded_count.count AS count
    FROM ranked JOIN folded_count ON folded_count.folded = ranked.folded
    WHERE ranked.rank = 1
    ORDER BY count DESC, tag
  `
  const results = context.db.prepare<unknown[], TagCount>(sql).all()
  logger.info("listed all tags", { count: results.length })
  return results
}

/** Returns recently modified or created notes, sorted by chosen timestamp. */
export const recentNotes = (
  context: SearchQueryContext,
  params: {
    sort_by?: "created" | "modified" | undefined
    limit?: number | undefined
  },
  logger: Logger,
): NoteMetadata[] => {
  const sortBy = params.sort_by ?? "modified"
  const limit = Math.max(0, Math.floor(params.limit ?? 20))

  // "created IS NULL" sorts NULLs last in a DESC ordering (SQLite evaluates 0/1)
  const orderClause =
    sortBy === "created"
      ? "ORDER BY created IS NULL, created DESC, path"
      : "ORDER BY mtime DESC, path" // SQL column is still `mtime`

  const sql = `
    SELECT ${NOTE_METADATA_COLUMNS_SQL}
    FROM notes
    ${orderClause}
    LIMIT ?
  `

  const rows = context.db.prepare<unknown[], NoteRow>(sql).all(limit)
  const results = rows.map(rowToMetadata)
  logger.info("recent notes", { sortBy, resultCount: results.length })
  return results
}

// ── Property queries ───────────────────────────────────────────
//
// Every query below matches the property key as data, through
// json_each(n.properties) WHERE key = @key, and never splices it into a
// JSON path. In a path, "." and "[" are syntax, so a key like "a.b" would
// descend into a nested object that does not exist and read as missing.
// A key therefore names exactly one top-level property; nested YAML is one
// property whose value is an object, as in Obsidian's Properties view.
// json_each exposes key, value and type columns per property; property.type
// is the JSON type ("array", "text", "integer", ...), not a notes column.

/**
 * - Scalar wrapping lets json_each count scalars and list members uniformly.
 * - Grouping displayed text before LIMIT combines numeric and text occurrences.
 * - Folder filters use n.path because the JSON tables also expose path.
 */
const propertyValueCountsSql = (folderCondition: string): string => {
  return `
    SELECT property_value_text(element.value) AS value, COUNT(*) as count
    FROM notes n, json_each(n.properties) property, json_each(
      CASE property.type
        WHEN 'array' THEN property.value
        ELSE json_array(property.value)
      END
    ) element
    WHERE property.key = @key
    ${folderCondition}
    -- typeof filters on SQL storage class: excludes nulls (typeof 'null');
    -- nested objects/arrays pass through as typeof 'text'
    AND typeof(element.value) IN ('text', 'integer', 'real')
    GROUP BY property_value_text(element.value)
    ORDER BY count DESC, property_value_text(element.value)
`
}

/** Returns all frontmatter property keys with note counts and top 3 sample
 *  values. Sample ranking counts value occurrences: a value listed twice in
 *  one note's array counts twice. */
export const listPropertyKeys = (
  context: SearchQueryContext,
  params: { folder?: string | undefined },
  logger: Logger,
): PropertyKeyInfo[] => {
  const escapedFolder = params.folder
    ? escapeLikeWildcards(stripTrailingSlashes(params.folder))
    : null
  const folderCondition = escapedFolder ? "WHERE n.path LIKE @folder || '/%' ESCAPE '\\'" : ""

  const keySql = `
    SELECT property.key, COUNT(DISTINCT n.path) as count
    FROM notes n, json_each(n.properties) property
    ${folderCondition}
    GROUP BY property.key
    ORDER BY count DESC, property.key
  `
  const keySqlParams: Record<string, string> = escapedFolder ? { folder: escapedFolder } : {}
  const keyRows = context.db
    .prepare<Record<string, unknown>, { key: string; count: number }>(keySql)
    .all(keySqlParams)

  const sampleFolderCondition = escapedFolder ? "AND n.path LIKE @folder || '/%' ESCAPE '\\'" : ""

  // For each key, fetch the 3 most common values as samples: the same walk
  // over every note's properties that keySql makes, at comparable cost.
  const sampleSql = `${propertyValueCountsSql(sampleFolderCondition)} LIMIT 3`
  const sampleStmt = context.db.prepare<Record<string, unknown>, { value: string }>(sampleSql)

  const results: PropertyKeyInfo[] = keyRows.map((keyRow) => {
    const sqlParams: Record<string, string> = escapedFolder
      ? { key: keyRow.key, folder: escapedFolder }
      : { key: keyRow.key }
    const sampleRows = sampleStmt.all(sqlParams)
    return {
      key: keyRow.key,
      count: keyRow.count,
      sample_values: sampleRows.map((sampleRow) => sampleRow.value),
    }
  })

  logger.info("listed property keys", { count: results.length })
  return results
}

/** Returns distinct values for a given property key with occurrence counts:
 *  array elements count individually, so a value listed twice in one note's
 *  array counts twice and the counts can exceed the note count. */
export const listPropertyValues = (
  context: SearchQueryContext,
  params: {
    key: string
    folder?: string | undefined
    limit?: number | undefined
  },
  logger: Logger,
): PropertyValueCount[] => {
  const limit = Math.max(0, Math.floor(params.limit ?? 50))
  const escapedFolder = params.folder
    ? escapeLikeWildcards(stripTrailingSlashes(params.folder))
    : null
  const folderCondition = escapedFolder ? "AND n.path LIKE @folder || '/%' ESCAPE '\\'" : ""

  const sql = `${propertyValueCountsSql(folderCondition)} LIMIT @limit`

  const sqlParams: Record<string, unknown> = { key: params.key, limit }

  if (escapedFolder) sqlParams.folder = escapedFolder

  const rows = context.db
    .prepare<Record<string, unknown>, { value: string; count: number }>(sql)
    .all(sqlParams)
  const results = rows.map((row) => ({
    value: row.value,
    count: row.count,
  }))
  logger.info("listed property values", {
    key: params.key,
    count: results.length,
  })
  return results
}

const parseFinitePropertyNumber = (value: string): number | null => {
  /** A whole YAML 1.2 core int or float: optional sign, digits with an optional fraction and exponent, or 0x hex / 0o octal.
   * https://yaml.org/spec/1.2.2/#1032-tag-resolution */
  const propertyNumberLiteral =
    /^(?:[-+]?(?:[0-9]+(?:\.[0-9]*)?|\.[0-9]+)(?:[eE][-+]?[0-9]+)?|0x[0-9a-fA-F]+|0o[0-7]+)$/

  if (!propertyNumberLiteral.test(value)) return null

  const numericValue = Number(value)

  return Number.isFinite(numericValue) ? numericValue : null
}

/** Finds notes where a frontmatter property matches a value: text exactly,
 * and a value written as a YAML core number also matches stored numbers equal to it. */
export const searchByProperty = (
  context: SearchQueryContext,
  params: {
    key: string
    value: string
    folder?: string | undefined
    limit?: number | undefined
  },
  logger: Logger,
): NoteMetadata[] => {
  const limit = Math.max(0, Math.floor(params.limit ?? 20))
  const escapedFolder = params.folder
    ? escapeLikeWildcards(stripTrailingSlashes(params.folder))
    : null
  const folderCondition = escapedFolder ? "AND n.path LIKE @folder || '/%' ESCAPE '\\'" : ""
  const numericValue = parseFinitePropertyNumber(params.value)

  /**
   * - EXISTS keeps each matching note singular even when list values repeat.
   * - Exact text comparison preserves strings and serialized JSON values.
   * - Checkboxes have JSON types true/false and values 1/0; only the text arm
   *   matches them, so "1.0" cannot match a checked checkbox.
   * - Guarded REAL comparison uses the same binary64 values as JavaScript;
   *   JSON's decimal spelling can otherwise become a different SQLite int64.
   */
  const sql = `
    SELECT ${NOTE_METADATA_COLUMNS_SQL}
    FROM notes n
    WHERE EXISTS (
      SELECT 1 FROM json_each(n.properties) property
      WHERE property.key = @key
        AND (
          (property.type = 'array'
           AND EXISTS (
             SELECT 1 FROM json_each(property.value) element
             WHERE CAST(element.value AS TEXT) = @value
               OR (element.type IN ('integer', 'real')
                   AND CAST(element.value AS REAL) = @numericValue)
           ))
          OR
          (property.type != 'array'
           AND (CAST(property.value AS TEXT) = @value
                OR (property.type IN ('integer', 'real')
                    AND CAST(property.value AS REAL) = @numericValue)))
        )
    )
    ${folderCondition}
    ORDER BY mtime DESC, path
    LIMIT @limit
  `

  const sqlParams: Record<string, unknown> = {
    key: params.key,
    value: params.value,
    numericValue,
    limit,
  }

  if (escapedFolder) sqlParams.folder = escapedFolder

  const rows = context.db.prepare<Record<string, unknown>, NoteRow>(sql).all(sqlParams)
  const results = rows.map(rowToMetadata)
  logger.info("search by property", {
    key: params.key,
    value: params.value,
    resultCount: results.length,
  })
  return results
}

// ── Link queries ───────────────────────────────────────────────

/** The link tools take a note, whose ".md" must be lowercase, or a canvas in
 *  any letter case. A canvas returns before the check, so ".canvas" is in
 *  the list only so that the refusal names both accepted extensions. The
 *  queries below take any target the index stores, so the tool handlers run
 *  this check, and a move of a non-markdown file reads its backlinks without it. */
export const assertLinkQueryPath = (path: string): void => {
  if (isCanvasPath(path)) return
  assertPathHasExtension(path, [".md", ".canvas"])
}

/** Builds the check for a broken link target that names a daily note not
 *  yet created. A target counts when either holds:
 *  - it starts with the dedicated daily notes folder, in any letter case,
 *    since a link resolves in any letter case once its note exists;
 *  - it has no folder, and its name without one trailing ".md" is a date
 *    written in the daily-note format. Such a link resolves to the daily
 *    note by name once the note exists, wherever its folder is.
 *  The format is converted once here, not once per target. */
const createDailyNoteForwardRefCheck = (params: {
  dailyNotesFolder: string | null | undefined
  dailyNotesFormat: string
}): ((brokenTarget: string) => boolean) => {
  const foldedDailyNotesFolderPrefix = params.dailyNotesFolder
    ? `${stripTrailingSlashes(params.dailyNotesFolder)}/`.toLowerCase()
    : null
  const dailyNoteNameFormat = dailyNoteFormatToNameFormat(params.dailyNotesFormat)

  const isBareDailyNoteName = (brokenTarget: string): boolean => {
    if (!dailyNoteNameFormat || brokenTarget.includes("/")) return false

    const name = posix.basename(brokenTarget, ".md")
    return matchesDailyNoteName({ name, format: dailyNoteNameFormat })
  }

  return (brokenTarget) => {
    const isUnderDailyNotesFolder =
      foldedDailyNotesFolderPrefix !== null &&
      brokenTarget.toLowerCase().startsWith(foldedDailyNotesFolderPrefix)
    return isUnderDailyNotesFolder || isBareDailyNoteName(brokenTarget)
  }
}

/** Returns notes and files that link TO the given path (incoming links /
 *  backlinks), for any path the index stores as a target: a note, a canvas, an
 *  image or any other file. A canvas appears as a backlink source when a link
 *  typed in one of its text cards resolves to the path, or a file card names
 *  it. */
export const getBacklinks = (
  context: SearchQueryContext,
  params: { path: string },
  logger: Logger,
): BacklinkEntry[] => {
  // A source holds one row per link text, and two texts can reach one target.
  const sql = `
    SELECT DISTINCT l.source as path,
           COALESCE(n.title, f.basename) as title,
           COALESCE(n.bytes, f.bytes, 0) as bytes
    FROM links l
    LEFT JOIN notes n ON n.path = l.source
    LEFT JOIN non_md_files f ON f.path = l.source
    WHERE l.target = ?
      AND (n.path IS NOT NULL OR f.path IS NOT NULL)
    ORDER BY COALESCE(n.title, f.basename), l.source
  `
  const rows = context.db
    .prepare<unknown[], { path: string; title: string; bytes: number }>(sql)
    .all(params.path)
  const results: BacklinkEntry[] = rows.map((row) => ({
    path: row.path,
    title: row.title,
    bytes: row.bytes,
  }))
  logger.info("get backlinks", {
    path: params.path,
    count: results.length,
  })
  return results
}

/** Returns notes and files that the given path links TO (outgoing links).
 *  Each entry carries a `kind` discriminator: "note" for .md targets,
 *  "file" for resolved non-markdown files (.canvas, .base, images, etc.),
 *  defaulting to "note" for unresolved (broken) links. Its tool handler
 *  limits the path to a note or a canvas (assertLinkQueryPath). A canvas's
 *  outgoing links are the links typed in its text cards and the exact paths
 *  its file cards name.
 *  A broken link to a daily note not yet created, as
 *  createDailyNoteForwardRefCheck defines it, is flagged
 *  daily_note_forward_ref. dailyNotesFolder is readDailyNotesConfig's
 *  dedicatedFolder; when it is null, for a vault-root or blank setting, only
 *  a bare date in dailyNotesFormat is flagged. */
export const getOutgoingLinks = (
  context: SearchQueryContext,
  params: { path: string; dailyNotesFolder?: string | null; dailyNotesFormat: string },
  logger: Logger,
): OutgoingLinkEntry[] => {
  // Left-join against both notes and non_md_files to classify each link target:
  // notes → kind "note", non_md_files → kind "file", neither → broken (defaults to "note").
  // DISTINCT lists a target once when two link texts in the source reach it;
  // every other column comes from the target's own row.
  const sql = `
    SELECT DISTINCT l.target as path,
           n.title,
           CASE WHEN n.path IS NOT NULL THEN 1
                WHEN f.path IS NOT NULL THEN 1
                ELSE 0 END as exists_flag,
           CASE WHEN n.path IS NOT NULL THEN 'note'
                WHEN f.path IS NOT NULL THEN 'file'
                ELSE 'note' END as kind,
           COALESCE(n.bytes, f.bytes) as bytes
    FROM links l
    LEFT JOIN notes n ON n.path = l.target
    LEFT JOIN non_md_files f ON f.path = l.target
    WHERE l.source = ?
    ORDER BY l.target
  `
  const rows = context.db
    .prepare<
      unknown[],
      {
        path: string
        title: string | null
        exists_flag: number
        kind: "note" | "file"
        bytes: number | null
      }
    >(sql)
    .all(params.path)
  const isDailyNoteForwardRef = createDailyNoteForwardRefCheck({
    dailyNotesFolder: params.dailyNotesFolder,
    dailyNotesFormat: params.dailyNotesFormat,
  })
  const results: OutgoingLinkEntry[] = rows.map((row) => ({
    path: row.path,
    title: row.title,
    exists: row.exists_flag === 1,
    kind: row.kind,
    bytes: row.bytes ?? null,
    daily_note_forward_ref: row.exists_flag === 0 && isDailyNoteForwardRef(row.path),
  }))
  logger.info("get outgoing links", {
    path: params.path,
    count: results.length,
  })
  return results
}

/** Finds notes with no incoming links (orphans). */
export const findOrphans = (
  context: SearchQueryContext,
  params: { excludeFolders?: readonly string[] | undefined; limit?: number | undefined },
  logger: Logger,
): NoteMetadata[] => {
  const excludeFolders = params.excludeFolders ?? []
  const limit = Math.max(0, Math.floor(params.limit ?? 50))

  // One exclusion clause per folder, each bound to a positional parameter
  const escapedExcludeFolders = excludeFolders.map((folder) =>
    escapeLikeWildcards(stripTrailingSlashes(folder)),
  )
  const folderExclusions = Array(escapedExcludeFolders.length)
    .fill("path NOT LIKE ? || '/%' ESCAPE '\\'")
    .join(" AND ")
  const whereClause = escapedExcludeFolders.length > 0 ? `AND ${folderExclusions}` : ""

  // Self-links (source = target) are excluded from the backlink subquery
  // so a note that only links to itself is still considered an orphan.
  const sql = `
    SELECT ${NOTE_METADATA_COLUMNS_SQL}
    FROM notes
    WHERE path NOT IN (SELECT DISTINCT target FROM links WHERE source != target)
      ${whereClause}
    ORDER BY mtime DESC, path
    LIMIT ?
  `

  const selectOrphanRows = (): NoteRow[] => {
    try {
      return context.db.prepare<unknown[], NoteRow>(sql).all(...escapedExcludeFolders, limit)
    } catch (error) {
      // SQLite reports capacity and syntax failures with the same SQLITE_ERROR code.
      const isExclusionCapacityError =
        error instanceof Error &&
        "code" in error &&
        error.code === "SQLITE_ERROR" &&
        error.message.startsWith("Expression tree is too large (maximum depth ")

      if (!isExclusionCapacityError) throw error

      logger.warn("orphan exclusion query capacity exceeded", {
        excludedFolderCount: excludeFolders.length,
        error: describeError(error),
      })
      throw new Error("too many excluded folders", { cause: error })
    }
  }
  const results = selectOrphanRows().map(rowToMetadata)
  logger.info("find orphans", { count: results.length })
  return results
}

// ── Aggregate queries ──────────────────────────────────────────

type BrokenLinkResult = {
  count: number
  excludedCount: number
}

/** Counts unique broken link targets — links whose targets exist in
 *  neither the notes table nor the non_md_files table. A target that names
 *  a daily note not yet created, as createDailyNoteForwardRefCheck defines
 *  it, is not broken: it is left out of count and counted in excludedCount.
 *  dailyNotesFolder is readDailyNotesConfig's dedicatedFolder; when it is
 *  null, for a vault-root or blank setting, only a bare date in
 *  dailyNotesFormat is excluded. */
export const brokenLinkCount = (
  context: SearchQueryContext,
  params: { dailyNotesFolder?: string | null; dailyNotesFormat: string },
  logger: Logger,
): BrokenLinkResult => {
  const isDailyNoteForwardRef = createDailyNoteForwardRefCheck({
    dailyNotesFolder: params.dailyNotesFolder,
    dailyNotesFormat: params.dailyNotesFormat,
  })
  const brokenTargets = context.db
    .prepare<unknown[], { target: string }>(
      `SELECT DISTINCT target
       FROM links
       WHERE target NOT IN (SELECT path FROM notes)
         AND target NOT IN (SELECT path FROM non_md_files)`,
    )
    .all()

  // The same check as getOutgoingLinks' daily_note_forward_ref flag.
  const count = brokenTargets.filter(({ target }) => !isDailyNoteForwardRef(target)).length
  const excludedCount = brokenTargets.length - count

  logger.info("broken link count", {
    count,
    dailyNotesFolder: params.dailyNotesFolder ?? null,
    excludedForwardRefs: excludedCount,
  })
  return { count, excludedCount }
}

/** Returns notes whose filesystem mtime falls within a calendar date
 *  (server-local day boundaries, governed by the TZ env var). */
export const modifiedOnDate = (
  context: SearchQueryContext,
  params: { date: string; limit?: number | undefined },
  logger: Logger,
): NoteMetadata[] => {
  const limit = Math.max(0, Math.floor(params.limit ?? 50))
  const dayBounds = dayToEpochMsRange(params.date)

  const sql = `
    SELECT ${NOTE_METADATA_COLUMNS_SQL}
    FROM notes
    WHERE mtime >= ? AND mtime < ?
    ORDER BY mtime DESC, path
    LIMIT ?
  `
  const rows = context.db
    .prepare<unknown[], NoteRow>(sql)
    .all(dayBounds.startMs, dayBounds.endMs, limit)
  const results = rows.map(rowToMetadata)
  logger.info("modified on date", {
    date: params.date,
    resultCount: results.length,
  })
  return results
}

/** Lightweight aggregate counts — total notes, untagged notes, notes without
 *  frontmatter properties. Single SQL to avoid multiple round-trips. */
export const vaultStats = (
  context: SearchQueryContext,
  _params: Record<string, never>,
  logger: Logger,
): VaultStats => {
  // Conditional aggregation counts all rows, then the rows whose tags and
  // properties are the empty-JSON values upsertNote stores; a note is untagged
  // only when neither its tags property nor its body holds a tag.
  const sql = `
    SELECT
      COUNT(*) as totalNotes,
      COALESCE(SUM(CASE WHEN tags = '[]' AND body_tags = '[]' THEN 1 ELSE 0 END), 0) as untaggedNotes,
      COALESCE(SUM(CASE WHEN properties = '{}' THEN 1 ELSE 0 END), 0) as noPropertiesNotes
    FROM notes
  `
  const row = context.db.prepare<unknown[], VaultStats>(sql).get()

  // An aggregate query with no GROUP BY returns exactly one row, even over an
  // empty table.
  if (!row) throw new Error("vault stats query returned no row")
  logger.info("vault stats", row)
  return row
}
