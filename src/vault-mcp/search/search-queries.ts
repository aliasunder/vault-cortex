// The search index's read queries (full-text, discovery, tags, properties, links and
// vault aggregates), with the query context every query takes and the note-filter SQL that
// hybrid search shares.

import { posix } from "node:path"
import type Database from "better-sqlite3"
import type { Logger } from "../../logger.js"
import { classifyIsoDate } from "../../utils/classify-iso-date.js"
import { describeError } from "../../utils/describe-error.js"
import {
  dailyNoteFormatToNameFormat,
  matchesDailyNoteName,
} from "../obsidian-markdown/moment-format.js"
import { sanitizeFtsQuery } from "./fts-query.js"
import { buildLargeTextSnippet, LARGE_TEXT_BYTES } from "./large-text-snippet.js"
import type { Reranker } from "./reranker.js"
import {
  rowToMetadata,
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
import type { RetrieveSearchCandidates } from "./search-retrieval.js"
import type { NoteTextStatement } from "./search-statements.js"
import { stripTrailingSlashes } from "../../utils/strip-trailing-slashes.js"
import type {
  SearchResult,
  NoteMetadata,
  NoteRow,
  TagCount,
  PropertyKeyInfo,
  PropertyValueCount,
  VaultStats,
  SearchFilters,
  BacklinkEntry,
  OutgoingLinkEntry,
} from "./search-index.js"
import type { Embedder } from "./embedder.js"

// ── Context ────────────────────────────────────────────────────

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
 *  A missing field keeps that shipped default. The search eval
 *  (scripts/search-eval.ts, `npm run eval:search`) sets them to measure
 *  candidate values against the judgment set. */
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
 *  as its first argument: the open database, how a hybrid search reads it,
 *  the memory statements the index compiled once at startup, and the
 *  optional ML models (embedder, reranker). `createSearchIndex` builds one of
 *  these in its closure and binds it into every exported query function, so
 *  the query modules stay plain functions with no state of their own. */
export type SearchQueryContext = {
  /** Carries the SQL functions fold_tag (registerSearchExtensions in
   *  search-statements.ts) and property_value_text (createSearchIndex). */
  readonly db: Database.Database
  readonly selectNoteText: NoteTextStatement
  /** Runs hybridSearch's database reads: in the server's search worker, or on
   *  `db` for an index created without one. */
  readonly retrieveSearchCandidates: RetrieveSearchCandidates
  readonly embedder: Embedder | undefined
  readonly reranker: Reranker | undefined
  /** Null when no memory dir is configured. Both KNN statements are null
   *  without an embedder — recall degrades to its lexical leg. */
  readonly memory: {
    readonly ftsSearchStmt: Database.Statement<[string], MemoryEntryRow>
    readonly knnStmt: Database.Statement<[Buffer, number], MemoryEntryVectorHitRow> | null
    readonly knnInFileStmt: Database.Statement<
      [Buffer, number, string],
      MemoryEntryVectorHitRow
    > | null
  } | null
}

// ── Date filter validation ─────────────────────────────────────

/** Rejects a date filter bound that isn't in YYYY-MM-DD form or names a day
 *  the calendar lacks. The note created/modified filters and the task date filters use it. */
export const assertFilterDate = (value: string, filterName: string): void => {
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
  context: Pick<SearchQueryContext, "db" | "selectNoteText">,
  params: {
    query: string
    filters?: SearchFilters | undefined
    limit?: number | undefined
    snippet_tokens?: number | undefined
    include_leading_callout?: boolean | undefined
  },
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

  // Positional parameters bind in the order they appear in the SQL text:
  // best_notes' name text, WHERE clause and LIMIT, then the outer query's size
  // limit for snippet() and its MATCH.
  const queryParams = [
    nameLookupText,
    sanitizedQuery,
    ...noteFilterSql.parameters,
    limit,
    LARGE_TEXT_BYTES,
    sanitizedQuery,
  ]

  // Strategy, in two steps:
  // 1. best_notes: the matching notes, ranked and cut to the limit. Exact-name
  //    matches sort first, then FTS5's rank orders the rest. The path tie-break
  //    keeps equal-rank rows in the same order across index rebuilds; without it
  //    they arrive in insertion order, which follows the directory listing.
  // 2. The outer query joins the kept notes back to the FTS table under the same
  //    MATCH, so snippet() runs on those only. In one step it would also run on
  //    each note that a better match pushes out later. Notes are joined through
  //    best_notes' path, because the FTS table's path would look up every
  //    matching note again.
  //
  // n.title is the note's title alone, while notes_fts.title also holds its
  // aliases. snippet() takes its column by index, and 2 is the content column.
  //
  // snippetTokens is interpolated as a coerced number rather than bound, so
  // queryParams lists every bound parameter.
  const sql = `
    WITH best_notes AS (
      SELECT notes_fts.rowid as note_rowid, n.path as note_path, rank as note_rank,
             ${EXACT_NAME_MATCH_SQL} as is_exact_name
      FROM notes_fts
      JOIN notes n ON n.path = notes_fts.path
      WHERE ${conditions.join(" AND ")}
      ORDER BY is_exact_name DESC, rank, n.path
      LIMIT ?
    )
    SELECT n.path, n.title,
           CASE WHEN octet_length(n.content) <= ?
                THEN snippet(notes_fts, 2, '', '', '...', ${Number(snippetTokens)})
           END as snippet,
           best_notes.is_exact_name,
           best_notes.note_rank * -1 as rank_score,
           n.tags, n.body_tags, n.folder, n.type, n.created, n.mtime,
           n.bytes${includeLeadingCallout ? ", n.leading_callout" : ""}
    FROM best_notes
    JOIN notes_fts ON notes_fts.rowid = best_notes.note_rowid
    JOIN notes n ON n.path = best_notes.note_path
    WHERE notes_fts MATCH ?
    ORDER BY best_notes.is_exact_name DESC, best_notes.note_rank, n.path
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
        /** Null for a large note, whose snippet buildLargeTextSnippet cuts from its stored text. */
        snippet: string | null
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
    (bestScore, noteRow) => Math.max(bestScore, noteRow.rank_score),
    -Infinity,
  )

  // Reads one note's text at a time. Selected in the query above, the texts of all
  // kept large notes would be in memory together.
  const buildSnippetFromStoredText = (path: string): string => {
    const storedNote = context.selectNoteText.get(path)

    if (!storedNote) throw new Error(`matched note has no stored text: ${path}`)
    return buildLargeTextSnippet({
      text: storedNote.content,
      query: params.query,
      snippetTokens,
    })
  }

  return rows.map((noteRow) => {
    const score = noteRow.is_exact_name ? noteRow.rank_score + bestRankScore : noteRow.rank_score

    return noteRowToSearchResult({
      row: noteRow,
      snippet: noteRow.snippet ?? buildSnippetFromStoredText(noteRow.path),
      // The result contract caps scores at four significant digits; SQL ranks
      // at full precision, so returned scores can tie without reordering hits
      score: Number(score.toPrecision(4)),
      includeLeadingCallout,
    })
  })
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
  const results = rows.map((valueCount) => ({
    value: valueCount.value,
    count: valueCount.count,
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
 *  backlinks). The path can be a note, a canvas, an image or any other file, or
 *  a broken link's target text. A canvas appears as a backlink source when a
 *  link typed in one of its text cards resolves to the path, or a file card or
 *  group background names it. */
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
  const results: BacklinkEntry[] = rows.map((sourceRow) => ({
    path: sourceRow.path,
    title: sourceRow.title,
    bytes: sourceRow.bytes,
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
 *  defaulting to "note" for unresolved (broken) links. Only notes and canvases
 *  have links in the index, so any other path returns an empty list. A canvas's
 *  outgoing links are the links typed in its text cards and the exact paths
 *  its file cards and group backgrounds name.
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
  const results: OutgoingLinkEntry[] = rows.map((targetRow) => ({
    path: targetRow.path,
    title: targetRow.title,
    exists: targetRow.exists_flag === 1,
    kind: targetRow.kind,
    bytes: targetRow.bytes ?? null,
    daily_note_forward_ref: targetRow.exists_flag === 0 && isDailyNoteForwardRef(targetRow.path),
  }))
  logger.info("get outgoing links", {
    path: params.path,
    count: results.length,
  })
  return results
}

/** SQLite's expression depth limit (1000) caps how many folders the orphan
 *  query can exclude. Each folder adds one level, and the rest of the query
 *  takes the other 6. */
export const MAX_ORPHAN_EXCLUDE_FOLDERS = 994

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
