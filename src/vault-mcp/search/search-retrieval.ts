// The database half of a hybrid search: every index read one search makes, with no model call and
// no log line, so it can run on another thread and connection than the rest of hybrid-search.ts.
// It searches in four legs: a keyword query (FTS5) and a vector scan (sqlite-vec) over notes, and
// the same two over files.

import type Database from "better-sqlite3"
import type { Logger } from "../../logger.js"
import { describeError } from "../../utils/describe-error.js"
import { getFileKind } from "../obsidian-markdown/file-kinds.js"
import { truncateModelInput } from "./chunker.js"
import { sanitizeFtsNearQuery, sanitizeFtsQuery } from "./fts-query.js"
import { computeRrfScores } from "./rrf.js"
import {
  noteRowToSearchResult,
  fileContentRowToSearchResult,
  buildSnippetFromChunkText,
  folderLikePattern,
  IndexIntegrityError,
} from "./search-helpers.js"
import { buildLargeTextSnippet, LARGE_TEXT_BYTES } from "./large-text-snippet.js"
import type { FileContentFtsRow } from "./search-helpers.js"
import type { VectorHit, SearchResult, HybridSearchResult, SearchFilters } from "./search-index.js"
import { buildNoteFilterSql, fullTextSearch } from "./search-queries.js"
import type { NoteFilterSql, RankingTuning } from "./search-queries.js"
import type { NoteVectorHitRow, SearchStatements } from "./search-statements.js"

/** Weight on the file-content legs (FTS + KNN) in RRF fusion, relative to
 *  the note legs' implicit 1. At 0.5, a thin file match cannot reach the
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

/** The FTS5 query a deep part must satisfy, which the deep search and the snippet of the matched
 *  part both run. */
const toDeepMatchQuery = (query: string): string => {
  return sanitizeFtsNearQuery(query, DEEP_MATCH_MAX_TOKEN_GAP)
}

/** The snippet's length in the reranker's text for a deep part: the longest that FTS5 builds. */
const DEEP_RERANK_SNIPPET_TOKENS = 64

/** Rows each search leg keeps at most. The vault_search description quotes
 *  it (100 per kind keyword-only, twice that fused), so it stays one value. */
export const SEARCH_LEG_ROW_CAP = 100

/** Rows each search leg keeps for every result the search ranks, up to SEARCH_LEG_ROW_CAP. More
 *  than one, because fusion scores a result higher when several legs hold it, and one leg can
 *  rank it below the results another leg puts first. */
export const LEG_ROWS_PER_RANKED_RESULT = 3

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

// ── Contract ──────────────────────────────────────────────────

/** What a retrieval reads with: a connection, the statements prepared on it, and the ranking
 *  overrides of the settings they were prepared with. */
export type SearchRetrievalContext = Readonly<{
  /** Carries the SQL functions registerSearchExtensions (search-statements.ts) adds. */
  db: Database.Database
  statements: SearchStatements
  ranking?: RankingTuning | undefined
}>

export type SearchRetrievalParams = Readonly<{
  query: string
  filters: SearchFilters | undefined
  /** How many results to rank, which also sizes each leg. */
  rankingLimit: number
  snippetTokens: number
  includeLeadingCallout: boolean
  /** Null when the query has no vector, and the search then matches keywords alone. */
  queryEmbedding: Buffer | null
  /** Whether a reranker will score the candidates, so their document texts are read too. */
  needsRerankTexts: boolean
}>

/** A failed read the search recovered from, for the caller to log. */
type SearchRetrievalWarning = { message: string; error: string }

export type SearchRetrieval = {
  /** The best `rankingLimit` results, best first. */
  candidates: SearchResult[]
  /** "hybrid" when a vector scan matched, else "fts". */
  searchMode: HybridSearchResult["search_mode"]
  /** The reranker's document text for each candidate, in candidate order. Null when there is
   *  nothing to rerank: no vector matched, fewer than two candidates, no reranker, or the texts
   *  could not be read. */
  rerankTexts: string[] | null
  warnings: SearchRetrievalWarning[]
  /** What each leg found, for the search's log line. */
  counts: {
    ftsResults: number
    vectorChunks: number
    vectorHits: number
    fileContentResults: number
    fileContentVectorChunks: number
    fileContentVectorHits: number
    mergedResults: number
  }
  /** How long each stage took, 0 for a stage the search skipped. */
  timings: {
    noteKeywordMs: number
    fileKeywordMs: number
    noteVectorMs: number
    fileVectorMs: number
    fusionMs: number
    rerankTextMs: number
  }
}

/** How a search reaches retrieveSearchCandidates, on this thread or in a worker. `queueMs` is how
 *  long the search waited before its reads could start. */
export type RetrieveSearchCandidates = (
  params: SearchRetrievalParams,
  logger: Logger,
) => Promise<SearchRetrieval & { queueMs: number }>

/** Runs one stage of the retrieval and measures it. */
const timeStage = <Result>(runStage: () => Result): { result: Result; elapsedMs: number } => {
  const startMs = performance.now()
  const result = runStage()
  return { result, elapsedMs: Math.round(performance.now() - startMs) }
}

// ── Vector scans ──────────────────────────────────────────────

/** What one vector scan found. */
type VectorScan = {
  /** The closest chunk of each note or file, nearest first. */
  hits: VectorHit[]
  /** How many chunks the scan kept before `hits` took one per note or file. */
  chunkCount: number
  /** Why the scan failed, when it did. The search then goes on without its hits. */
  warning?: SearchRetrievalWarning
}

const EMPTY_VECTOR_SCAN: VectorScan = { hits: [], chunkCount: 0 }

/** How many times its chunk limit a vector scan fetches, so that chunks tied at the limit are kept
 *  by path order.
 *  - sqlite-vec picks its k rows before ORDER BY sorts them, so with k at the limit, scan order
 *    would decide which of the tied chunks are kept.
 *  - A tie that runs past the last fetched row still keeps scan order. */
const VECTOR_SCAN_OVERFETCH_FACTOR = 2

/** Cuts over-fetched chunks to the scan's limit and keeps the closest chunk of each note or file.
 *  `nearestChunks` come nearest first, so a path's first chunk is its closest. */
const keepClosestChunkPerPath = (
  nearestChunks: readonly VectorHit[],
  chunkLimit: number,
): VectorScan => {
  const keptChunks = nearestChunks.slice(0, chunkLimit)

  const closestChunkByPath = new Map<string, VectorHit>()
  for (const chunk of keptChunks) {
    if (!closestChunkByPath.has(chunk.path)) closestChunkByPath.set(chunk.path, chunk)
  }

  return { hits: [...closestChunkByPath.values()], chunkCount: keptChunks.length }
}

/** Picks the nearest chunks from notes that pass the filters, then keeps each
 *  note's closest chunk. */
const scanNoteVectors = (
  context: SearchRetrievalContext,
  params: {
    queryEmbedding: Buffer
    chunkLimit: number
    folderPathPattern: string | undefined
    noteFilterSql: NoteFilterSql
  },
): VectorScan => {
  const { noteVectors } = context.statements

  if (!noteVectors) return EMPTY_VECTOR_SCAN

  const overFetchedK = params.chunkLimit * VECTOR_SCAN_OVERFETCH_FACTOR

  const readNoteVectorRows = (): NoteVectorHitRow[] => {
    // KNN sees only chunks of notes that pass every filter, so excluded notes can't take all k
    // rows. noteFilterSql.conditions include the folder, so this branch ignores folderPathPattern.
    if (params.noteFilterSql.hasNoteSpecificFilters) {
      // The conditions vary with the filters, so this statement is prepared per call.
      const scopedStatement = context.db.prepare<unknown[], NoteVectorHitRow>(`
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
        params.queryEmbedding,
        overFetchedK,
        ...params.noteFilterSql.parameters,
      )
    }

    if (params.folderPathPattern) {
      return noteVectors.knnSearchInFolder.all(
        params.queryEmbedding,
        overFetchedK,
        params.folderPathPattern,
      )
    }

    return noteVectors.knnSearch.all(params.queryEmbedding, overFetchedK)
  }

  try {
    const nearestChunks = readNoteVectorRows().map((knnRow) => ({
      path: knnRow.note_path,
      distance: knnRow.distance,
      chunkText: knnRow.chunk_text,
    }))

    return keepClosestChunkPerPath(nearestChunks, params.chunkLimit)
  } catch (error) {
    // Damaged index data fails the search, as it does in the keyword leg,
    // because going on without this leg would hide the damage. This leg can be
    // the only one to find it: a tag filter also reads the tags of notes the
    // keyword query missed, and one stored as a number or null throws.
    if (error instanceof IndexIntegrityError) throw error
    return {
      ...EMPTY_VECTOR_SCAN,
      warning: {
        message: "note vector search failed",
        error: describeError(error),
      },
    }
  }
}

/** KNN over file content vectors that keeps each file's closest chunk. A folder pattern
 *  limits the search to that folder's chunks. Empty when file content vectors are disabled
 *  or the query fails. */
const scanFileVectors = (
  context: SearchRetrievalContext,
  params: {
    queryEmbedding: Buffer
    chunkLimit: number
    folderPathPattern: string | undefined
  },
): VectorScan => {
  const { fileVectors } = context.statements

  if (!fileVectors) return EMPTY_VECTOR_SCAN

  try {
    const overFetchedK = params.chunkLimit * VECTOR_SCAN_OVERFETCH_FACTOR
    const overFetchedFileRows = params.folderPathPattern
      ? fileVectors.knnSearchInFolder.all(
          params.queryEmbedding,
          overFetchedK,
          params.folderPathPattern,
        )
      : fileVectors.knnSearch.all(params.queryEmbedding, overFetchedK)
    const nearestChunks = overFetchedFileRows.map((knnRow) => ({
      path: knnRow.file_path,
      distance: knnRow.distance,
      chunkText: knnRow.chunk_text,
    }))

    return keepClosestChunkPerPath(nearestChunks, params.chunkLimit)
  } catch (error) {
    // No IndexIntegrityError to rethrow, unlike in scanNoteVectors, because a
    // search with a tag filter skips the file legs
    return {
      ...EMPTY_VECTOR_SCAN,
      warning: { message: "file content vector search failed", error: describeError(error) },
    }
  }
}

// ── File keyword leg ──────────────────────────────────────────

/** A row of the file keyword leg: a file whose search row matched (deep_part_rowid null), or a
 *  file found only in its deep parts, with the rowid of its best part. */
type FileKeywordRow = FileContentFtsRow & { deep_part_rowid: number | null }

/** The snippet of a deep part that the deep search found, from the passage that holds the query's
 *  words close together. */
const buildDeepPartSnippet = (
  context: SearchRetrievalContext,
  params: { deepPartRowid: number; query: string; snippetTokens: number },
): string => {
  const { deepPartRowid, query, snippetTokens } = params
  const deepPart = context.statements.fileKeywords?.selectDeepPartText.get(deepPartRowid)

  // The deep search found this part in the same read transaction
  if (!deepPart) throw new Error(`matched deep part has no stored text: ${deepPartRowid}`)
  return buildLargeTextSnippet({
    text: deepPart.content,
    query,
    snippetTokens,
    closeMatchQuery: toDeepMatchQuery(query),
  })
}

/** Runs the file keyword leg with the folder filter applied in SQL before the limit, mirroring
 *  fullTextSearch, and returns [] when file tools are off:
 *  - the files whose search row matches;
 *  - only when no file's search row matches, the files found in their deep parts, each by its
 *    best part. A deep part matches only when it holds every query term within
 *    DEEP_MATCH_MAX_TOKEN_GAP words of the others. */
const searchFileKeywords = (
  context: SearchRetrievalContext,
  params: {
    query: string
    snippetTokens: number
    limit: number
    folderPathPattern: string | undefined
  },
): FileKeywordRow[] => {
  const { fileKeywords } = context.statements

  if (!fileKeywords) return []
  const sanitizedQuery = sanitizeFtsQuery(params.query)

  // With no folder filter, bind "%" so the LIKE predicate matches every path —
  // one prepared statement covers both cases instead of needing a second,
  // filter-free one.
  const folderPattern = params.folderPathPattern ?? "%"

  // Reads one file's text at a time, so a search never holds the texts of all its large files
  const buildSnippetFromStoredText = (path: string): string => {
    const storedFile = fileKeywords.selectText.get(path)

    if (!storedFile) throw new Error(`matched file has no stored text: ${path}`)
    return buildLargeTextSnippet({
      text: storedFile.content,
      query: params.query,
      snippetTokens: params.snippetTokens,
    })
  }

  const searchRowMatches = fileKeywords.searchRows
    .all({
      query: sanitizedQuery,
      folderPattern,
      maxSnippetTextBytes: LARGE_TEXT_BYTES,
      snippetTokens: params.snippetTokens,
      limit: params.limit,
    })
    .map((searchRowMatch) => ({
      ...searchRowMatch,
      snippet: searchRowMatch.snippet ?? buildSnippetFromStoredText(searchRowMatch.path),
      deep_part_rowid: null,
    }))

  // A query some file's search row answers returns only those files. Deep parts serve a lookup no
  // search row answers, such as a ticket deep in an export; searching them for every query would
  // scan every matching part of every large file and add weak matches to precise questions.
  if (searchRowMatches.length > 0) return searchRowMatches

  const deepMatches = fileKeywords.searchDeepParts.all({
    deepQuery: toDeepMatchQuery(params.query),
    folderPattern,
    limit: params.limit,
  })
  return deepMatches.map((deepMatch) => ({
    ...deepMatch,
    snippet: buildDeepPartSnippet(context, {
      deepPartRowid: deepMatch.deep_part_rowid,
      query: params.query,
      snippetTokens: params.snippetTokens,
    }),
  }))
}

// ── Fusion ────────────────────────────────────────────────────

/** Maps one search leg's results to the identifier shape computeRrfScores
 *  fuses on — path is the identity all four hybrid-search legs share. */
const toRankedList = (legHits: readonly { path: string }[]): { identifier: string }[] => {
  return legHits.map((legHit) => ({ identifier: legHit.path }))
}

/** Fuses the four legs' ranks with RRF and builds one search result per path, best first. Each
 *  leg lists its hits in rank order, and an empty one adds no scores.
 *  - A keyword hit keeps its metadata and snippet, with the fused score in place of its own
 *  - A path only vectors found takes its metadata from the index and its snippet from its closest
 *    chunk */
const fuseLegResults = (
  context: SearchRetrievalContext,
  params: {
    noteKeywordResults: readonly SearchResult[]
    noteVectorHits: readonly VectorHit[]
    fileKeywordRows: readonly FileKeywordRow[]
    fileVectorHits: readonly VectorHit[]
    fileLegWeight: number
    snippetTokens: number
    includeLeadingCallout: boolean
  },
): SearchResult[] => {
  const noteKeywordResultsByPath = new Map(
    params.noteKeywordResults.map((result) => [result.path, result]),
  )
  const noteVectorHitsByPath = new Map(params.noteVectorHits.map((hit) => [hit.path, hit]))
  const fileKeywordRowsByPath = new Map(
    params.fileKeywordRows.map((keywordRow) => [keywordRow.path, keywordRow]),
  )
  const fileVectorHitsByPath = new Map(params.fileVectorHits.map((hit) => [hit.path, hit]))

  // The file-content legs are down-weighted so a large file matching scattered common words
  // across its chunks cannot out-rank topical notes on leg rank alone.
  const rrfScores = computeRrfScores({
    rankedLists: [
      { items: toRankedList(params.noteKeywordResults) }, // note FTS
      { items: toRankedList(params.noteVectorHits) }, // note KNN
      { items: toRankedList(params.fileKeywordRows), weight: params.fileLegWeight },
      { items: toRankedList(params.fileVectorHits), weight: params.fileLegWeight },
    ],
  })

  const buildResult = (path: string, score: number): SearchResult | null => {
    const noteKeywordResult = noteKeywordResultsByPath.get(path)

    if (noteKeywordResult) return { ...noteKeywordResult, score }

    const fileKeywordRow = fileKeywordRowsByPath.get(path)

    if (fileKeywordRow) return fileContentRowToSearchResult(fileKeywordRow, score)

    // scanNoteVectors applied every note filter in SQL, so a note only vectors found needs no
    // filter check here
    const noteVectorHit = noteVectorHitsByPath.get(path)

    if (noteVectorHit) {
      const noteRow = context.statements.selectNoteMetadata.get(path)

      // A hit can have vectors and no metadata when the last start failed to index the note. It is
      // dropped.
      if (!noteRow) return null
      return noteRowToSearchResult({
        row: noteRow,
        snippet: buildSnippetFromChunkText(noteVectorHit.chunkText, params.snippetTokens),
        score,
        includeLeadingCallout: params.includeLeadingCallout,
      })
    }

    // The file legs filter by folder in SQL too
    const fileVectorHit = fileVectorHitsByPath.get(path)
    const fileMetadata = context.statements.fileKeywords?.selectMetadata.get(path)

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

// ── Reranker texts ────────────────────────────────────────────

type RerankTextParams = {
  query: string
  candidates: readonly SearchResult[]
  noteVectorHits: readonly VectorHit[]
  fileKeywordRows: readonly FileKeywordRow[]
  fileVectorHits: readonly VectorHit[]
}

/** The text the cross-encoder reads for each candidate, in candidate order. */
const readRerankTexts = (context: SearchRetrievalContext, params: RerankTextParams): string[] => {
  const rerankKindPrefix = context.ranking?.rerankKindPrefix ?? DEFAULT_RERANK_KIND_PREFIX
  const { noteVectors, fileVectors } = context.statements
  const noteVectorHitsByPath = new Map(params.noteVectorHits.map((hit) => [hit.path, hit]))
  const fileKeywordRowsByPath = new Map(
    params.fileKeywordRows.map((keywordRow) => [keywordRow.path, keywordRow]),
  )
  const fileVectorHitsByPath = new Map(params.fileVectorHits.map((hit) => [hit.path, hit]))

  /** The text for a file found only in its deep parts: its title and a 64-word snippet of its best
   *  part, whatever snippet length the caller asked for. Null for every other result. */
  const readDeepMatchText = (path: string): string | null => {
    const fileKeywordRow = fileKeywordRowsByPath.get(path)

    // SQLite rowids start at 1 and a part's rowid lies in its file's range
    // (getDeepPartRowidRange in search-index.ts), so it is never 0 and a falsy one means a
    // search-row match
    if (!fileKeywordRow?.deep_part_rowid) return null

    const partSnippet = buildDeepPartSnippet(context, {
      deepPartRowid: fileKeywordRow.deep_part_rowid,
      query: params.query,
      snippetTokens: DEEP_RERANK_SNIPPET_TOKENS,
    })
    return `${fileKeywordRow.title}\n${partSnippet}`
  }

  // Cascade through sources to find the best document text for reranking
  const collectDocumentText = (result: SearchResult): string => {
    // A file found only in its deep parts: its vector chunks are cut from a search row that
    // fails the query, so none of them holds the match
    const deepMatchText = readDeepMatchText(result.path)

    if (deepMatchText) return deepMatchText

    // Prefer note vector chunk text (best semantic match for this note)
    const noteVectorHit = noteVectorHitsByPath.get(result.path)

    if (noteVectorHit) return noteVectorHit.chunkText

    // File content vector chunk text
    const fileVectorHit = fileVectorHitsByPath.get(result.path)

    if (fileVectorHit) return fileVectorHit.chunkText

    // An FTS-only note uses chunk index 0 (title + intro) from note_chunks
    const chunkRow = noteVectors?.selectFirstChunk.get(result.path)

    if (chunkRow) return chunkRow.chunk_text

    // An FTS-only file uses chunk index 0 from file_content_chunks
    const fileChunkRow = fileVectors?.selectFirstChunk.get(result.path)

    if (fileChunkRow) return fileChunkRow.chunk_text

    // Fall back to the snippet, which is truncated but better than nothing while
    // background embedding has not reached the result. A row with no text, such as
    // a file indexed by its name only, has an empty snippet and is scored on its title.
    return result.snippet || result.title
  }

  return params.candidates.map((result) => {
    // Each document is cut as every chunk is, because a title, or a snippet
    // of one long word with its kind prefix, can run past the limit
    const documentText = collectDocumentText(result)

    // Kind marker only — the chunk text already opens with the file's
    // title, so prefixing the filename again would just repeat it.
    if (rerankKindPrefix && result.kind === "file") {
      return truncateModelInput(`${fileKindLabel(result.path)}: ${documentText}`)
    }
    return truncateModelInput(documentText)
  })
}

/** Reads the reranker's texts, or gives a warning when the read fails. The fused order stands
 *  without the texts, so the failure costs the reranking and not the search. */
const tryReadRerankTexts = (
  context: SearchRetrievalContext,
  params: RerankTextParams,
): { texts: string[] | null; warning?: SearchRetrievalWarning } => {
  try {
    return { texts: readRerankTexts(context, params) }
  } catch (error) {
    return {
      texts: null,
      warning: {
        message: "reading reranker texts failed, using RRF-only ordering",
        error: describeError(error),
      },
    }
  }
}

// ── Retrieval ─────────────────────────────────────────────────

/** Runs the keyword and vector legs over notes and files, each timed. A leg this search skips
 *  finds nothing. */
const runSearchLegs = (
  context: SearchRetrievalContext,
  params: SearchRetrievalParams & { fileLegWeight: number },
) => {
  const { query, filters, queryEmbedding, snippetTokens } = params
  const legRowLimit = Math.min(params.rankingLimit * LEG_ROWS_PER_RANKED_RESULT, SEARCH_LEG_ROW_CAP)
  const noteFilterSql = buildNoteFilterSql(filters)
  // The file-content legs and the folder-only note KNN bind this pattern. buildNoteFilterSql
  // builds the same pattern for note FTS and for note KNN with metadata filters.
  const folderPathPattern = filters?.folder ? folderLikePattern(filters.folder) : undefined

  // The file-content legs can filter only by folder, so any note-specific filter skips both.
  // Weight 0 must exclude the file legs, not just zero their contribution —
  // RRF would still emit their identifiers at score 0, so file results
  // would surface whenever the candidate window has room.
  const skipFileContentLegs = noteFilterSql.hasNoteSpecificFilters || params.fileLegWeight === 0

  const noteKeywordLeg = timeStage(() => {
    return fullTextSearch(
      { db: context.db, selectNoteText: context.statements.selectNoteText },
      {
        query,
        filters,
        limit: legRowLimit,
        snippet_tokens: snippetTokens,
        include_leading_callout: params.includeLeadingCallout,
      },
    )
  })
  const fileKeywordLeg = timeStage(() => {
    if (skipFileContentLegs) return []
    return searchFileKeywords(context, {
      query,
      snippetTokens,
      limit: legRowLimit,
      folderPathPattern,
    })
  })
  const noteVectorLeg = timeStage(() => {
    if (!queryEmbedding) return EMPTY_VECTOR_SCAN
    return scanNoteVectors(context, {
      queryEmbedding,
      chunkLimit: legRowLimit,
      folderPathPattern,
      noteFilterSql,
    })
  })
  const fileVectorLeg = timeStage(() => {
    if (skipFileContentLegs || !queryEmbedding) return EMPTY_VECTOR_SCAN
    return scanFileVectors(context, {
      queryEmbedding,
      chunkLimit: legRowLimit,
      folderPathPattern,
    })
  })

  return { noteKeywordLeg, fileKeywordLeg, noteVectorLeg, fileVectorLeg }
}

/** The work of retrieveSearchCandidates, which wraps it in one read transaction. */
const readSearchCandidates = (
  context: SearchRetrievalContext,
  params: SearchRetrievalParams,
): SearchRetrieval => {
  const fileLegWeight = context.ranking?.fileLegWeight ?? DEFAULT_FILE_LEG_WEIGHT
  const legs = runSearchLegs(context, { ...params, fileLegWeight })
  const noteKeywordResults = legs.noteKeywordLeg.result
  const fileKeywordRows = legs.fileKeywordLeg.result
  const noteVectorHits = legs.noteVectorLeg.result.hits
  const fileVectorHits = legs.fileVectorLeg.result.hits

  const hasAnyVectorHits = noteVectorHits.length > 0 || fileVectorHits.length > 0
  const needsFusion = hasAnyVectorHits || fileKeywordRows.length > 0

  const fusion = timeStage(() => {
    // Note keyword results alone have nothing to fuse with, so they keep their own scores
    if (!needsFusion) return noteKeywordResults
    return fuseLegResults(context, {
      noteKeywordResults,
      noteVectorHits,
      fileKeywordRows,
      fileVectorHits,
      fileLegWeight,
      snippetTokens: params.snippetTokens,
      includeLeadingCallout: params.includeLeadingCallout,
    })
  })

  // The slice bounds the reranking cost, because the cross-encoder scores one pair at a time
  const candidates = fusion.result.slice(0, params.rankingLimit)

  // Keyword results are returned without reranking, so the file legs' weight in fusion is the
  // only thing that demotes a thin file match
  const canRerank = params.needsRerankTexts && hasAnyVectorHits && candidates.length > 1
  const rerankTexts = timeStage(() => {
    if (!canRerank) return { texts: null }
    return tryReadRerankTexts(context, {
      query: params.query,
      candidates,
      noteVectorHits,
      fileKeywordRows,
      fileVectorHits,
    })
  })

  return {
    candidates,
    searchMode: hasAnyVectorHits ? "hybrid" : "fts",
    rerankTexts: rerankTexts.result.texts,
    warnings: [
      legs.noteVectorLeg.result.warning,
      legs.fileVectorLeg.result.warning,
      rerankTexts.result.warning,
    ].filter((warning) => warning !== undefined),
    counts: {
      ftsResults: noteKeywordResults.length,
      vectorChunks: legs.noteVectorLeg.result.chunkCount,
      vectorHits: noteVectorHits.length,
      fileContentResults: fileKeywordRows.length,
      fileContentVectorChunks: legs.fileVectorLeg.result.chunkCount,
      fileContentVectorHits: fileVectorHits.length,
      mergedResults: fusion.result.length,
    },
    timings: {
      noteKeywordMs: legs.noteKeywordLeg.elapsedMs,
      fileKeywordMs: legs.fileKeywordLeg.elapsedMs,
      noteVectorMs: legs.noteVectorLeg.elapsedMs,
      fileVectorMs: legs.fileVectorLeg.elapsedMs,
      fusionMs: fusion.elapsedMs,
      rerankTextMs: rerankTexts.elapsedMs,
    },
  }
}

/** Finds a search's best candidates by keyword (FTS5) and, with a query embedding, by meaning
 *  (sqlite-vec), fuses the legs with RRF and reads the texts a reranker needs.
 *  - Every read runs in one read transaction, so the search sees the index at one moment. A write
 *    committed meanwhile is wholly absent from it.
 *  - A failed vector scan or a failed read of the reranker's texts costs that part only, and
 *    `warnings` reports it. A failed keyword query or a damaged index row fails the search. */
export const retrieveSearchCandidates = (
  context: SearchRetrievalContext,
  params: SearchRetrievalParams,
): SearchRetrieval => {
  // Not db.transaction(), because SQLite itself ends the transaction when a read fails on the disk
  // (https://sqlite.org/lang_transaction.html#response_to_errors_within_a_transaction).
  // - A vector scan that fails this way is only a warning, and the search goes on. Each later read
  //   then sees the index as it is at that moment.
  // - db.transaction() would still run its COMMIT, with no transaction open, and that error would
  //   fail the whole search.
  context.db.exec("BEGIN")
  try {
    return readSearchCandidates(context, params)
  } finally {
    if (context.db.inTransaction) context.db.exec("COMMIT")
  }
}
