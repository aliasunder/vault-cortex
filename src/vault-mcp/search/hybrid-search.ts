// ── Hybrid search pipeline ─────────────────────────────────────

import type Database from "better-sqlite3"
import type { Logger } from "../../logger.js"
import { describeError } from "../../utils/describe-error.js"
import { compareByUtf8Bytes } from "../../utils/compare-utf8-bytes.js"
import { getFileKind } from "../obsidian-markdown/file-kinds.js"
import { sanitizeFtsNearQuery, sanitizeFtsQuery } from "./fts-query.js"
import { computeRrfScores } from "./rrf.js"
import { blendScores } from "./reranker.js"
import type { Reranker } from "./reranker.js"
import { truncateModelInput } from "./chunker.js"
import { embedQueryForKnn } from "./embedder.js"
import {
  noteRowToSearchResult,
  fileContentRowToSearchResult,
  buildSnippetFromChunkText,
  folderLikePattern,
  IndexIntegrityError,
} from "./search-helpers.js"
import type { FileContentFtsRow } from "./search-helpers.js"
import type { VectorHit, SearchResult, HybridSearchResult, SearchFilters } from "./search-index.js"
import { buildNoteFilterSql, fullTextSearch } from "./search-queries.js"
import type { NoteFilterSql, SearchQueryContext, VectorHitRow } from "./search-queries.js"

/** Weight on the file-content legs (FTS + KNN) in RRF fusion, relative to
 *  the note legs' implicit 1. Below 1, a thin file match cannot reach the
 *  top three ranks, where blendScores (reranker.ts) counts the fused score
 *  most, on leg rank alone — it needs corroboration —
 *  while a strong file answer still surfaces through its leg presence.
 *
 *  Chosen via the search-eval harness (scripts/search-eval.ts), which
 *  scores candidate values against a judgment set of queries:
 *  - 0.5 is the largest sweep value (1.0/0.7/0.6/0.5/0.3) that removed
 *    every unrelated file from the top 5 where files are off-topic;
 *    results only degraded at 0.3.
 *  - Every query expecting a specific file kept it in the top 3 or at
 *    its pre-change rank.
 *  - At exactly 0.5, a file at rank 1 in both file legs ties a note at
 *    rank 1 in a single note leg; the path tie-break orders that pair.
 *  The harness overrides this per run via the ranking option. */
const DEFAULT_FILE_LEG_WEIGHT = 0.5

/** How many words may separate a query's terms in a match past a file's search row, in its deep
 *  parts (search-row-text.ts defines both). A deep
 *  part holds up to 100 KiB, where a natural-language query's common words often all appear
 *  far apart; a match within about a sentence or a CSV record is the evidence worth ranking,
 *  and the reranker's snippet of the part, 64 words (FTS5's longest), then shows it whole. The
 *  vault_search description quotes it. */
export const DEEP_MATCH_MAX_TOKEN_GAP = 30

/** The FTS5 query a deep part must satisfy, which the deep search and the reranker's snippet of
 *  the matched part both run. */
const toDeepMatchQuery = (query: string): string => {
  return sanitizeFtsNearQuery(query, DEEP_MATCH_MAX_TOKEN_GAP)
}

/** Rows each search leg keeps at most. The vault_search description quotes
 *  it (100 per kind keyword-only, twice that fused), so it stays one value. */
export const SEARCH_LEG_ROW_CAP = 100

/** Rows each search leg keeps for every result the search ranks, up to SEARCH_LEG_ROW_CAP. More
 *  than one, because fusion scores a result higher when several legs hold it, and one leg can
 *  rank it below the results another leg puts first. */
export const LEG_ROWS_PER_RANKED_RESULT = 3

/** The fewest results a search ranks for. At a smaller `limit` the search still ranks this many,
 *  then returns the first `limit` of them.
 *  - Each leg's rows and the reranker's candidates are sized from the number ranked. Below five
 *    they are so few that the right result, often a file only its keywords match, is cut before
 *    the reranker reads it.
 *  - On queries that each look for one known note or file, a minimum of five found about as many
 *    as ten or twenty did, with half the reranking or less. A minimum of three left searches at
 *    limit 3 unimproved. */
export const MIN_RANKING_LIMIT = 5

/** Whether reranker document text for file results is prefixed with the
 *  file's kind ("PDF file:") so the cross-encoder can penalize a document
 *  kind that is off-topic for the query. Overridable like the leg weight. */
const DEFAULT_RERANK_KIND_PREFIX = false

/** Kind label for the reranker prefix. */
const fileKindLabel = (filePath: string): string => {
  switch (getFileKind(filePath)) {
    case "pdf":
      return "PDF file"
    case "canvas":
      return "Canvas file"
    case "image":
    case "text":
    case "svg":
    case "html":
    case "script":
    case "other":
      return "File"
  }
}

// ── Vector search (internal) ───────────────────────────────────

/** Picks the nearest chunks from notes that pass the filters, then keeps each
 *  note's closest chunk. */
const vectorSearch = (
  context: SearchQueryContext,
  params: {
    query: string
    queryEmbeddingBuffer: Buffer
    chunkLimit: number
    folderPathPattern: string | undefined
    noteFilterSql: NoteFilterSql
  },
  logger: Logger,
): VectorHit[] => {
  const { knnSearchStmt, knnSearchInFolderStmt } = context.vector

  if (!knnSearchStmt || !knnSearchInFolderStmt) return []

  // sqlite-vec picks its k rows before ORDER BY sorts them. With k at twice the limit, ties at
  // `slice(0, params.chunkLimit)` below sort by path. A tie that runs past row k keeps scan order.
  const overFetchedK = params.chunkLimit * 2

  const readNoteVectorRows = (): VectorHitRow[] => {
    // KNN sees only chunks of notes that pass every filter, so excluded notes can't take all k
    // rows. noteFilterSql.conditions include the folder, so this branch ignores folderPathPattern.
    if (params.noteFilterSql.hasNoteSpecificFilters) {
      // The conditions vary with the filters, so this statement is prepared per call.
      const scopedStatement = context.db.prepare<unknown[], VectorHitRow>(`
        SELECT nc.note_path, nc.chunk_text, nv.distance
        FROM note_vectors nv
        JOIN note_chunks nc ON nc.id = nv.chunk_id
        WHERE nv.embedding MATCH ?
          AND nv.k = ?
          AND nv.chunk_id IN (
            SELECT matching_chunk.id
            FROM note_chunks matching_chunk
            JOIN notes n ON n.path = matching_chunk.note_path
            WHERE ${params.noteFilterSql.conditions.join(" AND ")}
          )
        ORDER BY nv.distance, nc.note_path, nc.chunk_index
      `)

      return scopedStatement.all(
        params.queryEmbeddingBuffer,
        overFetchedK,
        ...params.noteFilterSql.parameters,
      )
    }

    if (params.folderPathPattern) {
      return knnSearchInFolderStmt.all(
        params.queryEmbeddingBuffer,
        overFetchedK,
        params.folderPathPattern,
      )
    }

    return knnSearchStmt.all(params.queryEmbeddingBuffer, overFetchedK)
  }

  try {
    const overFetchedNoteRows = readNoteVectorRows()
    const noteKnnRows = overFetchedNoteRows.slice(0, params.chunkLimit)

    // Deduplicate to best chunk per note — rows are ordered by distance
    // ascending, so the first occurrence of each path is the closest match.
    const bestChunkPerNote = new Map<string, VectorHit>()
    for (const knnRow of noteKnnRows) {
      if (!bestChunkPerNote.has(knnRow.note_path)) {
        bestChunkPerNote.set(knnRow.note_path, {
          path: knnRow.note_path,
          distance: knnRow.distance,
          chunkText: knnRow.chunk_text,
        })
      }
    }

    logger.info("vector search", {
      query: params.query,
      knnHits: noteKnnRows.length,
      uniqueNotes: bestChunkPerNote.size,
    })
    return [...bestChunkPerNote.values()]
  } catch (error) {
    // A tag filter also folds the stored tags of notes the keyword query missed,
    // so this leg may be the only one to read a tag stored as a number or null.
    // The resulting IndexIntegrityError propagates, as it does from the keyword
    // leg, because falling back to FTS-only would hide the damage.
    if (error instanceof IndexIntegrityError) throw error
    logger.warn("vector search failed, falling back to FTS-only", {
      error: describeError(error),
    })
    return []
  }
}

/** KNN over file content vectors that keeps each file's closest chunk. A folder pattern
 *  limits the search to that folder's chunks. Empty when file content vectors are disabled
 *  or the query fails. */
const fileContentVectorSearch = (
  context: SearchQueryContext,
  params: {
    query: string
    queryEmbeddingBuffer: Buffer
    chunkLimit: number
    folderPathPattern: string | undefined
  },
  logger: Logger,
): VectorHit[] => {
  if (!context.fileContentVector) return []
  const { knnSearchStmt, knnSearchInFolderStmt } = context.fileContentVector

  try {
    // Fetch twice the limit so ties sort by path, as in vectorSearch.
    const overFetchedK = params.chunkLimit * 2
    const overFetchedFileRows = params.folderPathPattern
      ? knnSearchInFolderStmt.all(
          params.queryEmbeddingBuffer,
          overFetchedK,
          params.folderPathPattern,
        )
      : knnSearchStmt.all(params.queryEmbeddingBuffer, overFetchedK)
    const fileKnnRows = overFetchedFileRows.slice(0, params.chunkLimit)

    const bestChunkPerFile = new Map<string, VectorHit>()
    for (const knnRow of fileKnnRows) {
      if (!bestChunkPerFile.has(knnRow.file_path)) {
        bestChunkPerFile.set(knnRow.file_path, {
          path: knnRow.file_path,
          distance: knnRow.distance,
          chunkText: knnRow.chunk_text,
        })
      }
    }

    logger.info("file content vector search", {
      query: params.query,
      knnHits: fileKnnRows.length,
      uniqueFiles: bestChunkPerFile.size,
    })
    return [...bestChunkPerFile.values()]
  } catch (error) {
    logger.warn("file content vector search failed", {
      error: describeError(error),
    })
    return []
  }
}

// ── File content FTS (internal) ────────────────────────────────

/** A row of the file keyword leg: a file whose search row matched (deep_part_rowid null), or a
 *  file found only in its deep parts, with the rowid of its best part. */
type FileKeywordRow = FileContentFtsRow & { deep_part_rowid: number | null }

/** Runs the file keyword leg with the folder filter applied in SQL before the limit, mirroring
 *  fullTextSearch, and returns [] when file tools are off:
 *  - the files whose search row matches;
 *  - only when no file's search row matches, the files found in their deep parts, each by its
 *    best part. A deep part matches only when it holds every query term within
 *    DEEP_MATCH_MAX_TOKEN_GAP words of the others. */
const runFileContentFts = (
  context: SearchQueryContext,
  params: {
    query: string
    snippetTokens: number
    limit: number
    folderPathPattern: string | undefined
  },
): FileKeywordRow[] => {
  if (!context.fileContentFts) return []
  const sanitizedQuery = sanitizeFtsQuery(params.query)

  // With no folder filter, bind "%" so the LIKE predicate matches every path —
  // one prepared statement covers both cases instead of needing a second,
  // filter-free one.
  const folderPattern = params.folderPathPattern ?? "%"
  const searchRowMatches = context.fileContentFts.searchStmt
    .all(params.snippetTokens, sanitizedQuery, folderPattern, params.limit)
    .map((searchRowMatch) => ({ ...searchRowMatch, deep_part_rowid: null }))

  // A query some file's search row answers returns only those files. Deep parts serve a lookup no
  // search row answers, such as a ticket deep in an export; searching them for every query would
  // scan every matching part of every large file and add weak matches to precise questions.
  if (searchRowMatches.length > 0) return searchRowMatches

  return context.fileContentFts.deepSearchStmt.all({
    deepQuery: toDeepMatchQuery(params.query),
    folderPattern,
    snippetTokens: params.snippetTokens,
    limit: params.limit,
  })
}

// ── Fusion (internal) ─────────────────────────────────────────

/** Maps one search leg's results to the identifier shape computeRrfScores
 *  fuses on — path is the identity all four hybrid-search legs share. */
const toRankedList = (items: readonly { path: string }[]): { identifier: string }[] => {
  return items.map((item) => ({ identifier: item.path }))
}

/** Fuses the four legs' ranks with RRF and builds one search result per path, best first. Each
 *  leg lists its hits in rank order, and an empty one adds no scores.
 *  - A keyword hit keeps its metadata and snippet, with the fused score in place of its own
 *  - A path only vectors found takes its metadata from the index and its snippet from its closest
 *    chunk */
const fuseLegResults = (
  context: SearchQueryContext,
  params: {
    ftsResults: readonly SearchResult[]
    vectorHits: readonly VectorHit[]
    fileContentResults: readonly FileKeywordRow[]
    fileContentVectorHits: readonly VectorHit[]
    fileLegWeight: number
    snippetTokens: number
    includeLeadingCallout: boolean
  },
): SearchResult[] => {
  const ftsResultsByPath = new Map(params.ftsResults.map((result) => [result.path, result]))
  const vectorHitsByPath = new Map(params.vectorHits.map((hit) => [hit.path, hit]))
  const fileKeywordRowsByPath = new Map(params.fileContentResults.map((row) => [row.path, row]))
  const fileContentVectorHitsByPath = new Map(
    params.fileContentVectorHits.map((hit) => [hit.path, hit]),
  )

  // The file-content legs are down-weighted so a large file matching scattered common words
  // across its chunks cannot out-rank topical notes on leg rank alone.
  const rrfScores = computeRrfScores({
    rankedLists: [
      { items: toRankedList(params.ftsResults) }, // note FTS
      { items: toRankedList(params.vectorHits) }, // note KNN
      { items: toRankedList(params.fileContentResults), weight: params.fileLegWeight },
      { items: toRankedList(params.fileContentVectorHits), weight: params.fileLegWeight },
    ],
  })

  const buildResult = (path: string, score: number): SearchResult | null => {
    const ftsResult = ftsResultsByPath.get(path)

    if (ftsResult) return { ...ftsResult, score }

    const fileKeywordRow = fileKeywordRowsByPath.get(path)

    if (fileKeywordRow) return fileContentRowToSearchResult(fileKeywordRow, score)

    // vectorSearch applied every note filter in SQL, so a note only vectors found needs no
    // filter check here
    const vectorHit = vectorHitsByPath.get(path)

    if (vectorHit) {
      const noteRow = context.vector.selectNoteMetadataStmt.get(path)

      // A hit can have vectors and no metadata: a note the last rebuild failed to index, or a
      // deleted file until the embedding pass removes its vectors. It is dropped.
      if (!noteRow) return null
      return noteRowToSearchResult({
        row: noteRow,
        snippet: buildSnippetFromChunkText(vectorHit.chunkText, params.snippetTokens),
        score,
        includeLeadingCallout: params.includeLeadingCallout,
      })
    }

    // The file legs filter by folder in SQL too
    const fileVectorHit = fileContentVectorHitsByPath.get(path)
    const fileMetadata = context.selectFileContentMetadataStmt?.get(path)

    if (!fileVectorHit || !fileMetadata) return null
    return fileContentRowToSearchResult(
      {
        ...fileMetadata,
        snippet: buildSnippetFromChunkText(fileVectorHit.chunkText, params.snippetTokens),
      },
      score,
    )
  }

  return rrfScores
    .map(({ identifier, score }) => buildResult(identifier, score))
    .filter((result) => result !== null)
}

// ── Reranking helper ──────────────────────────────────────────

/** Attempts cross-encoder reranking with position-aware blending.
 *  Returns null on failure — the caller falls back to RRF-only ordering. */
const tryRerank = async (params: {
  reranker: Reranker
  query: string
  rerankCandidates: readonly SearchResult[]
  vectorHitsByPath: ReadonlyMap<string, VectorHit>
  fileContentVectorHitsByPath: ReadonlyMap<string, VectorHit>
  rerankKindPrefix: boolean
  selectFirstChunkStmt: Database.Statement<[string], { chunk_text: string }> | null
  selectFirstFileChunkStmt: Database.Statement<[string], { chunk_text: string }> | null
  fileKeywordRowsByPath: ReadonlyMap<string, FileKeywordRow>
  fileContentFts: SearchQueryContext["fileContentFts"]
  logger: Logger
}): Promise<SearchResult[] | null> => {
  try {
    const deepQuery = toDeepMatchQuery(params.query)

    /** The reranker's text for a file found only in its deep parts: its title and a 64-word
     *  snippet of its best part, whatever snippet length the caller asked for. When a write
     *  replaced or removed that part since the search, the result's own snippet stands in.
     *  Null for every other result. */
    const readDeepMatchText = (path: string): string | null => {
      const fileKeywordRow = params.fileKeywordRowsByPath.get(path)

      // SQLite rowids start at 1 and a part's rowid lies in its file's range
      // (getDeepPartRowidRange in search-index.ts), so it is never 0 and a falsy one means a search-row match
      if (!fileKeywordRow?.deep_part_rowid) return null

      const partSnippet = params.fileContentFts?.deepRerankSnippetStmt.get(
        deepQuery,
        fileKeywordRow.deep_part_rowid,
      )

      return `${fileKeywordRow.title}\n${partSnippet?.snippet ?? fileKeywordRow.snippet}`
    }

    // Cascade through sources to find the best document text for reranking
    const collectDocumentText = (result: SearchResult): string => {
      // A file found only in its deep parts: its vector chunks are cut from a search row that
      // fails the query, so none of them holds the match
      const deepMatchText = readDeepMatchText(result.path)

      if (deepMatchText) return deepMatchText

      // Prefer note vector chunk text (best semantic match for this note)
      const vectorHit = params.vectorHitsByPath.get(result.path)

      if (vectorHit) return vectorHit.chunkText

      // File content vector chunk text
      const fileVectorHit = params.fileContentVectorHitsByPath.get(result.path)

      if (fileVectorHit) return fileVectorHit.chunkText

      // An FTS-only note uses chunk index 0 (title + intro) from note_chunks
      if (params.selectFirstChunkStmt) {
        const chunkRow = params.selectFirstChunkStmt.get(result.path)

        if (chunkRow) return chunkRow.chunk_text
      }

      // An FTS-only file uses chunk index 0 from file_content_chunks
      if (params.selectFirstFileChunkStmt) {
        const fileChunkRow = params.selectFirstFileChunkStmt.get(result.path)

        if (fileChunkRow) return fileChunkRow.chunk_text
      }

      // Fall back to the snippet, which is truncated but better than nothing while
      // background embedding has not reached the result. A row with no text, such as
      // a file indexed by its name only, has an empty snippet and is scored on its title.
      return result.snippet || result.title
    }

    const documentTexts = params.rerankCandidates.map((result) => {
      // Each document is cut as every chunk is, because a snippet keeps whole
      // words and one long word can run past the limit
      const documentText = collectDocumentText(result)

      // Kind marker only — the chunk text already opens with the file's
      // title, so prefixing the filename again would just repeat it.
      if (params.rerankKindPrefix && result.kind === "file") {
        return truncateModelInput(`${fileKindLabel(result.path)}: ${documentText}`)
      }
      return truncateModelInput(documentText)
    })

    const rerankScores = await params.reranker.rerankPairs(params.query, documentTexts)

    if (rerankScores.length !== params.rerankCandidates.length) {
      params.logger.warn("reranker returned mismatched score count", {
        expected: params.rerankCandidates.length,
        received: rerankScores.length,
      })
      return null
    }

    // blendScores weighs each candidate by its fused rank and rescales the scores over the
    // candidates it gets, so the number of candidates changes the scores too
    const rrfScores = params.rerankCandidates.map((result) => result.score)
    const rrfRanks = params.rerankCandidates.map((_result, index) => index + 1)

    const blendedScores = blendScores({ rrfScores, rerankScores, rrfRanks })

    const scoredResults = params.rerankCandidates.map((result, index) => {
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
    params.logger.warn("reranker failed, using RRF-only ordering", {
      error: describeError(error),
    })
    return null
  }
}

// ── Hybrid search ──────────────────────────────────────────────

/** Searches notes and files by keyword (FTS5) and by meaning (sqlite-vec), fuses the ranks with
 *  RRF and reranks the top results with the cross-encoder.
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
  // eslint-disable-next-line complexity -- this function is over the limit; split it before adding a branch
): Promise<HybridSearchResult> => {
  const userLimit = Math.max(0, Math.floor(params.limit ?? 20))
  const snippetTokens = params.snippet_tokens ?? 30
  const includeLeadingCallout = params.include_leading_callout ?? false
  const rankingLimit = Math.max(userLimit, MIN_RANKING_LIMIT)
  const legRowLimit = Math.min(rankingLimit * LEG_ROWS_PER_RANKED_RESULT, SEARCH_LEG_ROW_CAP)
  const fileLegWeight = context.ranking?.fileLegWeight ?? DEFAULT_FILE_LEG_WEIGHT
  const rerankKindPrefix = context.ranking?.rerankKindPrefix ?? DEFAULT_RERANK_KIND_PREFIX
  // The file-content legs and the folder-only note KNN bind this pattern. buildNoteFilterSql
  // builds the same pattern for note FTS and for note KNN with metadata filters.
  const folderPathPattern = params.filters?.folder
    ? folderLikePattern(params.filters.folder)
    : undefined

  const ftsResults = fullTextSearch(
    context,
    {
      query: params.query,
      filters: params.filters,
      limit: legRowLimit,
      snippet_tokens: snippetTokens,
      include_leading_callout: includeLeadingCallout,
    },
    logger,
  )

  const noteFilterSql = buildNoteFilterSql(params.filters)

  // The file-content legs can filter only by folder, so any note-specific filter skips both.
  // Weight 0 must exclude the file legs, not just zero their contribution —
  // RRF would still emit their identifiers at score 0, so file results
  // would surface whenever the candidate window has room.
  const skipFileContentLegs = noteFilterSql.hasNoteSpecificFilters || fileLegWeight === 0
  const fileContentResults = skipFileContentLegs
    ? []
    : runFileContentFts(context, {
        query: params.query,
        snippetTokens,
        limit: legRowLimit,
        folderPathPattern,
      })

  // Embed the query once — shared by note and file content vector searches
  const queryEmbeddingBuffer = await embedQueryForKnn(context.vector.embedder, params.query, logger)

  // Attempt vector search — returns [] when embedding or KNN is unavailable
  const vectorHits = queryEmbeddingBuffer
    ? vectorSearch(
        context,
        {
          query: params.query,
          queryEmbeddingBuffer,
          chunkLimit: legRowLimit,
          folderPathPattern,
          noteFilterSql,
        },
        logger,
      )
    : []

  // File content vector search — same skip condition as file content FTS
  const fileContentVectorHits =
    skipFileContentLegs || !queryEmbeddingBuffer
      ? []
      : fileContentVectorSearch(
          context,
          {
            query: params.query,
            queryEmbeddingBuffer,
            chunkLimit: legRowLimit,
            folderPathPattern,
          },
          logger,
        )

  const hasAnyVectorHits = vectorHits.length > 0 || fileContentVectorHits.length > 0
  const needsFusion = hasAnyVectorHits || fileContentResults.length > 0

  // Note keyword results alone have nothing to fuse with, so they keep their own scores
  if (!needsFusion) {
    const results = ftsResults.slice(0, userLimit)
    logger.info("hybrid search", {
      query: params.query,
      searchMode: "fts",
      resultCount: results.length,
    })
    return { results, search_mode: "fts", reranked: false }
  }

  const fusedResults = fuseLegResults(context, {
    ftsResults,
    vectorHits,
    fileContentResults,
    fileContentVectorHits,
    fileLegWeight,
    snippetTokens,
    includeLeadingCallout,
  })

  // These keyword results are returned as fused, without reranking, so the file legs' weight in
  // fusion is the only thing that demotes a thin file match
  if (!hasAnyVectorHits) {
    const results = fusedResults.slice(0, userLimit)
    logger.info("hybrid search", {
      query: params.query,
      searchMode: "fts",
      resultCount: results.length,
      fileContentResults: fileContentResults.length,
    })
    return { results, search_mode: "fts", reranked: false }
  }

  // Apply cross-encoder reranking with position-aware score blending.
  // The slice bounds the cost, because the cross-encoder scores one pair at a
  // time.
  const rerankCandidates = fusedResults.slice(0, rankingLimit)
  const rerankingCanReorder = rerankCandidates.length > 1
  const rerankedResults =
    context.reranker && rerankingCanReorder
      ? await tryRerank({
          reranker: context.reranker,
          query: params.query,
          rerankCandidates,
          vectorHitsByPath: new Map(vectorHits.map((hit) => [hit.path, hit])),
          fileContentVectorHitsByPath: new Map(fileContentVectorHits.map((hit) => [hit.path, hit])),
          rerankKindPrefix,
          selectFirstChunkStmt: context.selectFirstChunkStmt,
          selectFirstFileChunkStmt: context.fileContentVector?.selectFirstFileChunkStmt ?? null,
          fileKeywordRowsByPath: new Map(fileContentResults.map((row) => [row.path, row])),
          fileContentFts: context.fileContentFts,
          logger,
        })
      : null

  const rankedResults = rerankedResults ?? rerankCandidates
  const finalResults = rankedResults.slice(0, userLimit)
  const reranked = Boolean(rerankedResults)

  logger.info("hybrid search", {
    query: params.query,
    searchMode: "hybrid",
    reranked,
    ftsResults: ftsResults.length,
    vectorHits: vectorHits.length,
    fileContentVectorHits: fileContentVectorHits.length,
    fileContentResults: fileContentResults.length,
    mergedResults: fusedResults.length,
    returnedResults: finalResults.length,
  })
  return {
    results: finalResults,
    search_mode: "hybrid",
    reranked,
  }
}
