// The prepared statements and SQL functions a search reads the index with, for any connection to the
// index database: the search index's own, and the read-only one of a search worker.

import type Database from "better-sqlite3"
import * as sqliteVec from "sqlite-vec"
import { foldTag } from "../obsidian-markdown/tags.js"
import { IndexIntegrityError, isString, NOTE_METADATA_COLUMNS_SQL } from "./search-helpers.js"
import type { FileContentFtsRow } from "./search-helpers.js"
import type { NoteRow } from "./search-index.js"
import type { RankingTuning } from "./search-queries.js"

/** The settings a search's reads depend on. Every connection that serves one index gets the same
 *  ones, so rows of a feature that is off never surface from one of them. */
export type SearchRetrievalSettings = Readonly<{
  /** Whether the file_content tables exist and are searched. */
  fileToolsEnabled: boolean
  /** Whether the vector tables exist and are searched. */
  embeddingEnabled: boolean
  /** Undefined keeps the shipped defaults in search-retrieval.ts. */
  ranking?: RankingTuning | undefined
}>

// ── SQL functions ─────────────────────────────────────────────

/** Loads sqlite-vec and registers fold_tag, which the tag filters and the tag list call. Every connection
 *  needs it before it prepares a query or creates a vector table. */
export const registerSearchExtensions = (db: Database.Database): void => {
  sqliteVec.load(db)

  // SQL tag predicates and query inputs use the same Obsidian case-folding rule.
  // A stored tag SQLite passes as a number or null is index damage, so it
  // throws the row parsers' error instead of folding into a tag the note was never given.
  db.function("fold_tag", { deterministic: true }, (value: unknown): string => {
    if (!isString(value)) {
      throw new IndexIntegrityError(`expected a string tag, got: ${JSON.stringify(value)}`)
    }
    return foldTag(value)
  })
}

// ── Statement rows ────────────────────────────────────────────

export type NoteVectorHitRow = { note_path: string; chunk_text: string; distance: number }

type FileVectorHitRow = { file_path: string; chunk_text: string; distance: number }

/** The named parameters of the search over the files' search rows. */
type FileRowSearchParams = {
  /** The query as sanitizeFtsQuery writes it. */
  query: string
  folderPattern: string
  maxSnippetTextBytes: number
  snippetTokens: number
  limit: number
}

/** A file whose search row matches. The snippet is null for a text over maxSnippetTextBytes. */
type FileRowHitRow = Omit<FileContentFtsRow, "snippet"> & { snippet: string | null }

/** The named parameters of the deep-part search. */
type DeepPartSearchParams = {
  /** The query a deep part must satisfy, as sanitizeFtsNearQuery writes it. */
  deepQuery: string
  folderPattern: string
  snippetTokens: number
  limit: number
}

/** A file found only in its deep parts: its search row's metadata, a snippet of its best part,
 *  and that part's rowid, which the reranker reads a longer snippet from. */
type DeepPartHitRow = FileContentFtsRow & { deep_part_rowid: number }

/** The vector scans over one kind of source, notes or files. */
type VectorStatements<HitRow> = Readonly<{
  /** Finds the k nearest chunks to a query embedding. */
  knnSearch: Database.Statement<[Buffer, number], HitRow>
  /** knnSearch over the chunks whose path matches a folder LIKE pattern, for a search whose only
   *  filter is the folder. */
  knnSearchInFolder: Database.Statement<[Buffer, number, string], HitRow>
  /** Chunk 0, which holds the title and the start of the text. The reranker scores it for a source
   *  only its keywords found. */
  selectFirstChunk: Database.Statement<[string], { chunk_text: string }>
}>

type FileKeywordStatements = Readonly<{
  /** Files whose search row matches. */
  searchRows: Database.Statement<[FileRowSearchParams], FileRowHitRow>
  /** The text of a file's search row. */
  selectText: Database.Statement<[string], { content: string }>
  /** Files one of whose deep parts satisfies the deep query, each by its best part. It excludes no
   *  file whose search row matches, so the caller runs it only when searchRows returns no file. */
  searchDeepParts: Database.Statement<[DeepPartSearchParams], DeepPartHitRow>
  /** A fixed-length snippet of one deep part, for the reranker.
   *  - The part's rowid is a BigInt, because better-sqlite3 binds a number as REAL.
   *  - Beside a MATCH, FTS5 ignores a REAL rowid and returns every matching part. */
  selectDeepRerankSnippet: Database.Statement<[string, bigint], { snippet: string }>
  /** Metadata for a file only its vectors found. */
  selectMetadata: Database.Statement<[string], Omit<FileContentFtsRow, "snippet">>
}>

/** The text of a note, for the snippet of a large one. */
export type NoteTextStatement = Database.Statement<[string], { content: string }>

/** A group is null while its feature is off. */
export type SearchStatements = Readonly<{
  /** Metadata for a note only its vectors found. */
  selectNoteMetadata: Database.Statement<[string], NoteRow>
  selectNoteText: NoteTextStatement
  noteVectors: VectorStatements<NoteVectorHitRow> | null
  fileKeywords: FileKeywordStatements | null
  fileVectors: VectorStatements<FileVectorHitRow> | null
}>

// ── Statements ────────────────────────────────────────────────

// Every retrieval leg orders ties by a stable content key (path, then chunk position). Equal
// scores otherwise arrive in insertion order, which changes across index rebuilds and would flip
// fused rankings.

const prepareNoteVectorStatements = (db: Database.Database): VectorStatements<NoteVectorHitRow> => {
  return {
    knnSearch: db.prepare<[Buffer, number], NoteVectorHitRow>(
      `SELECT nc.note_path, nc.chunk_text, nv.distance
       FROM note_vectors nv
       JOIN note_chunks nc ON nc.id = nv.chunk_id
       WHERE nv.embedding MATCH ?
         AND nv.k = ?
       ORDER BY nv.distance, nc.note_path, nc.chunk_index`,
    ),
    // The chunk_id IN (...) constraint limits this KNN to the folder's chunks.
    // - chunk_id is the vec0 rowid, so sqlite-vec applies the constraint inside the KNN query.
    // - Without it, closer chunks outside the folder could take all k rows.
    knnSearchInFolder: db.prepare<[Buffer, number, string], NoteVectorHitRow>(
      `SELECT nc.note_path, nc.chunk_text, nv.distance
       FROM note_vectors nv
       JOIN note_chunks nc ON nc.id = nv.chunk_id
       WHERE nv.embedding MATCH ?
         AND nv.k = ?
         AND nv.chunk_id IN (
           SELECT id FROM note_chunks WHERE note_path LIKE ? ESCAPE '\\'
         )
       ORDER BY nv.distance, nc.note_path, nc.chunk_index`,
    ),
    selectFirstChunk: db.prepare<[string], { chunk_text: string }>(
      `SELECT chunk_text FROM note_chunks WHERE note_path = ? AND chunk_index = 0`,
    ),
  }
}

const prepareFileVectorStatements = (db: Database.Database): VectorStatements<FileVectorHitRow> => {
  return {
    knnSearch: db.prepare<[Buffer, number], FileVectorHitRow>(
      `SELECT fc.file_path, fc.chunk_text, fv.distance
       FROM file_content_vectors fv
       JOIN file_content_chunks fc ON fc.id = fv.chunk_id
       WHERE fv.embedding MATCH ?
         AND fv.k = ?
       ORDER BY fv.distance, fc.file_path, fc.chunk_index`,
    ),
    // Limited to the folder's chunks as prepareNoteVectorStatements explains.
    knnSearchInFolder: db.prepare<[Buffer, number, string], FileVectorHitRow>(
      `SELECT fc.file_path, fc.chunk_text, fv.distance
       FROM file_content_vectors fv
       JOIN file_content_chunks fc ON fc.id = fv.chunk_id
       WHERE fv.embedding MATCH ?
         AND fv.k = ?
         AND fv.chunk_id IN (
           SELECT id FROM file_content_chunks WHERE file_path LIKE ? ESCAPE '\\'
         )
       ORDER BY fv.distance, fc.file_path, fc.chunk_index`,
    ),
    selectFirstChunk: db.prepare<[string], { chunk_text: string }>(
      `SELECT chunk_text FROM file_content_chunks WHERE file_path = ? AND chunk_index = 0`,
    ),
  }
}

const prepareFileKeywordStatements = (db: Database.Database): FileKeywordStatements => {
  return {
    // Strategy, in two steps:
    // 1. best_files: the matching files, ranked and cut to the limit. The folder predicate runs
    //    before ORDER BY/LIMIT, so a folder-scoped search sees every in-folder match, not just
    //    those that rank inside the candidate window vault-wide. Callers bind "%" when no folder
    //    filter applies.
    // 2. The outer query joins the kept files back to the FTS table under the same MATCH, so
    //    snippet() runs on those only. In one step it would also run on each file that a better
    //    match pushes out later. file_content is joined through best_files' path, because the FTS
    //    table's path would look up every matching file again.
    // snippet() takes its column by index, and 2 is the content column.
    searchRows: db.prepare<[FileRowSearchParams], FileRowHitRow>(
      `WITH best_files AS (
         SELECT file_content_fts.rowid AS file_rowid, fc.path AS file_path, rank AS file_rank
         FROM file_content_fts
         JOIN file_content fc ON fc.path = file_content_fts.path
         WHERE file_content_fts MATCH @query
           AND fc.path LIKE @folderPattern ESCAPE '\\'
         ORDER BY rank, fc.path LIMIT @limit
       )
       SELECT fc.path, fc.title, fc.folder, fc.mtime, fc.bytes,
              CASE WHEN octet_length(fc.content) <= @maxSnippetTextBytes
                   THEN snippet(file_content_fts, 2, '', '', '...', @snippetTokens)
              END AS snippet
       FROM best_files
       JOIN file_content_fts ON file_content_fts.rowid = best_files.file_rowid
       JOIN file_content fc ON fc.path = best_files.file_path
       WHERE file_content_fts MATCH @query
       ORDER BY best_files.file_rank, fc.path`,
    ),
    selectText: db.prepare<[string], { content: string }>(
      "SELECT content FROM file_content WHERE path = ?",
    ),
    // Strategy, in three steps:
    // 1. matched_parts: every deep part in the folder that satisfies the deep query (its terms
    //    close together), numbered within its file from best rank to worst;
    // 2. best_parts: each file's best part, ranked, the limit counting files, not parts;
    // 3. the outer query joins the kept parts back to the FTS table under the same MATCH, so
    //    snippet() runs on those parts only (it costs most on a large row).
    searchDeepParts: db.prepare<[DeepPartSearchParams], DeepPartHitRow>(
      `WITH matched_parts AS (
         SELECT file_content_deep_fts.rowid AS part_rowid, file_content_deep_fts.path AS path,
                rank AS part_rank,
                ROW_NUMBER() OVER (
                  PARTITION BY file_content_deep_fts.path
                  ORDER BY rank, file_content_deep_fts.rowid
                ) AS part_order
         FROM file_content_deep_fts
         WHERE file_content_deep_fts MATCH @deepQuery
           AND file_content_deep_fts.path LIKE @folderPattern ESCAPE '\\'
       ),
       best_parts AS (
         SELECT part_rowid, path, part_rank FROM matched_parts
         WHERE part_order = 1
         ORDER BY part_rank, path LIMIT @limit
       )
       SELECT fc.path, fc.title, fc.folder, fc.mtime, fc.bytes,
              snippet(file_content_deep_fts, 1, '', '', '...', @snippetTokens) AS snippet,
              best_parts.part_rowid AS deep_part_rowid
       FROM best_parts
       JOIN file_content_deep_fts ON file_content_deep_fts.rowid = best_parts.part_rowid
       JOIN file_content fc ON fc.path = best_parts.path
       WHERE file_content_deep_fts MATCH @deepQuery
       ORDER BY best_parts.part_rank, best_parts.path`,
    ),
    // 64 words is the longest snippet FTS5 builds, and column 1 is the content column
    selectDeepRerankSnippet: db.prepare<[string, bigint], { snippet: string }>(
      `SELECT snippet(file_content_deep_fts, 1, '', '', '...', 64) AS snippet
       FROM file_content_deep_fts
       WHERE file_content_deep_fts MATCH ? AND file_content_deep_fts.rowid = ?`,
    ),
    selectMetadata: db.prepare<[string], Omit<FileContentFtsRow, "snippet">>(
      "SELECT path, title, folder, mtime, bytes FROM file_content WHERE path = ?",
    ),
  }
}

export const prepareNoteTextStatement = (db: Database.Database): NoteTextStatement => {
  return db.prepare("SELECT content FROM notes WHERE path = ?")
}

/** Compiles the statements a search runs on this connection. registerSearchExtensions must have run
 *  on it, and the tables of each feature that is on must exist. Two places compile theirs at each
 *  search instead, because the SQL depends on its filters: fullTextSearch, and the note vector scan
 *  with metadata filters (scanNoteVectors). */
export const prepareSearchStatements = (
  db: Database.Database,
  settings: SearchRetrievalSettings,
): SearchStatements => {
  const { fileToolsEnabled, embeddingEnabled } = settings

  return {
    selectNoteText: prepareNoteTextStatement(db),
    selectNoteMetadata: db.prepare<[string], NoteRow>(
      `SELECT ${NOTE_METADATA_COLUMNS_SQL} FROM notes WHERE path = ?`,
    ),
    noteVectors: embeddingEnabled ? prepareNoteVectorStatements(db) : null,
    fileKeywords: fileToolsEnabled ? prepareFileKeywordStatements(db) : null,
    fileVectors: fileToolsEnabled && embeddingEnabled ? prepareFileVectorStatements(db) : null,
  }
}
