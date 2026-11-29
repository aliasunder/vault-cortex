import Database from "better-sqlite3"
import { DateTime } from "luxon"
import * as sqliteVec from "sqlite-vec"
import { readFile, readdir, stat } from "node:fs/promises"
import type { Dirent } from "node:fs"
import { join, basename, posix, relative, resolve } from "node:path"
import { setImmediate as setImmediateAsync } from "node:timers/promises"
import type { Logger } from "../../logger.js"
import { parseLeadingCallout } from "../obsidian-markdown/callouts.js"
import type { LeadingCallout } from "../obsidian-markdown/callouts.js"
import { linearizeCanvas, extractCanvasLinks } from "../obsidian-markdown/canvas.js"
import { getFileKind, isCanvasPath } from "../obsidian-markdown/file-kinds.js"
import type { FileKind } from "../obsidian-markdown/file-kinds.js"
import { extractHtmlVisibleText } from "../obsidian-markdown/html.js"
import { decodeTextBuffer } from "../../utils/decode-text-buffer.js"
import { links } from "../obsidian-markdown/links.js"
import { splitIntoLines } from "../obsidian-markdown/lines.js"
import { parseHeadings } from "../obsidian-markdown/headings.js"
import {
  isDoubledMarkdownFileName,
  parseMemoryEntries,
  type MemoryEntry,
} from "../obsidian-markdown/memory-entries.js"
import { parseFrontmatterTags } from "../obsidian-markdown/tags.js"
import { parseFrontmatterAliases } from "../obsidian-markdown/aliases.js"
import { DEFAULT_STATUS_REGISTRY, tasks } from "../obsidian-markdown/tasks.js"
import type { StatusClassification, TaskPriority, TaskStatus } from "../obsidian-markdown/tasks.js"
import { contentHash, type Embedder } from "./embedder.js"
import type { Reranker } from "./reranker.js"
import { buildChunkMetadataPrefix, chunkContent, memoryEntryModelText } from "./chunker.js"
import type { PdfExtractor, PdfIndexExtraction } from "../vault-operations/pdf-extractor.js"
import { caseFoldPath } from "../../utils/case-fold-path.js"
import { describeError, describeErrorForLog } from "../../utils/describe-error.js"
import { filterValidSymlinks } from "../../utils/filter-valid-symlinks.js"
import { readFileTextPrefix, statOrNull } from "../../utils/fs.js"
import { hasHiddenPathSegment } from "../../utils/has-hidden-path-segment.js"
import { getUtf8BytePrefix } from "../../utils/get-utf8-byte-prefix.js"
import { mapWithConcurrency } from "../../utils/map-with-concurrency.js"
import { createActivityTracker } from "../../utils/activity-tracker.js"
import {
  isString,
  coerceToArray,
  buildChunkTitleLine,
  buildFtsMetadataText,
  buildFtsNameText,
  escapeLikeWildcards,
  foldTag,
  IndexIntegrityError,
  NOTE_METADATA_COLUMNS_SQL,
  parseStringArray,
} from "./search-helpers.js"
import {
  parseNoteSkippingUnreadableBlock,
  splitPropertiesBlock,
} from "../obsidian-markdown/frontmatter.js"
import {
  bodyTagsFromParseResult,
  type BodyTagParser,
  type BodyTagParseResult,
} from "./body-tag-parser.js"
import * as queries from "./search-queries.js"
import { hybridSearch } from "./hybrid-search.js"

// ── File content indexing constants ─────────────────────────────

/** Files read at once while indexing from disk, by the startup rebuild and by
 *  the file watcher's startup batch, so a large vault cannot open every file
 *  at once. */
export const INDEXING_FILE_READ_CONCURRENCY = 16

/** File kinds that are read and indexed into file_content_fts only when file
 *  tools are on. A canvas is not listed because it is read whatever that
 *  setting is, since its cards hold graph links. */
export const CONTENT_INDEXED_FILE_KINDS: ReadonlySet<FileKind> = new Set([
  "pdf",
  "text",
  "html",
  "script",
])

/** File kinds whose indexed text is also embedded for semantic search. A
 *  script is found by keyword only, because the markdown chunker reads its
 *  "# comment" lines as headings and turns snake_case names into one word. */
const EMBEDDED_FILE_KINDS: ReadonlySet<FileKind> = new Set(["canvas", "pdf", "text", "html"])

/** Cap on rendered content indexed into file_content_fts — prevents
 *  pathological FTS rows from large CSVs or verbose JSONs. */
export const MAX_INDEXED_CONTENT_BYTES = 102_400

/** An HTML page or script larger than this is indexed by its name only, like a
 *  scanned PDF. The limit bounds two costs:
 *  - indexing reads a page or script whole, because it keeps the text only
 *    when every byte is UTF-8, so the limit keeps one read's memory near it;
 *  - a page's text is also extracted on the main thread, which answers no
 *    request meanwhile, and attribute-heavy pages at 16 MiB took up to 1.7 s. */
export const MAX_INDEXED_HTML_OR_SCRIPT_BYTES = 16 * 1024 * 1024

/** True for an HTML page or script over MAX_INDEXED_HTML_OR_SCRIPT_BYTES.
 *  Indexing never reads such a file, so search finds it by its name only. */
export const isHtmlOrScriptTooLargeToRead = (params: {
  filePath: string
  fileBytes: number
}): boolean => {
  const fileKind = getFileKind(params.filePath)
  const isHtmlOrScript = fileKind === "html" || fileKind === "script"

  return isHtmlOrScript && params.fileBytes > MAX_INDEXED_HTML_OR_SCRIPT_BYTES
}

/** The text file_content_fts holds for a file, built from the text its reader
 *  supplies:
 *  - a canvas's JSON becomes its outline;
 *  - an HTML page's source becomes its visible text;
 *  - every other kind, a PDF's extracted text included, is indexed as supplied. */
const fileTextToIndexedText = (params: {
  filePath: string
  fileText: string
  fileBytes: number
}): string => {
  switch (getFileKind(params.filePath)) {
    case "canvas":
      return linearizeCanvas(params.fileText)
    case "html":
      // Extraction blocks the main thread, so a page over the limit is never
      // extracted, even when a caller passes its source in directly
      if (isHtmlOrScriptTooLargeToRead(params)) return ""
      return extractHtmlVisibleText({
        html: params.fileText,
        maxBytes: MAX_INDEXED_CONTENT_BYTES,
      })
    case "image":
    case "pdf":
    case "text":
    case "script":
    case "other":
      return params.fileText
  }
}

/** The full parent folder of a vault-relative path, or "" at the vault root,
 *  where posix.dirname returns ".". */
const getParentFolder = (filePath: string): string => {
  return filePath.includes("/") ? posix.dirname(filePath) : ""
}

// ── Types ───────────────────────────────────────────────────────

/** A note path with its best-chunk distance from a vector KNN query. */
export type VectorHit = Readonly<{
  path: string
  distance: number
  chunkText: string
}>

export type SearchResult = {
  path: string
  title: string
  snippet: string
  score: number
  tags: string[]
  /** The `#tags` written in a note's body, each spelling once; absent when there are none. */
  body_tags?: string[]
  /** A note's top-level folder or a file's full parent folder, "" at the vault root. */
  folder: string
  type: string | null
  created?: string
  modified: string
  bytes: number
  leading_callout?: LeadingCallout
  kind: "note" | "file"
  extension?: string | undefined
}

export type HybridSearchResult = {
  results: SearchResult[]
  search_mode: "hybrid" | "fts"
  reranked: boolean
}

export type NoteMetadata = {
  path: string
  title: string
  tags: string[]
  /** The `#tags` written in the body, each spelling once; absent when there are none. */
  body_tags?: string[]
  related: string[]
  folder: string
  type: string | null
  created: string | null
  modified: string
  bytes: number
  properties: Record<string, unknown>
  leading_callout: LeadingCallout | null
}

export type TagCount = {
  tag: string
  count: number
}

export type PropertyKeyInfo = {
  key: string
  count: number
  sample_values: string[]
}

export type PropertyValueCount = {
  value: string
  count: number
}

export type VaultStats = {
  totalNotes: number
  untaggedNotes: number
  noPropertiesNotes: number
}

export type SearchFilters = {
  folder?: string | undefined
  tags?: string[] | undefined
  related?: string[] | undefined
  type?: string | undefined
  properties?: Record<string, string | number | boolean> | undefined
  created?: DateFilter | undefined
  modified?: DateFilter | undefined
}

export type NoteRow = {
  path: string
  title: string
  tags: string
  /** JSON array of every body-tag occurrence, in Obsidian's order. */
  body_tags: string
  related: string
  folder: string
  type: string | null
  created: string | null
  mtime: number
  properties: string
  leading_callout: string | null
  bytes: number
}

/** One tasks-table row as stored in SQLite: depends_on and tags are
 *  JSON-encoded arrays; dates are raw YYYY-MM-DD strings. */
export type TaskRow = {
  note_path: string
  line: number
  status_char: string
  status: TaskStatus
  description: string
  created: string | null
  scheduled: string | null
  start: string | null
  due: string | null
  done: string | null
  cancelled: string | null
  priority: TaskPriority | null
  recurrence: string | null
  on_completion: string | null
  task_id: string | null
  depends_on: string
  tags: string
  block_id: string | null
  heading: string | null
  folder: string
  depth: number
  parent_line: number | null
  parent_block_id: string | null
  subtask_done: number
  subtask_total: number
  is_kanban_task: number
  kanban_done_lanes: string | null
}

/** One task on the wire — snake_case multi-word fields match the JSON
 *  response shape. Every entry carries its attribution (path, folder,
 *  line) so a client never needs a follow-up read to locate it. Metadata
 *  the task doesn't have is omitted, never null: optional fields hold
 *  undefined, which JSON.stringify drops. */
export type TaskEntry = {
  path: string
  line: number
  status: TaskStatus
  status_char: string
  description: string
  heading?: string | undefined
  folder: string
  created?: string | undefined
  scheduled?: string | undefined
  start?: string | undefined
  due?: string | undefined
  done?: string | undefined
  cancelled?: string | undefined
  priority?: TaskPriority | undefined
  recurrence?: string | undefined
  on_completion?: string | undefined
  task_id?: string | undefined
  depends_on: string[]
  tags: string[]
  block_id?: string | undefined
  depth: number
  parent_block_id?: string | undefined
  subtask_progress?: SubtaskProgress | undefined
  is_kanban_task: boolean
  done_lanes?: string[] | undefined
}

/** Direct-children checklist progress, present only on tasks that have a
 *  checklist — an absent field means no checklist items. done counts
 *  status "done" only; cancelled children count toward total, not done.
 *  Counts are unaffected by the query's filters — progress is a property
 *  of the card, not of the query. */
type SubtaskProgress = { done: number; total: number }

/** Status filter vocabulary for listTasks. "not_done" (the default) covers
 *  todo + in_progress — the Tasks plugin's own `not done` semantics, which
 *  exclude cancelled tasks. */
export type TaskStatusFilter = "not_done" | "todo" | "in_progress" | "done" | "cancelled" | "all"

/** Date bounds for one date field — task dates and vault_search's
 *  created/modified filters. before/after are exclusive and on is an exact
 *  match — the Tasks plugin's query vocabulary. Bounds are YYYY-MM-DD: task
 *  dates and note created days compare lexicographically; modified bounds
 *  convert to server-local epoch-ms day boundaries. */
export type DateFilter = {
  before?: string | undefined
  on?: string | undefined
  after?: string | undefined
}

/** Priority filter value — the five explicit levels plus "none" for tasks
 *  with no priority signifier. */
export type TaskPriorityFilter = TaskPriority | "none"

/** Sort keys for listTasks. The five task dates and priority sort on the
 *  task's own metadata; note_mtime sorts on the owning note's modified time;
 *  position sorts by file path then line number (Kanban card order). */
export type TaskSortKey =
  "due" | "scheduled" | "start" | "created" | "done" | "priority" | "note_mtime" | "position"

/** listTasks response: tasks is the limit-capped page, total the full match
 *  count — so callers can tell "50 of 338" from "all 50". */
export type ListTasksResult = { total: number; tasks: TaskEntry[] }

/** One recalled memory entry on the wire. file + section feed directly back
 *  into vault_get_memory / vault_delete_memory; text is the raw entry
 *  markdown (wikilinks intact, continuation lines included). */
export type MemoryRecallEntry = {
  file: string
  section: string
  date: string
  text: string
}

/** memoryRecall response: entries is the limit-capped evidence set in
 *  ascending date order; total counts every entry that survived the
 *  relevance cut, so truncated = total > entries.length tells the client the
 *  set is incomplete (the least-relevant matches were dropped — never a date
 *  range). */
export type MemoryRecallResult = {
  entries: MemoryRecallEntry[]
  total: number
  truncated: boolean
  search_mode: "hybrid" | "fts"
  reranked: boolean
}

export type BacklinkEntry = { path: string; title: string; bytes: number }

export type OutgoingLinkEntry = {
  path: string
  title: string | null
  exists: boolean
  /** "note" for .md targets, "file" for resolved non-markdown files
   *  (.canvas, .base, images, etc.). Defaults to "note" for broken links. */
  kind: "note" | "file"
  bytes: number | null
  /** True when the link is broken and names a daily note not yet created:
   *  a target under the daily notes folder, or a date with no folder written
   *  in the daily-note format. The link resolves to that note once it exists, so it is not
   *  genuinely broken. */
  daily_note_forward_ref: boolean
}

// ── Link extraction ─────────────────────────────────────────────
//
// Links between notes are tracked in a `links` table (source → target)
// to power backlink queries, outgoing link lookups, and orphan detection.
// The link grammar — recognizing, parsing, and resolving links — lives in
// ../obsidian-markdown/links.ts; this section only composes it for indexing.
//
// Indexing flow:
//   1. links.extractFromBody() parses wikilinks ([[target]]) and markdown
//      links ([text](target) / ![alt](target)) from the note body (skipping fenced code
//      blocks and inline code spans); links.extractFromFrontmatter() adds
//      [[wikilinks]] from frontmatter property values (e.g. related:).
//   2. links.resolve() maps each raw target to a vault-relative path by trying
//      exact match → relative-to-source match → basename/shortest-path heuristic,
//      first in the link's own letter case, then with letter case folded.
//   3. upsertNote stores each link's resolved target beside its text. Unresolved
//      targets are stored as-is (raw text) for broken-link detection.
//   4. Each link re-resolves from its text when the files it could name change:
//      - adding a file new to the index re-resolves the links whose name
//        matches it, covering Obsidian's "link first, create later" workflow
//        and a shorter path that now wins the name;
//      - removing a file re-resolves the links that pointed at it.
//      A rename therefore ends where a rebuild would put each link, whichever
//      of its two events arrives first.
//   5. rebuildFromVault uses a two-pass approach: Pass 1 indexes all
//      notes without links (skipLinks), Pass 2 extracts links with the
//      complete path list so all targets can resolve.

/** "link" is typed in a note or a Canvas text card and resolves like one;
 *  "file-card" is a Canvas file card, stored as the exact path it names. */
type LinkKind = "link" | "file-card"

/** A "link" row's key without its link_kind, which re-resolution reads and updates. */
type StoredLink = { source: string; target: string; linkText: string }

/** Each background pass logs its own failure, so a caller may leave its promise unawaited. */
export type RebuildResult = {
  count: number
  embedding: Promise<void>
  bodyTags: Promise<void>
  /** Resolves once every PDF's text and vectors are published. Rejects only when a PDF's
   *  embedding failed; an extraction or publish failure is the PDF's own and is logged per file.
   *  The extractor holds the extractions until `pdfExtractor.startIndexing()`, which server.ts
   *  calls once it listens. */
  pdfPass: Promise<void>
}

/** A note's stored body tags, or none when the stored value is damaged: the
 *  note's next parse replaces it, and throwing here would fail every startup
 *  and the watcher's write of the note. */
const readStoredBodyTags = (
  params: { bodyTagsJson: string; path: string },
  logger: Logger,
): string[] => {
  const { bodyTagsJson, path } = params

  try {
    return parseStringArray(bodyTagsJson)
  } catch (error) {
    logger.warn("ignored damaged stored body tags", { path, error: describeError(error) })
    return []
  }
}

// ── Background embedding ────────────────────────────────────────

/** How long a background model call (a chunk's text, or a batch of memory
 *  entries) waits for running tool calls and prompts to finish.
 *  - A model call holds the JavaScript thread until it returns (see
 *    `embedText` in embedder.ts), so one made during a tool call delays that
 *    call by one inference.
 *  - The cap keeps a stream of overlapping calls from stalling the index for
 *    good: a tool call that runs longer than 5 seconds is delayed by one
 *    inference every 5 seconds, so a 30-second call pays for about six. */
const BACKGROUND_EMBED_MAX_WAIT_MS = 5000

/** How many chunks a note or file embed loop handles between yields to the
 *  event loop. A chunk whose text or vector is already stored makes no model
 *  call, so a long run of them would otherwise never let a tool call in; each
 *  such chunk costs up to about a tenth of a millisecond, so a run this long
 *  holds the thread for a few tens of milliseconds at most. */
const CHUNKS_PER_EVENT_LOOP_YIELD = 256

/** A stored chunk's content hash and the raw bytes of its vector. */
type StoredVectorRow = { content_hash: string; embedding: Buffer }

type StoredVectorLookup = {
  find: (hash: string) => Buffer | undefined
  remember: (hash: string, vectorBytes: Buffer) => void
}

/** The vectors one note or file already has, keyed by the content hash of
 *  their chunk text, so a chunk whose text moved to another position keeps
 *  its vector without a model call.
 *  - The rows are read at the first lookup. The caller skips a chunk whose text
 *    is unchanged at its own position without looking it up, so a job with no
 *    moved chunks reads no rows.
 *  - Vectors the model returns during the job are added, so repeated new text
 *    reaches the model once. */
const createStoredVectorLookup = (
  readStoredVectors: () => readonly StoredVectorRow[],
): StoredVectorLookup => {
  // Null until the first lookup reads the stored rows
  let vectorsByHash: Map<string, Buffer> | null = null

  const loadVectorsByHash = (): Map<string, Buffer> => {
    vectorsByHash ??= new Map(readStoredVectors().map((row) => [row.content_hash, row.embedding]))
    return vectorsByHash
  }

  return {
    find: (hash: string): Buffer | undefined => loadVectorsByHash().get(hash),
    remember: (hash: string, vectorBytes: Buffer): void => {
      loadVectorsByHash().set(hash, vectorBytes)
    },
  }
}

/** The note's `title` property when it is text, else its file name without `.md`. */
const resolveNoteTitle = (params: {
  frontmatter: Record<string, unknown>
  notePath: string
}): string => {
  const { frontmatter, notePath } = params
  return isString(frontmatter.title) ? frontmatter.title : basename(notePath, ".md")
}

// ── Factory ─────────────────────────────────────────────────────

export const createSearchIndex = (
  dbPath: string,
  embedder?: Embedder,
  reranker?: Reranker,
  options?: {
    /** A nonempty vault-relative folder enables direct-child memory entry indexing.
     *  Undefined skips the tables; an empty string creates tables with no entry operations. */
    memoryDir?: string | undefined
    /** When true, creates file_content + file_content_fts tables for
     *  full-text search of non-markdown file content (e.g. canvas). */
    fileToolsEnabled?: boolean | undefined
    /** Checkbox char → classified type from the Tasks plugin config; the
     *  built-in statuses when omitted. Captured once at boot and exposed as
     *  `statusRegistry`, so task writes classify with the same map the index
     *  did — a status-type change in the plugin needs a server restart. */
    statusRegistry?: ReadonlyMap<string, StatusClassification> | undefined
    /** Query-time overrides for hybridSearch (file-leg RRF weight, reranker
     *  kind prefix — defaults in hybrid-search.ts) plus the index-time
     *  enrichChunkMetadata, which changes stored chunk text and re-embeds
     *  every note when flipped. Omitted in production; the search-eval
     *  harness sets these to measure candidate values. */
    ranking?: queries.RankingTuning | undefined
  },
  // Most of the factory's complexity comes from its feature-gated
  // `condition ? db.prepare(…) : null` statements, not from branching logic.
  // eslint-disable-next-line complexity -- this function is over the limit; split it before adding a branch
) => {
  const memoryDir = options?.memoryDir
  const fileToolsEnabled = options?.fileToolsEnabled ?? false
  const statusRegistry = options?.statusRegistry ?? DEFAULT_STATUS_REGISTRY
  const db = new Database(dbPath)

  /** Group by JavaScript's client spelling: String(1e-7) is "1e-7",
   * while SQLite's CAST to TEXT produces "1.0e-07". */
  db.function("property_value_text", { deterministic: true }, (value: unknown): string => {
    return String(value)
  })

  // SQL tag predicates and query inputs use the same Obsidian case-folding rule.
  // A stored tag SQLite passes as a number or null is index damage, so it
  // throws the row parsers' error instead of folding into a tag the note was never given.
  db.function("fold_tag", { deterministic: true }, (value: unknown): string => {
    if (!isString(value)) {
      throw new IndexIntegrityError(`expected a string tag, got: ${JSON.stringify(value)}`)
    }
    return foldTag(value)
  })

  db.pragma("journal_mode = WAL")
  db.pragma("synchronous = NORMAL")
  // better-sqlite3 already defaults sqlite3_busy_timeout to 5000 ms at open;
  // stated explicitly so the retry contract survives refactors (e.g. a future
  // `timeout: 0` open option) and isn't re-flagged by audits as missing.
  // Caveat: the timeout doesn't protect a deferred transaction that reads
  // before its first write — its pinned WAL snapshot goes stale on a
  // concurrent commit and the write-lock upgrade fails instantly with
  // SQLITE_BUSY_SNAPSHOT. Write-first wraps (removeNote, removeNonMdFile) are
  // covered; a read-first wrap needs the .immediate() variant, which
  // upsertNote and upsertNonMdFile use.
  db.pragma("busy_timeout = 5000")
  sqliteVec.load(db)

  // FTS5 doesn't support ALTER TABLE ADD COLUMN. When opening a warm database
  // that lacks the names column, which every older schema lacks, drop the table
  // so the CREATE below rebuilds it with the new schema. rebuildFromVault
  // repopulates on every startup.
  const ftsColumns = db.prepare<unknown[], { name: string }>("PRAGMA table_info(notes_fts)").all()

  if (ftsColumns.length > 0 && !ftsColumns.some((column) => column.name === "names")) {
    db.exec("DROP TABLE notes_fts")
  }

  // The links primary key gained columns, which ALTER TABLE cannot add to a key.
  // A warm database whose links table lacks link_kind drops it, and the CREATE
  // below rebuilds it with idx_links_target and idx_links_name; rebuildFromVault
  // refills it at startup.
  const linkColumns = db.prepare<unknown[], { name: string }>("PRAGMA table_info(links)").all()

  if (linkColumns.length > 0 && !linkColumns.some((column) => column.name === "link_kind")) {
    db.exec("DROP TABLE links")
  }

  db.exec(`
    CREATE TABLE IF NOT EXISTS notes (
      path        TEXT PRIMARY KEY,
      title       TEXT,
      content     TEXT,
      tags        TEXT,
      related     TEXT,
      folder      TEXT,
      type        TEXT,
      created     TEXT,
      mtime       INTEGER,
      properties  TEXT,
      leading_callout TEXT,
      bytes       INTEGER NOT NULL DEFAULT 0,
      kanban_done_lanes TEXT,
      body_tags   TEXT NOT NULL DEFAULT '[]'
    );

    -- A search match joins back to its notes row by path. UNINDEXED keeps
    -- path out of keyword matching and saves index space. names holds the
    -- folded names EXACT_NAME_MATCH_SQL compares, and is UNINDEXED for the
    -- same reasons.
    CREATE VIRTUAL TABLE IF NOT EXISTS notes_fts USING fts5(
      path UNINDEXED, title, content, metadata, names UNINDEXED, tokenize='porter unicode61'
    );

    -- One row per link text in a source, so two spellings that reach one file
    -- re-resolve separately after a rename.
    -- - link_text is the target as written, without heading or alias; a file
    --   card's is its exact path.
    -- - link_kind is 'link' for a link typed in a note or a Canvas text card,
    --   and 'file-card' for a Canvas file card.
    -- - link_name is links.pathToLinkName(link_text) ('Folder/Real' gives
    --   'real'), the key an added file's names are looked up by.
    -- The defaults let an earlier release's (source, target) inserts succeed
    -- after a downgrade, each row keeping a distinct key. rebuildFromVault
    -- clears those rows when this release starts again.
    CREATE TABLE IF NOT EXISTS links (
      source    TEXT NOT NULL,
      target    TEXT NOT NULL,
      link_text TEXT NOT NULL DEFAULT '',
      link_kind TEXT NOT NULL DEFAULT 'link',
      link_name TEXT NOT NULL DEFAULT '',
      PRIMARY KEY (source, target, link_text, link_kind)
    );

    CREATE INDEX IF NOT EXISTS idx_links_target ON links(target);
    CREATE INDEX IF NOT EXISTS idx_links_name ON links(link_name);

    CREATE TABLE IF NOT EXISTS non_md_files (
      path      TEXT PRIMARY KEY,
      base_path TEXT NOT NULL,
      basename  TEXT NOT NULL,
      bytes     INTEGER
    );
    CREATE INDEX IF NOT EXISTS idx_non_md_base_path ON non_md_files(base_path);
    CREATE INDEX IF NOT EXISTS idx_non_md_basename ON non_md_files(basename);
    -- The letter-case-blind lookups compare with COLLATE NOCASE, which the
    -- BINARY indexes above cannot serve.
    CREATE INDEX IF NOT EXISTS idx_non_md_path_nocase ON non_md_files(path COLLATE NOCASE);
    CREATE INDEX IF NOT EXISTS idx_non_md_base_path_nocase ON non_md_files(base_path COLLATE NOCASE);
    CREATE INDEX IF NOT EXISTS idx_non_md_basename_nocase ON non_md_files(basename COLLATE NOCASE);

    CREATE TABLE IF NOT EXISTS tasks (
      note_path     TEXT NOT NULL,
      line          INTEGER NOT NULL,
      status_char   TEXT NOT NULL,
      status        TEXT NOT NULL,
      description   TEXT NOT NULL,
      created       TEXT,
      scheduled     TEXT,
      start         TEXT,
      due           TEXT,
      done          TEXT,
      cancelled     TEXT,
      priority      TEXT,
      recurrence    TEXT,
      on_completion TEXT,
      task_id       TEXT,
      depends_on    TEXT NOT NULL,
      tags          TEXT NOT NULL,
      block_id      TEXT,
      heading       TEXT,
      folder        TEXT NOT NULL,
      PRIMARY KEY (note_path, line)
    );
    CREATE INDEX IF NOT EXISTS idx_tasks_status ON tasks(status);
    CREATE INDEX IF NOT EXISTS idx_tasks_due ON tasks(due);

    -- Files this server moved to .trash/, for the retention sweep:
    -- - trash_key is the case-folded path, one row per physical file on
    --   case-insensitive mounts. On those, .trash/a.md and .trash/A.md are one
    --   file, so a delete landing at .trash/A.md replaces a stale .trash/a.md
    --   row instead of keeping a second row that could expire the file on
    --   the old row's date. On a case-sensitive mount the two names are two
    --   files sharing one key, so the file recorded first loses its row and
    --   is never swept.
    -- - trash_path keeps the exact spelling for filesystem operations.
    -- - file_identity is the landed file's identity, which the sweep matches
    --   before deleting; NULL on a row recorded before the column existed.
    -- No index: the table stays small and the sweep is a daily full scan.
    CREATE TABLE IF NOT EXISTS trash_entries (
      trash_key      TEXT PRIMARY KEY,
      trash_path     TEXT NOT NULL,
      trashed_at     INTEGER NOT NULL,
      file_identity  TEXT
    );
  `)

  // ── Vector tables (embedding pipeline) ────────────────────────
  // Created only when an embedder is provided — otherwise the search index
  // operates in FTS5-only mode with no model download or vector storage.
  if (embedder) {
    db.exec(`
      CREATE TABLE IF NOT EXISTS note_chunks (
        id           INTEGER PRIMARY KEY AUTOINCREMENT,
        note_path    TEXT NOT NULL,
        chunk_index  INTEGER NOT NULL,
        chunk_text   TEXT NOT NULL,
        content_hash TEXT NOT NULL,
        UNIQUE(note_path, chunk_index)
      );
      CREATE INDEX IF NOT EXISTS idx_note_chunks_path ON note_chunks(note_path);

      CREATE VIRTUAL TABLE IF NOT EXISTS note_vectors USING vec0(
        chunk_id  INTEGER PRIMARY KEY,
        embedding float[384]
      );
    `)
  }

  // ── Memory-entry tables (vault_memory_recall) ──────────────────
  // Created whenever a memory dir is configured: the entry rows and their FTS
  // index power the lexical leg, which must work even with embeddings off —
  // the same split as the always-on notes_fts vs the embedder-gated
  // note_chunks. Only the vector table additionally requires the embedder.
  //
  // No UNIQUE(file, entry_index): the hash reconcile in upsertMemoryEntries
  // UPDATEs indices in place as entries shift (memory appends insert at the
  // top of a section), and SQLite checks uniqueness per-statement — not
  // deferred — so mid-reconcile index collisions would be spurious errors.
  if (memoryDir !== undefined) {
    db.exec(`
      CREATE TABLE IF NOT EXISTS memory_entries (
        id           INTEGER PRIMARY KEY AUTOINCREMENT,
        file         TEXT NOT NULL,
        section      TEXT NOT NULL,
        entry_date   TEXT NOT NULL,
        entry_text   TEXT NOT NULL,
        entry_index  INTEGER NOT NULL,
        content_hash TEXT NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_memory_entries_file ON memory_entries(file);

      CREATE VIRTUAL TABLE IF NOT EXISTS memory_entries_fts USING fts5(
        entry_id UNINDEXED, file UNINDEXED, section, entry_text, tokenize='porter unicode61'
      );
    `)
    if (embedder) {
      // distance_metric=cosine (unlike note_vectors' L2 default): ordering is
      // identical on L2-normalized bge vectors, but memoryRecall's fallback
      // cut is a distance margin, which needs the interpretable cosine scale.
      db.exec(`
        CREATE VIRTUAL TABLE IF NOT EXISTS memory_entry_vectors USING vec0(
          entry_id  INTEGER PRIMARY KEY,
          embedding float[384] distance_metric=cosine
        );
      `)
    }
  }

  // ── File content tables (gated behind fileToolsEnabled) ──────
  // Non-markdown file content (e.g. linearized canvas text) stored in a
  // separate table from notes — different schema, no tags/properties/type.
  if (fileToolsEnabled) {
    db.exec(`
      CREATE TABLE IF NOT EXISTS file_content (
        path    TEXT PRIMARY KEY,
        title   TEXT NOT NULL,
        content TEXT NOT NULL,
        folder  TEXT NOT NULL,
        mtime   INTEGER NOT NULL,
        bytes   INTEGER NOT NULL
      );

      CREATE VIRTUAL TABLE IF NOT EXISTS file_content_fts USING fts5(
        path UNINDEXED, title, content, tokenize='porter unicode61'
      );
    `)
    if (embedder) {
      db.exec(`
        CREATE TABLE IF NOT EXISTS file_content_chunks (
          id           INTEGER PRIMARY KEY AUTOINCREMENT,
          file_path    TEXT NOT NULL,
          chunk_index  INTEGER NOT NULL,
          chunk_text   TEXT NOT NULL,
          content_hash TEXT NOT NULL,
          UNIQUE(file_path, chunk_index)
        );
        CREATE INDEX IF NOT EXISTS idx_file_content_chunks_path ON file_content_chunks(file_path);

        CREATE VIRTUAL TABLE IF NOT EXISTS file_content_vectors USING vec0(
          chunk_id  INTEGER PRIMARY KEY,
          embedding float[384]
        );
      `)
    }
  }

  // CREATE TABLE IF NOT EXISTS is a no-op on a pre-existing DB file, so a warm
  // database from before the `leading_callout` column was added would lack it
  // (and the upsert below would throw). Add it idempotently when absent. The
  // column is not FTS-indexed — the callout text already lives in `content`, so
  // it's searchable; this column only stores the parsed block for cheap retrieval.
  const noteColumns = db.prepare<unknown[], { name: string }>(`PRAGMA table_info(notes)`).all()

  if (!noteColumns.some((column) => column.name === "leading_callout")) {
    db.exec(`ALTER TABLE notes ADD COLUMN leading_callout TEXT`)
  }
  if (!noteColumns.some((column) => column.name === "bytes")) {
    db.exec(`ALTER TABLE notes ADD COLUMN bytes INTEGER NOT NULL DEFAULT 0`)
  }
  if (!noteColumns.some((column) => column.name === "kanban_done_lanes")) {
    db.exec(`ALTER TABLE notes ADD COLUMN kanban_done_lanes TEXT`)
  }
  // An earlier release leaves this column out of its inserts, so after a
  // downgrade the '[]' default is what lets those inserts succeed
  if (!noteColumns.some((column) => column.name === "body_tags")) {
    db.exec(`ALTER TABLE notes ADD COLUMN body_tags TEXT NOT NULL DEFAULT '[]'`)
  }

  // Same idempotent migration for tasks: depth/parent columns for sub-task
  // tracking.
  const taskColumns = db.prepare<unknown[], { name: string }>(`PRAGMA table_info(tasks)`).all()

  if (!taskColumns.some((column) => column.name === "depth")) {
    db.exec(`ALTER TABLE tasks ADD COLUMN depth INTEGER NOT NULL DEFAULT 0`)
  }
  if (!taskColumns.some((column) => column.name === "parent_line")) {
    db.exec(`ALTER TABLE tasks ADD COLUMN parent_line INTEGER`)
  }
  if (!taskColumns.some((column) => column.name === "parent_block_id")) {
    db.exec(`ALTER TABLE tasks ADD COLUMN parent_block_id TEXT`)
  }

  // Created after the parent_line migration — the column may not exist when
  // the base schema runs. Partial over child rows only, ordered to match the
  // subtask_progress aggregate's GROUP BY, so listTasks scans just this small
  // index instead of hash-aggregating the whole tasks table on every call.
  db.exec(
    `CREATE INDEX IF NOT EXISTS idx_tasks_parent_line
       ON tasks(note_path, parent_line) WHERE parent_line IS NOT NULL`,
  )

  // Same idempotent migration for non_md_files.bytes: a warm database from
  // before the column existed would fail the upsert. Nullable — NULL means
  // "not yet statted"; the startup rebuild backfills every row.
  const nonMdColumns = db
    .prepare<unknown[], { name: string }>(`PRAGMA table_info(non_md_files)`)
    .all()

  if (!nonMdColumns.some((column) => column.name === "bytes")) {
    db.exec(`ALTER TABLE non_md_files ADD COLUMN bytes INTEGER`)
  }

  // Same idempotent migration for trash_entries.file_identity. Nullable, and
  // never backfilled: a row recorded without it may already point at a file
  // that is not the one the server trashed, so the sweep keeps such files.
  const trashEntryColumns = db
    .prepare<unknown[], { name: string }>(`PRAGMA table_info(trash_entries)`)
    .all()

  if (!trashEntryColumns.some((column) => column.name === "file_identity")) {
    db.exec(`ALTER TABLE trash_entries ADD COLUMN file_identity TEXT`)
  }

  // Prepared statements are compiled once here and reused across all calls.
  // Each returned statement retains its compiled SQL; preparing inside an
  // operation would compile it again on every invocation.

  // Each notes_fts row has its notes row's rowid, so a write finds the FTS row
  // by rowid. The file_content tables below are paired the same way.
  // - FTS5 cannot index path. Finding the row by path scans the whole table, so
  //   a rebuild over thousands of notes or files would take time quadratic in
  //   their count.
  // - The rowids stay paired because the rebuild empties each pair of tables
  //   together and every other write goes through these statements.
  // - The upsert updates a row in place. INSERT OR REPLACE would give it a new
  //   rowid.
  const upsertNotesStmt = db.prepare<unknown[], { rowid: number }>(`
    INSERT INTO notes (path, title, content, tags, related, folder, type, created, mtime, properties, leading_callout, bytes, kanban_done_lanes, body_tags)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    ON CONFLICT (path) DO UPDATE SET
      title = excluded.title, content = excluded.content, tags = excluded.tags,
      related = excluded.related, folder = excluded.folder, type = excluded.type,
      created = excluded.created, mtime = excluded.mtime, properties = excluded.properties,
      leading_callout = excluded.leading_callout, bytes = excluded.bytes,
      kanban_done_lanes = excluded.kanban_done_lanes, body_tags = excluded.body_tags
    RETURNING rowid
  `)
  const deleteFtsStmt = db.prepare<[number]>(`DELETE FROM notes_fts WHERE rowid = ?`)
  const insertFtsStmt = db.prepare<{
    rowid: number
    path: string
    title: string
    content: string
    metadata: string
    names: string
  }>(
    `INSERT INTO notes_fts (rowid, path, title, content, metadata, names)
     VALUES (@rowid, @path, @title, @content, @metadata, @names)`,
  )
  const removeNotesStmt = db.prepare<[string], { rowid: number }>(
    `DELETE FROM notes WHERE path = ? RETURNING rowid`,
  )
  const deleteTasksStmt = db.prepare(`DELETE FROM tasks WHERE note_path = ?`)
  const insertTaskStmt = db.prepare(`
    INSERT INTO tasks (note_path, line, status_char, status, description,
      created, scheduled, start, due, done, cancelled,
      priority, recurrence, on_completion, task_id, depends_on, tags,
      block_id, heading, folder, depth, parent_line, parent_block_id)
    VALUES (@notePath, @line, @statusChar, @status, @description,
      @created, @scheduled, @start, @due, @done, @cancelled,
      @priority, @recurrence, @onCompletion, @taskId, @dependsOn, @tags,
      @blockId, @heading, @folder, @depth, @parentLine, @parentBlockId)
  `)
  const deleteLinksStmt = db.prepare(`DELETE FROM links WHERE source = ?`)
  // OR IGNORE keeps one row when a source writes the same link twice.
  const insertLinkStmt = db.prepare<{
    source: string
    target: string
    linkText: string
    linkKind: LinkKind
    linkName: string
  }>(
    `INSERT OR IGNORE INTO links (source, target, link_text, link_kind, link_name)
     VALUES (@source, @target, @linkText, @linkKind, @linkName)`,
  )
  const selectLinksToTargetStmt = db.prepare<[string], StoredLink>(
    `SELECT source, target, link_text AS linkText FROM links WHERE target = ? AND link_kind = 'link'`,
  )
  /** Takes the link names as a JSON array. */
  const selectLinksByNameStmt = db.prepare<[string], StoredLink>(
    `SELECT source, target, link_text AS linkText FROM links
     WHERE link_name IN (SELECT value FROM json_each(?)) AND link_kind = 'link'`,
  )
  // Each (source, link_text, link_kind) is inserted with one target, so a
  // source holds one row per link text and the new target never collides
  // with another row's key.
  const updateLinkTargetStmt = db.prepare<{
    resolvedTarget: string
    source: string
    target: string
    linkText: string
  }>(
    `UPDATE links SET target = @resolvedTarget
     WHERE source = @source AND target = @target AND link_text = @linkText AND link_kind = 'link'`,
  )
  const selectAllNotePathsStmt = db.prepare<unknown[], { path: string }>(`SELECT path FROM notes`)
  const selectNotePathStmt = db.prepare<[string], { path: string }>(
    `SELECT path FROM notes WHERE path = ?`,
  )
  const selectAllBodyTagsStmt = db.prepare<[], { path: string; body_tags: string }>(
    `SELECT path, body_tags FROM notes`,
  )
  const updateBodyTagsStmt = db.prepare(`UPDATE notes SET body_tags = ? WHERE path = ?`)
  const selectBodyTagsStmt = db.prepare<[string], { body_tags: string }>(
    `SELECT body_tags FROM notes WHERE path = ?`,
  )

  /** Note paths cached for resolving canvas links. Note upserts, removals, rebuild resets and
   *  rebuild rollbacks clear the cache. */
  let cachedNotePathsForCanvasLinks: readonly string[] | undefined
  const getNotePathsForCanvasLinks = (): readonly string[] => {
    if (cachedNotePathsForCanvasLinks) return cachedNotePathsForCanvasLinks

    const notePaths = selectAllNotePathsStmt.all().map((note) => note.path)
    cachedNotePathsForCanvasLinks = notePaths
    return notePaths
  }

  // ── Non-markdown file awareness ────────────────────────────────
  //
  // Obsidian resolves extensionless wikilinks (e.g. [[Trip Route]]) against
  // ALL vault files, not just .md. The non_md_files table tracks non-markdown
  // file paths so unresolved link targets can be checked against it before
  // being counted as broken. Populated during rebuildFromVault, maintained
  // incrementally by the file watcher.

  const upsertNonMdFileStmt = db.prepare(
    `INSERT OR REPLACE INTO non_md_files (path, base_path, basename, bytes) VALUES (?, ?, ?, ?)`,
  )
  const selectNonMdPathStmt = db.prepare<[string], { path: string }>(
    `SELECT path FROM non_md_files WHERE path = ?`,
  )
  const deleteNonMdFileStmt = db.prepare(`DELETE FROM non_md_files WHERE path = ?`)
  /** Direct path match for targets that already include a non-md extension
   *  (e.g. `[[photo.png]]`, `![[diagram.svg]]`). */
  const resolveNonMdByFullPathStmt = db.prepare<[string], { path: string }>(
    `SELECT path FROM non_md_files WHERE path = ? LIMIT 1`,
  )
  /** The multi-match resolution queries (resolveNonMdByBasePath, ByBasename,
   *  ByBasePathSuffix, ByFullPathSuffix) all ORDER BY length(path), path so
   *  the shortest path wins deterministically — matching links.resolve's
   *  note-resolution heuristic. */
  const resolveNonMdByBasePathStmt = db.prepare<[string], { path: string }>(
    `SELECT path FROM non_md_files WHERE base_path = ? ORDER BY length(path), path LIMIT 1`,
  )
  const resolveNonMdByBasenameStmt = db.prepare<[string], { path: string }>(
    `SELECT path FROM non_md_files WHERE basename = ? ORDER BY length(path), path LIMIT 1`,
  )
  /** The folded-case twins of the three equality queries above, for the
   *  second resolution pass. NOCASE folds ASCII letters only, matching
   *  links.resolveAsset's folded pass. The collation applies to the comparison
   *  alone, so ORDER BY stays BINARY like links.resolveAsset's shortestOf, and
   *  two files that differ only in letter case resolve the same way in both. */
  const resolveNonMdByFullPathIgnoringCaseStmt = db.prepare<[string], { path: string }>(
    `SELECT path FROM non_md_files WHERE path = ? COLLATE NOCASE ORDER BY length(path), path LIMIT 1`,
  )
  const resolveNonMdByBasePathIgnoringCaseStmt = db.prepare<[string], { path: string }>(
    `SELECT path FROM non_md_files WHERE base_path = ? COLLATE NOCASE ORDER BY length(path), path LIMIT 1`,
  )
  const resolveNonMdByBasenameIgnoringCaseStmt = db.prepare<[string], { path: string }>(
    `SELECT path FROM non_md_files WHERE basename = ? COLLATE NOCASE ORDER BY length(path), path LIMIT 1`,
  )
  /** Suffix-path match: finds non-md files whose base_path ends with the target
   *  (preserving folder segments). Mirrors links.resolveAsset's stem-suffix
   *  tier. LIKE ignores ASCII letter case, so this and the full-path suffix
   *  query below match in either letter case. ESCAPE clause prevents `_` and
   *  `%` in the target from acting as LIKE wildcards. */
  const resolveNonMdByBasePathSuffixStmt = db.prepare<[string], { path: string }>(
    `SELECT path FROM non_md_files WHERE base_path LIKE '%/' || ? ESCAPE '\\' ORDER BY length(path), path LIMIT 1`,
  )
  /** Full-filename suffix matches precede stem matches, so photo.png beats photo.png.canvas.
   *  Escape LIKE wildcards as in the base-path suffix query. */
  const resolveNonMdByFullPathSuffixStmt = db.prepare<[string], { path: string }>(
    `SELECT path FROM non_md_files WHERE path LIKE '%/' || ? ESCAPE '\\' ORDER BY length(path), path LIMIT 1`,
  )
  // ── File content prepared statements (conditional on fileToolsEnabled) ──
  // Each file_content_fts row has its file_content row's rowid, as the comment
  // above upsertNotesStmt explains.
  const upsertFileContentStmt = fileToolsEnabled
    ? db.prepare<
        {
          path: string
          title: string
          content: string
          folder: string
          mtime: number
          bytes: number
        },
        { rowid: number }
      >(
        `INSERT INTO file_content (path, title, content, folder, mtime, bytes)
         VALUES (@path, @title, @content, @folder, @mtime, @bytes)
         ON CONFLICT (path) DO UPDATE SET
           title = excluded.title, content = excluded.content, folder = excluded.folder,
           mtime = excluded.mtime, bytes = excluded.bytes
         RETURNING rowid`,
      )
    : null
  const deleteFileContentStmt = fileToolsEnabled
    ? db.prepare<[string], { rowid: number }>(
        `DELETE FROM file_content WHERE path = ? RETURNING rowid`,
      )
    : null
  const deleteFileContentFtsStmt = fileToolsEnabled
    ? db.prepare<[number]>(`DELETE FROM file_content_fts WHERE rowid = ?`)
    : null
  const insertFileContentFtsStmt = fileToolsEnabled
    ? db.prepare<[number, string, string, string]>(
        `INSERT INTO file_content_fts (rowid, path, title, content) VALUES (?, ?, ?, ?)`,
      )
    : null
  // The folder predicate runs before ORDER BY/LIMIT so a folder-scoped search
  // sees every in-folder match, not just those that rank inside the candidate
  // window vault-wide; callers bind "%" when no folder filter applies.
  const searchFileContentFtsStmt = fileToolsEnabled
    ? db.prepare<
        [number, string, string, number],
        {
          path: string
          title: string
          folder: string
          mtime: number
          bytes: number
          snippet: string
        }
      >(
        `SELECT fc.path, fc.title, fc.folder, fc.mtime, fc.bytes,
                snippet(file_content_fts, 2, '', '', '...', ?) as snippet
         FROM file_content_fts
         JOIN file_content fc ON fc.path = file_content_fts.path
         WHERE file_content_fts MATCH ?
           AND fc.path LIKE ? ESCAPE '\\'
         ORDER BY rank, fc.path LIMIT ?`,
      )
    : null
  const selectFileContentMetadataStmt = fileToolsEnabled
    ? db.prepare<
        [string],
        {
          path: string
          title: string
          folder: string
          mtime: number
          bytes: number
        }
      >("SELECT path, title, folder, mtime, bytes FROM file_content WHERE path = ?")
    : null

  /** Pending embeddings retain their source write's symbol because content and mtime can repeat.
   *  - upsertNote and upsertFileContent replace the path's symbol after successful writes.
   *  - removeNote and removeFileContent remove it after successful deletes.
   *  - rebuildFromVault clears every symbol before rebuilding and on transaction rollback. */
  const sourceVersions = new Map<string, symbol>()
  const isCurrentSourceVersion = (
    params: { sourcePath: string; sourceVersion: symbol },
    logger: Logger,
  ): boolean => {
    const { sourcePath, sourceVersion } = params
    const currentVersion = sourceVersions.get(sourcePath)

    if (currentVersion === sourceVersion) return true

    logger.debug("skipped obsolete embedding", { path: sourcePath })
    return false
  }

  // ── Vector prepared statements (conditional on embedder) ──────
  const upsertChunkStmt = embedder
    ? db.prepare(
        `INSERT OR REPLACE INTO note_chunks (note_path, chunk_index, chunk_text, content_hash)
         VALUES (@note_path, @chunk_index, @chunk_text, @content_hash)`,
      )
    : null
  const selectChunkHashesStmt = embedder
    ? db.prepare<unknown[], { chunk_index: number; content_hash: string }>(
        `SELECT chunk_index, content_hash FROM note_chunks WHERE note_path = ?`,
      )
    : null
  const selectChunkIdStmt = embedder
    ? db.prepare<[string, number], { id: number }>(
        `SELECT id FROM note_chunks WHERE note_path = ? AND chunk_index = ?`,
      )
    : null
  const deleteStaleChunksStmt = embedder
    ? db.prepare(`DELETE FROM note_chunks WHERE note_path = ? AND chunk_index >= ?`)
    : null
  /** All vec0 primary-key binds use BigInt to retain INTEGER type;
   * better-sqlite3 binds numbers as REAL, which vec0 rejects on insert. */
  const insertVectorStmt = embedder
    ? db.prepare(`INSERT INTO note_vectors (chunk_id, embedding) VALUES (?, ?)`)
    : null
  const deleteVectorByChunkIdStmt = embedder
    ? db.prepare(`DELETE FROM note_vectors WHERE chunk_id = ?`)
    : null
  const deleteVectorsForNoteStmt = embedder
    ? db.prepare(
        `DELETE FROM note_vectors WHERE chunk_id IN (SELECT id FROM note_chunks WHERE note_path = ?)`,
      )
    : null
  const deleteChunksForNoteStmt = embedder
    ? db.prepare(`DELETE FROM note_chunks WHERE note_path = ?`)
    : null
  const deleteStaleVectorsStmt = embedder
    ? db.prepare(
        `DELETE FROM note_vectors WHERE chunk_id IN (SELECT id FROM note_chunks WHERE note_path = ? AND chunk_index >= ?)`,
      )
    : null
  const selectNoteVectorsStmt = embedder
    ? db.prepare<[string], StoredVectorRow>(
        `SELECT chunk.content_hash, vector.embedding
         FROM note_chunks AS chunk
         JOIN note_vectors AS vector ON vector.chunk_id = chunk.id
         WHERE chunk.note_path = ?`,
      )
    : null

  // ── File content vector prepared statements (conditional on fileToolsEnabled + embedder) ──
  const fileContentVectorEnabled = fileToolsEnabled && Boolean(embedder)
  const upsertFileChunkStmt = fileContentVectorEnabled
    ? db.prepare(
        `INSERT OR REPLACE INTO file_content_chunks (file_path, chunk_index, chunk_text, content_hash)
         VALUES (@file_path, @chunk_index, @chunk_text, @content_hash)`,
      )
    : null
  const selectFileChunkHashesStmt = fileContentVectorEnabled
    ? db.prepare<unknown[], { chunk_index: number; content_hash: string }>(
        `SELECT chunk_index, content_hash FROM file_content_chunks WHERE file_path = ?`,
      )
    : null
  const selectFileChunkIdStmt = fileContentVectorEnabled
    ? db.prepare<[string, number], { id: number }>(
        `SELECT id FROM file_content_chunks WHERE file_path = ? AND chunk_index = ?`,
      )
    : null
  const deleteStaleFileChunksStmt = fileContentVectorEnabled
    ? db.prepare(`DELETE FROM file_content_chunks WHERE file_path = ? AND chunk_index >= ?`)
    : null
  const insertFileVectorStmt = fileContentVectorEnabled
    ? db.prepare(`INSERT INTO file_content_vectors (chunk_id, embedding) VALUES (?, ?)`)
    : null
  const deleteFileVectorByChunkIdStmt = fileContentVectorEnabled
    ? db.prepare(`DELETE FROM file_content_vectors WHERE chunk_id = ?`)
    : null
  const deleteFileVectorsForPathStmt = fileContentVectorEnabled
    ? db.prepare(
        `DELETE FROM file_content_vectors WHERE chunk_id IN (SELECT id FROM file_content_chunks WHERE file_path = ?)`,
      )
    : null
  const deleteFileChunksForPathStmt = fileContentVectorEnabled
    ? db.prepare(`DELETE FROM file_content_chunks WHERE file_path = ?`)
    : null
  const deleteStaleFileVectorsStmt = fileContentVectorEnabled
    ? db.prepare(
        `DELETE FROM file_content_vectors WHERE chunk_id IN (SELECT id FROM file_content_chunks WHERE file_path = ? AND chunk_index >= ?)`,
      )
    : null
  const selectFileVectorsStmt = fileContentVectorEnabled
    ? db.prepare<[string], StoredVectorRow>(
        `SELECT chunk.content_hash, vector.embedding
         FROM file_content_chunks AS chunk
         JOIN file_content_vectors AS vector ON vector.chunk_id = chunk.id
         WHERE chunk.file_path = ?`,
      )
    : null
  // Reads the processed content from file_content for embedding.
  const selectFileContentForEmbeddingStmt = fileContentVectorEnabled
    ? db.prepare<[string], { title: string; content: string }>(
        "SELECT title, content FROM file_content WHERE path = ?",
      )
    : null

  // ── Memory-entry prepared statements (conditional on memoryDir) ──
  const insertMemoryEntryStmt = memoryDir
    ? db.prepare(
        `INSERT INTO memory_entries (file, section, entry_date, entry_text, entry_index, content_hash)
         VALUES (@file, @section, @entry_date, @entry_text, @entry_index, @content_hash)`,
      )
    : null
  const updateMemoryEntryIndexStmt = memoryDir
    ? db.prepare(`UPDATE memory_entries SET entry_index = ? WHERE id = ?`)
    : null
  const selectMemoryEntryHashesStmt = memoryDir
    ? db.prepare<[string], { id: number; content_hash: string }>(
        `SELECT id, content_hash FROM memory_entries WHERE file = ? ORDER BY entry_index`,
      )
    : null
  const selectMemoryEntriesForFileStmt = memoryDir
    ? db.prepare<[string], { id: number; section: string; entry_text: string }>(
        `SELECT id, section, entry_text FROM memory_entries WHERE file = ?`,
      )
    : null
  const deleteMemoryEntryByIdStmt = memoryDir
    ? db.prepare(`DELETE FROM memory_entries WHERE id = ?`)
    : null
  const deleteMemoryEntriesForFileStmt = memoryDir
    ? db.prepare(`DELETE FROM memory_entries WHERE file = ?`)
    : null
  const deleteMemoryFtsForFileStmt = memoryDir
    ? db.prepare(`DELETE FROM memory_entries_fts WHERE file = ?`)
    : null
  const insertMemoryFtsStmt = memoryDir
    ? db.prepare(
        `INSERT INTO memory_entries_fts (entry_id, file, section, entry_text)
         VALUES (@entry_id, @file, @section, @entry_text)`,
      )
    : null
  const selectDistinctMemoryFilesStmt = memoryDir
    ? db.prepare<[], { file: string }>(`SELECT DISTINCT file FROM memory_entries`)
    : null
  // Vector side — additionally requires the embedder.
  const selectUnembeddedMemoryEntriesStmt =
    memoryDir && embedder
      ? db.prepare<[string], { id: number; file: string; section: string; entry_text: string }>(
          `SELECT id, file, section, entry_text FROM memory_entries
           WHERE file = ? AND id NOT IN (SELECT entry_id FROM memory_entry_vectors)
           ORDER BY id`,
        )
      : null
  const insertMemoryVectorStmt =
    memoryDir && embedder
      ? db.prepare(`INSERT INTO memory_entry_vectors (entry_id, embedding) VALUES (?, ?)`)
      : null
  const deleteMemoryVectorByEntryIdStmt =
    memoryDir && embedder ? db.prepare(`DELETE FROM memory_entry_vectors WHERE entry_id = ?`) : null
  const deleteMemoryVectorsForFileStmt =
    memoryDir && embedder
      ? db.prepare(
          `DELETE FROM memory_entry_vectors WHERE entry_id IN (SELECT id FROM memory_entries WHERE file = ?)`,
        )
      : null
  const deleteOrphanNoteVectorsStmt = embedder
    ? db.prepare("DELETE FROM note_vectors WHERE chunk_id NOT IN (SELECT id FROM note_chunks)")
    : null
  const deleteOrphanFileVectorsStmt = fileContentVectorEnabled
    ? db.prepare(
        "DELETE FROM file_content_vectors WHERE chunk_id NOT IN (SELECT id FROM file_content_chunks)",
      )
    : null
  const deleteOrphanMemoryVectorsStmt =
    memoryDir && embedder
      ? db.prepare(
          "DELETE FROM memory_entry_vectors WHERE entry_id NOT IN (SELECT id FROM memory_entries)",
        )
      : null

  const selectAllNoteChunkPathsStmt = embedder
    ? db.prepare<[], { note_path: string }>("SELECT DISTINCT note_path FROM note_chunks")
    : null
  const selectAllFileContentPathsStmt = fileContentVectorEnabled
    ? db.prepare<[], { path: string }>("SELECT path FROM file_content")
    : null
  const selectAllFileChunkPathsStmt = fileContentVectorEnabled
    ? db.prepare<[], { file_path: string }>("SELECT DISTINCT file_path FROM file_content_chunks")
    : null

  // Query side — memoryRecall's two retrieval legs, each returning whole
  // rows (the tie-break JOIN already reads memory_entries, so a separate
  // per-row hydration lookup would re-read the same data).
  // Every retrieval leg (FTS, KNN, memory, file content) orders ties by a
  // stable content key (path, then chunk or entry position) — equal scores
  // otherwise arrive in insertion order, which changes across index rebuilds
  // and would flip fused rankings.
  const memoryFtsSearchStmt = memoryDir
    ? db.prepare<[string], queries.MemoryEntryRow>(
        `SELECT me.id, me.file, me.section, me.entry_date, me.entry_text, me.entry_index
         FROM memory_entries_fts
         JOIN memory_entries me ON me.id = memory_entries_fts.entry_id
         WHERE memory_entries_fts MATCH ?
         ORDER BY rank, me.file, me.entry_index`,
      )
    : null
  const memoryKnnStmt =
    memoryDir && embedder
      ? db.prepare<unknown[], queries.MemoryEntryVectorHitRow>(
          `SELECT me.id, me.file, me.section, me.entry_date, me.entry_text, me.entry_index, mev.distance
           FROM memory_entry_vectors mev
           JOIN memory_entries me ON me.id = mev.entry_id
           WHERE mev.embedding MATCH ?
             AND mev.k = ?
           ORDER BY mev.distance, me.file, me.entry_index`,
        )
      : null

  /** The entry_id IN (...) constraint limits this KNN to the requested file's entries.
   *  - entry_id is the vec0 rowid, so sqlite-vec applies the constraint inside the KNN query.
   *  - Without it, closer entries from other files could take all k rows. */
  const memoryKnnInFileStmt =
    memoryDir && embedder
      ? db.prepare<unknown[], queries.MemoryEntryVectorHitRow>(
          `SELECT me.id, me.file, me.section, me.entry_date, me.entry_text, me.entry_index, mev.distance
           FROM memory_entry_vectors mev
           JOIN memory_entries me ON me.id = mev.entry_id
           WHERE mev.embedding MATCH ?
             AND mev.k = ?
             AND mev.entry_id IN (
               SELECT id FROM memory_entries WHERE file = ?
             )
           ORDER BY mev.distance, me.file, me.entry_index`,
        )
      : null

  // ── Vector query statements ─────────────────────────────────────
  /** KNN search — finds the k nearest chunks to a query embedding. */
  const knnSearchStmt = embedder
    ? db.prepare<unknown[], { note_path: string; chunk_text: string; distance: number }>(
        `SELECT nc.note_path, nc.chunk_text, nv.distance
         FROM note_vectors nv
         JOIN note_chunks nc ON nc.id = nv.chunk_id
         WHERE nv.embedding MATCH ?
           AND nv.k = ?
         ORDER BY nv.distance, nc.note_path, nc.chunk_index`,
      )
    : null

  // The chunk_id IN (...) constraint limits this KNN to the folder's chunks.
  // - chunk_id is the vec0 rowid, so sqlite-vec applies the constraint inside the KNN query.
  // - Without it, closer chunks outside the folder could take all k rows.
  const knnSearchInFolderStmt = embedder
    ? db.prepare<unknown[], { note_path: string; chunk_text: string; distance: number }>(
        `SELECT nc.note_path, nc.chunk_text, nv.distance
         FROM note_vectors nv
         JOIN note_chunks nc ON nc.id = nv.chunk_id
         WHERE nv.embedding MATCH ?
           AND nv.k = ?
           AND nv.chunk_id IN (
             SELECT id FROM note_chunks WHERE note_path LIKE ? ESCAPE '\\'
           )
         ORDER BY nv.distance, nc.note_path, nc.chunk_index`,
      )
    : null

  /** First chunk text for a note — used by the reranker to score FTS-only
   *  results that have no vector hit. Chunk 0 contains the title + intro. */
  const selectFirstChunkStmt = embedder
    ? db.prepare<[string], { chunk_text: string }>(
        `SELECT chunk_text FROM note_chunks WHERE note_path = ? AND chunk_index = 0`,
      )
    : null

  /** KNN search over file content vectors — finds the k nearest file chunks. */
  const fileContentKnnSearchStmt = fileContentVectorEnabled
    ? db.prepare<unknown[], { file_path: string; chunk_text: string; distance: number }>(
        `SELECT fc.file_path, fc.chunk_text, fv.distance
         FROM file_content_vectors fv
         JOIN file_content_chunks fc ON fc.id = fv.chunk_id
         WHERE fv.embedding MATCH ?
           AND fv.k = ?
         ORDER BY fv.distance, fc.file_path, fc.chunk_index`,
      )
    : null

  // Folder-scoped variant, limited to the folder's chunks like knnSearchInFolderStmt.
  const fileContentKnnSearchInFolderStmt = fileContentVectorEnabled
    ? db.prepare<unknown[], { file_path: string; chunk_text: string; distance: number }>(
        `SELECT fc.file_path, fc.chunk_text, fv.distance
         FROM file_content_vectors fv
         JOIN file_content_chunks fc ON fc.id = fv.chunk_id
         WHERE fv.embedding MATCH ?
           AND fv.k = ?
           AND fv.chunk_id IN (
             SELECT id FROM file_content_chunks WHERE file_path LIKE ? ESCAPE '\\'
           )
         ORDER BY fv.distance, fc.file_path, fc.chunk_index`,
      )
    : null

  /** First chunk text for a file — reranker fallback for FTS-only file hits. */
  const selectFirstFileChunkStmt = fileContentVectorEnabled
    ? db.prepare<[string], { chunk_text: string }>(
        `SELECT chunk_text FROM file_content_chunks WHERE file_path = ? AND chunk_index = 0`,
      )
    : null

  /** Metadata lookup for notes found only via vector search. */
  const selectNoteMetadataStmt = db.prepare<[string], NoteRow>(
    `SELECT ${NOTE_METADATA_COLUMNS_SQL} FROM notes WHERE path = ?`,
  )

  /** The first walk over every tier that resolveNonMarkdownFile describes. The
   *  equality queries keep the link's letter case, and the two LIKE suffix
   *  queries ignore ASCII letter case. */
  const resolveNonMarkdownFileInExactCase = (params: {
    target: string
    relativeTarget: string | null
  }): string | null => {
    const { target, relativeTarget } = params

    // ── Full-filename family: exact → relative → path suffix ──

    // Exact path match for targets that already include a non-md extension
    // (e.g. [[photo.png]], ![[diagram.svg]]).
    const fullPathMatch = resolveNonMdByFullPathStmt.get(target)

    if (fullPathMatch) return fullPathMatch.path

    // Relative-to-source match ("path from current file"), e.g.
    // ![x](../assets/photo.png).
    if (relativeTarget) {
      const relativeFullPathMatch = resolveNonMdByFullPathStmt.get(relativeTarget)

      if (relativeFullPathMatch) return relativeFullPathMatch.path
    }

    // Path-suffix match ("photo.png", "assets/photo.png") — Obsidian's
    // shortest-path format for assets in a deeper folder.
    const fullPathSuffixMatch = resolveNonMdByFullPathSuffixStmt.get(escapeLikeWildcards(target))

    if (fullPathSuffixMatch) return fullPathSuffixMatch.path

    // ── Stem family: exact → relative → suffix/basename ──

    // Exact base_path match ("path from vault folder")
    const basePathMatch = resolveNonMdByBasePathStmt.get(target)

    if (basePathMatch) return basePathMatch.path

    // Relative-to-source match for extensionless targets
    // (e.g. [[../boards/Trip Route]]).
    if (relativeTarget) {
      const relativeBasePathMatch = resolveNonMdByBasePathStmt.get(relativeTarget)

      if (relativeBasePathMatch) return relativeBasePathMatch.path
    }

    // Basename / suffix-path match (Obsidian's shortest-path resolution).
    // When the target includes folder segments (e.g. "views/Inventory"),
    // preserve them in the match — only strip to pure basename when the
    // target is already a bare name. Mirrors links.resolveAsset's endsWith check.
    if (target.includes("/")) {
      const basePathSuffixMatch = resolveNonMdByBasePathSuffixStmt.get(escapeLikeWildcards(target))
      return basePathSuffixMatch?.path ?? null
    }
    const basenameMatch = resolveNonMdByBasenameStmt.get(target)
    return basenameMatch?.path ?? null
  }

  /** The second, folded-case walk: the exact, relative and stem comparisons
   *  with ASCII letter case folded. The suffix tiers already ignore ASCII letter
   *  case through SQLite's LIKE, so their first miss stands and they are not
   *  repeated. */
  const resolveNonMarkdownFileIgnoringCase = (params: {
    target: string
    relativeTarget: string | null
  }): string | null => {
    const { target, relativeTarget } = params

    // ── Full-filename family: exact → relative ──

    const fullPathMatch = resolveNonMdByFullPathIgnoringCaseStmt.get(target)

    if (fullPathMatch) return fullPathMatch.path

    if (relativeTarget) {
      const relativeFullPathMatch = resolveNonMdByFullPathIgnoringCaseStmt.get(relativeTarget)

      if (relativeFullPathMatch) return relativeFullPathMatch.path
    }

    // ── Stem family: exact → relative → basename ──

    const basePathMatch = resolveNonMdByBasePathIgnoringCaseStmt.get(target)

    if (basePathMatch) return basePathMatch.path

    if (relativeTarget) {
      const relativeBasePathMatch = resolveNonMdByBasePathIgnoringCaseStmt.get(relativeTarget)

      if (relativeBasePathMatch) return relativeBasePathMatch.path
    }

    // A target with folder segments ends at the base-path suffix tier, which
    // already folded case and missed.
    if (target.includes("/")) return null

    const basenameMatch = resolveNonMdByBasenameIgnoringCaseStmt.get(target)
    return basenameMatch?.path ?? null
  }

  /** Resolves a wikilink target to a known non-markdown file path, or null
   *  when no match is found. Handles both extensionless targets ([[Trip Route]]
   *  → Trip Route.canvas) and explicit-extension targets ([[photo.png]],
   *  ![img](attachments/photo.png)) in every form Obsidian resolves — exact
   *  path, relative to the source note, and basename/shortest path. SQL twin
   *  of links.resolveAsset, which runs the same tiers in the same order over
   *  an array of paths.
   *
   *  Resolution tiers fall into two families by what they match against, and
   *  the full-filename family runs first:
   *  - The full-filename family queries the path column as-is.
   *  - The stem family queries the extension-stripped base_path/basename
   *    columns.
   *  - One target can match in both families. A multi-dot filename's stem
   *    keeps its inner dots ("photo.png.canvas" → base_path "photo.png"), so
   *    [[photo.png]] can stem-match a different file. Running full-filename
   *    first makes it prefer a/photo.png, and the stem tiers still resolve it
   *    when only photo.png.canvas exists, as Obsidian's
   *    [[Trip Route]] → Trip Route.canvas stem matching does.
   *  - An extensionless target can match in both too: the full-filename tiers
   *    hit an extensionless file (LICENSE, Dockerfile) by exact path or path
   *    suffix, and the stem tiers hit any file whose extension-stripped name
   *    matches.
   *
   *  The exact, relative and stem tiers run with exact letter case first, and
   *  the two path-suffix tiers ignore ASCII letter case, as LIKE does. Only
   *  when every tier misses do the exact, relative and stem comparisons run
   *  again with ASCII letter case folded. A target over the link-target limit
   *  resolves to null, as in links.resolveAsset. */
  const resolveNonMarkdownFile = (params: {
    target: string
    sourcePath?: string
  }): string | null => {
    const { target, sourcePath } = params

    if (!links.isWithinLinkTargetLimit(target)) return null

    const relativeTarget = sourcePath ? links.joinToSourceFolder(sourcePath, target) : null

    return (
      resolveNonMarkdownFileInExactCase({ target, relativeTarget }) ??
      resolveNonMarkdownFileIgnoringCase({ target, relativeTarget })
    )
  }

  /** A note wins over a non-markdown file, and an unresolved link keeps its text as the target. */
  const resolveLinkTarget = (params: {
    linkText: string
    notePaths: readonly string[]
    sourcePath: string
  }): string => {
    const { linkText, notePaths, sourcePath } = params

    return (
      links.resolve({ target: linkText, allPaths: notePaths, sourcePath }) ??
      resolveNonMarkdownFile({ target: linkText, sourcePath }) ??
      linkText
    )
  }

  const insertLink = (params: {
    source: string
    target: string
    linkText: string
    linkKind: LinkKind
  }): void => {
    insertLinkStmt.run({ ...params, linkName: links.pathToLinkName(params.linkText) })
  }

  /** Stores the links typed in one note, or in one canvas's text cards, as
   *  "link" rows. They all resolve against the one `notePaths` list, and
   *  links.resolve caches folded paths per list, so it folds that list only
   *  once. */
  const insertTypedLinks = (params: {
    source: string
    linkTexts: readonly string[]
    notePaths: readonly string[]
  }): void => {
    const { source, linkTexts, notePaths } = params

    for (const linkText of linkTexts) {
      insertLink({
        source,
        target: resolveLinkTarget({ linkText, notePaths, sourcePath: source }),
        linkText,
        linkKind: "link",
      })
    }
  }

  /** Re-resolves "link" rows from their text and updates each row whose target
   *  changes. Call it inside the write that added or removed a file, after that
   *  write's own changes. */
  const reResolveLinks = (storedLinks: readonly StoredLink[]): void => {
    if (storedLinks.length === 0) return

    // Read here rather than from getNotePathsForCanvasLinks' cache, so the
    // paths include the note the triggering write just added or removed.
    // Every link resolves against this one list, so links.resolve folds it
    // only once.
    const notePaths = selectAllNotePathsStmt.all().map((note) => note.path)
    // Only the relative tiers read a link's source, and only its folder, so one
    // answer serves every link with the same text from the same folder.
    const resolvedTargets = new Map<string, string>()
    for (const { source, target, linkText } of storedLinks) {
      // The key joins the folder and the link text with a NUL:
      // - A vault path holds no NUL, so the first NUL ends the folder and two
      //   pairs never share a key.
      // - The folder (at most 4,095 bytes), the NUL and the link text (at most
      //   10,236 bytes) total at most 14,332 characters, since a string has
      //   no more UTF-16 units than UTF-8 bytes. V8 hashes a string
      //   longer than 16,383 characters by its length alone, and a Map of such
      //   keys compares each new key with every key of that length.
      // - JSON quoting would grow control characters six-fold, past that bound.
      const memoKey = `${posix.dirname(source)}\u0000${linkText}`
      const resolvedTarget =
        resolvedTargets.get(memoKey) ??
        resolveLinkTarget({ linkText, notePaths, sourcePath: source })
      resolvedTargets.set(memoKey, resolvedTarget)

      if (resolvedTarget === target) continue
      updateLinkTargetStmt.run({ resolvedTarget, source, target, linkText })
    }
  }

  /** Re-resolves the "link" rows that name a file new to the index: those can
   *  newly resolve to it, or move to it from a longer path with the same name. */
  const reResolveLinksNaming = (linkNames: readonly string[]): void => {
    reResolveLinks(selectLinksByNameStmt.all(JSON.stringify(linkNames)))
  }

  /** Re-resolves the "link" rows that pointed at a removed file. No other row
   *  can change: the remaining files rank against each link as they did. */
  const reResolveLinksTo = (removedPath: string): void => {
    reResolveLinks(selectLinksToTargetStmt.all(removedPath))
  }

  /** Indexes pre-statted non-markdown files into the non_md_files table.
   *  - The caller owns entry filtering and stat (fs work stays out of the
   *    write transaction); this just writes the rows.
   *  - rebuildFromVault calls it after clearing the links table, so no stored
   *    link needs re-resolving. */
  const indexNonMarkdownFiles = (
    files: ReadonlyArray<{ relativePath: string; bytes: number }>,
  ): number => {
    for (const file of files) {
      const basePath = links.stripExtension(file.relativePath)
      const baseFilename = links.stripExtension(basename(file.relativePath))
      upsertNonMdFileStmt.run(file.relativePath, basePath, baseFilename, file.bytes)
    }
    return files.length
  }

  /** Adds or updates one non-markdown file. Called by the file watcher on add
   *  and change. A path new to the index re-resolves the links that name it. */
  const upsertNonMdFile = (filePath: string, bytes: number): void => {
    const basePath = links.stripExtension(filePath)
    const baseFilename = links.stripExtension(basename(filePath))

    // The wrap is immediate because it reads whether the path is new before
    // its first write (see the busy_timeout comment above).
    db.transaction(() => {
      const isNewFile = !selectNonMdPathStmt.get(filePath)
      upsertNonMdFileStmt.run(filePath, basePath, baseFilename, bytes)

      if (!isNewFile) return

      // A link names the file by its full filename ([[photo.png]]) or by its
      // stem ([[Trip Route]] for Trip Route.canvas), the basename column.
      // pathToLinkName strips only a lowercase ".md" ending, so each name
      // gives two keys. For the stem `x.MD` of `x.MD.png`:
      // - lowercased first, it keys as `x`, like the link [[x.md]], which the
      //   folded pass matches to this file;
      // - with ".md" added, it keys as `x.md`, like the link [[x.MD]].
      const fileNames = [basename(filePath), baseFilename]
      const linkNames = fileNames.flatMap((fileName) => [
        links.pathToLinkName(fileName.toLowerCase()),
        links.pathToLinkName(`${fileName}.md`),
      ])
      reResolveLinksNaming(linkNames)
    }).immediate()
  }

  /** Removes a non-markdown file. Called by the file watcher on unlink. The
   *  links that resolved to it re-resolve, to another file or to their text. */
  const removeNonMdFile = (filePath: string): void => {
    db.transaction(() => {
      deleteNonMdFileStmt.run(filePath)
      reResolveLinksTo(filePath)
    })()
  }

  // ── File content indexing ─────────────────────────────────────

  /** Indexes a file and returns its source version, a token embedFileContent checks so that an
   *  embed of this content is dropped once a later write replaces it.
   *  - Canvas JSON is linearized for FTS, and its graph links are parsed regardless of
   *    fileToolsEnabled.
   *  - An HTML page arrives as its source and is indexed as its visible text.
   *  - Other files supply rendered text.
   *  - FTS storage requires fileToolsEnabled and caps UTF-8 bytes. */
  const upsertFileContent = (
    params: {
      filePath: string
      /** The file's own text, or a PDF's extracted text. */
      rawContent: string
      fileStat: { mtimeMs: number; size: number }
    },
    logger: Logger,
  ): symbol => {
    const isCanvas = isCanvasPath(params.filePath)
    const canvasLinks = isCanvas
      ? extractCanvasLinks(params.rawContent)
      : { fileCardPaths: [], textCardLinks: [] }

    db.transaction(() => {
      // The FTS statements exist only when fileToolsEnabled is on.
      if (upsertFileContentStmt && deleteFileContentFtsStmt && insertFileContentFtsStmt) {
        const contentToIndex = fileTextToIndexedText({
          filePath: params.filePath,
          fileText: params.rawContent,
          fileBytes: params.fileStat.size,
        })

        const contentBytes = Buffer.byteLength(contentToIndex, "utf8")
        const needsTruncation = contentBytes > MAX_INDEXED_CONTENT_BYTES
        const truncatedContent = needsTruncation
          ? getUtf8BytePrefix(contentToIndex, MAX_INDEXED_CONTENT_BYTES)
          : contentToIndex

        if (needsTruncation) {
          logger.debug("truncated file content for FTS indexing", {
            path: params.filePath,
            originalBytes: contentBytes,
            cappedBytes: MAX_INDEXED_CONTENT_BYTES,
          })
        }

        const title = basename(params.filePath, posix.extname(params.filePath))
        const upsertedRow = upsertFileContentStmt.get({
          path: params.filePath,
          title,
          content: truncatedContent,
          folder: getParentFolder(params.filePath),
          mtime: Math.round(params.fileStat.mtimeMs),
          bytes: params.fileStat.size,
        })

        // RETURNING yields the inserted or updated row on every upsert.
        if (!upsertedRow) throw new Error(`file content upsert returned no row: ${params.filePath}`)
        deleteFileContentFtsStmt.run(upsertedRow.rowid)
        insertFileContentFtsStmt.run(upsertedRow.rowid, params.filePath, title, truncatedContent)
      }

      // A canvas's links feed backlinks and the graph, which do not depend on fileToolsEnabled.
      if (isCanvas) {
        deleteLinksStmt.run(params.filePath)

        // A file card opens the exact vault path it names, so it is stored
        // as written. Resolving it like a link would send a Plan.pdf card
        // to a Plan.pdf.md note.
        for (const fileCardPath of canvasLinks.fileCardPaths) {
          insertLink({
            source: params.filePath,
            target: fileCardPath,
            linkText: fileCardPath,
            linkKind: "file-card",
          })
        }

        // A link typed in a text card resolves as the same link in a note. A
        // canvas with no such link skips reading every note path from the table.
        const notePaths = canvasLinks.textCardLinks.length > 0 ? getNotePathsForCanvasLinks() : []
        insertTypedLinks({
          source: params.filePath,
          linkTexts: canvasLinks.textCardLinks,
          notePaths,
        })
      }
    })()

    const sourceVersion = Symbol()
    sourceVersions.set(params.filePath, sourceVersion)

    logger.debug("indexed file content", {
      path: params.filePath,
      links: canvasLinks.fileCardPaths.length + canvasLinks.textCardLinks.length,
      fts: Boolean(upsertFileContentStmt),
    })
    return sourceVersion
  }

  /** Removes a file's chunks and their vectors, and does nothing when file content is not
   *  embedded. The vectors go first, because their delete finds them through the chunk rows. */
  const removeFileChunksAndVectors = (filePath: string): void => {
    if (!deleteFileVectorsForPathStmt || !deleteFileChunksForPathStmt) return

    // Both deletes share a transaction, so a crash cannot leave a chunk row whose vector is gone
    db.transaction(() => {
      deleteFileVectorsForPathStmt.run(filePath)
      deleteFileChunksForPathStmt.run(filePath)
    })()
  }

  /** Removes a file's FTS content, graph links, chunks and vectors, invalidating pending embeds. */
  const removeFileContent = (params: { filePath: string }, logger: Logger): void => {
    db.transaction(() => {
      const deletedRow = deleteFileContentStmt?.get(params.filePath)

      if (deletedRow) deleteFileContentFtsStmt?.run(deletedRow.rowid)
      removeFileChunksAndVectors(params.filePath)
      deleteLinksStmt.run(params.filePath)
    })()
    sourceVersions.delete(params.filePath)
    logger.debug("removed file content", { path: params.filePath })
  }

  // ── Memory-entry indexing ──────────────────────────────────────

  /** Bare memory file name ("Principles") for notes that are DIRECT children
   *  of the memory dir — the memory tool family's flat namespace, so recall
   *  output feeds straight back into vault_get_memory / vault_delete_memory.
   *  Null for every other path (nested subfolders included), and for a name
   *  ending in .md twice, which no memory tool takes. */
  const memoryFileNameFromPath = (filePath: string): string | null => {
    if (memoryDir === undefined) return null
    if (!filePath.endsWith(".md")) return null
    if (isDoubledMarkdownFileName(basename(filePath))) return null
    if (posix.dirname(filePath) !== memoryDir) return null
    return basename(filePath, ".md")
  }

  /** Identity hash for one entry — NUL-delimited so field boundaries can't
   *  collide. Keyed on content, NOT position: memory appends insert at the
   *  top of a section and shift every later entry's index, so index-keyed
   *  hashes (the note_chunks pattern) would re-embed a whole file per append.
   *  The date is included (a hand-edited date is a changed entry) even though
   *  the embedding input excludes it. */
  const memoryEntryHash = (entry: MemoryEntry): string =>
    contentHash([entry.section, entry.date, entry.text].join("\u0000"))

  /** Reconciles a memory file's parsed entries against its stored rows by
   *  hash identity: unchanged entries keep their row id (and therefore their
   *  vector) while their entry_index is refreshed in place; new entries are
   *  inserted awaiting embedding; leftover rows — entries edited or pruned —
   *  are deleted along with their vectors. The FTS side is rebuilt per file
   *  (delete-then-insert, the notes_fts convention). Runs in one transaction;
   *  embedding is NOT gated on these hashes but on vector absence, so a crash
   *  between this upsert and embedMemoryEntriesForFile self-heals. */
  const upsertMemoryEntries = (
    params: { memoryFile: string; noteBody: string },
    logger: Logger,
  ): void => {
    const { memoryFile, noteBody } = params

    if (
      !insertMemoryEntryStmt ||
      !updateMemoryEntryIndexStmt ||
      !selectMemoryEntryHashesStmt ||
      !selectMemoryEntriesForFileStmt ||
      !deleteMemoryEntryByIdStmt ||
      !deleteMemoryFtsForFileStmt ||
      !insertMemoryFtsStmt
    ) {
      return
    }

    const parsedEntries = parseMemoryEntries(splitIntoLines(noteBody))

    db.transaction(() => {
      // Queue per hash (not a plain map): hand-edited duplicates can give two
      // entries the same hash, and each must claim its own row.
      const rowIdQueuesByHash = new Map<string, number[]>()
      for (const row of selectMemoryEntryHashesStmt.all(memoryFile)) {
        const queue = rowIdQueuesByHash.get(row.content_hash) ?? []
        queue.push(row.id)
        rowIdQueuesByHash.set(row.content_hash, queue)
      }

      // Sequential reconcile — each parsed entry claims a matching stored row
      // or inserts a new one; counters feed the summary log.
      let insertedCount = 0
      for (const entry of parsedEntries) {
        const matchingRowId = rowIdQueuesByHash.get(memoryEntryHash(entry))?.shift()

        if (matchingRowId !== undefined) {
          updateMemoryEntryIndexStmt.run(entry.entryIndex, matchingRowId)
          continue
        }
        insertMemoryEntryStmt.run({
          file: memoryFile,
          section: entry.section,
          entry_date: entry.date,
          entry_text: entry.text,
          entry_index: entry.entryIndex,
          content_hash: memoryEntryHash(entry),
        })
        insertedCount++
      }

      // Unclaimed rows are entries that no longer exist (edited text hashes
      // differently and was inserted fresh above; pruned text just vanishes).
      let deletedCount = 0
      for (const staleRowIds of rowIdQueuesByHash.values()) {
        for (const staleRowId of staleRowIds) {
          deleteMemoryVectorByEntryIdStmt?.run(BigInt(staleRowId))
          deleteMemoryEntryByIdStmt.run(staleRowId)
          deletedCount++
        }
      }

      // Rebuild FTS only after deleting stale entries, since it reads the surviving rows.
      deleteMemoryFtsForFileStmt.run(memoryFile)
      for (const row of selectMemoryEntriesForFileStmt.all(memoryFile)) {
        insertMemoryFtsStmt.run({
          entry_id: row.id,
          file: memoryFile,
          section: row.section,
          entry_text: row.entry_text,
        })
      }

      logger.debug("indexed memory entries", {
        file: memoryFile,
        total: parsedEntries.length,
        inserted: insertedCount,
        deleted: deletedCount,
      })
    })()
  }

  /** Deletes every entry row, FTS row, and vector for one memory file. */
  const removeMemoryEntriesForFile = (memoryFile: string): void => {
    if (!deleteMemoryEntriesForFileStmt || !deleteMemoryFtsForFileStmt) return
    deleteMemoryVectorsForFileStmt?.run(memoryFile)
    deleteMemoryEntriesForFileStmt.run(memoryFile)
    deleteMemoryFtsForFileStmt.run(memoryFile)
  }

  // ── Index maintenance ──────────────────────────────────────────

  // FTS rows are managed manually (delete-then-insert) because SQLite triggers
  // combined with INSERT OR REPLACE cause FTS5 corruption.

  /** Indexes a note and returns its source version, a token embedNote checks so that an embed
   *  of this content is dropped once a later write replaces it. Pass it with the same content.
   *  - `bodyTags` are the tags a body-tag parser found in the text after the properties block.
   *    The parser runs off the main thread, so the caller parses before calling.
   *  - `bodyTags: "keep-stored"` keeps the tags stored for the path (none for a new path),
   *    for a caller whose parse ended "unavailable" or "closed". */
  const upsertNote = (
    params: {
      filePath: string
      rawContent: string
      fileStat: { mtimeMs: number; size: number }
      bodyTags: ReadonlyArray<string> | "keep-stored"
      skipLinks?: boolean
    },
    logger: Logger,
  ): symbol => {
    const { filePath, rawContent, fileStat, bodyTags } = params
    const skipLinks = params.skipLinks ?? false
    const {
      data: frontmatter,
      content: noteBody,
      unreadableBlockError,
    } = parseNoteSkippingUnreadableBlock(rawContent)

    // Only tags follow Obsidian's Tags view rules (any letter case for the
    // key, the tag-name test); related keeps every scalar value
    const tags = parseFrontmatterTags(frontmatter)
    const related = coerceToArray(frontmatter.related)

    const bodyLines = splitIntoLines(noteBody)

    // Store the leading callout (a top-of-file `> [!type]` block — info,
    // warning, etc.) as JSON so discovery tools can return it structured;
    // null when the note has none.
    const leadingCallout = parseLeadingCallout(bodyLines)

    // Detect Kanban done lanes for boards with kanban-plugin frontmatter.
    // The Kanban plugin marks completion lanes with a **Complete** paragraph.
    const getKanbanDoneLanes = (): string | null => {
      if (!frontmatter["kanban-plugin"]) return null

      const headings = parseHeadings(bodyLines)
      const doneLanes = tasks.extractDoneLanes(bodyLines, headings)
      return doneLanes.length > 0 ? JSON.stringify(doneLanes) : null
    }
    const kanbanDoneLanes = getKanbanDoneLanes()

    const getBodyTagsToStore = (): ReadonlyArray<string> => {
      if (bodyTags !== "keep-stored") return bodyTags

      const storedRow = selectBodyTagsStmt.get(filePath)
      return storedRow
        ? readStoredBodyTags({ bodyTagsJson: storedRow.body_tags, path: filePath }, logger)
        : []
    }

    const note = {
      path: filePath,
      title: resolveNoteTitle({ frontmatter, notePath: filePath }),
      content: noteBody,
      tags: JSON.stringify(tags),
      related: JSON.stringify(related),
      // Metadata reports the top-level folder; folder filters use the full note path.
      folder: filePath.includes("/") ? filePath.split("/")[0] : "",
      type: isString(frontmatter.type) ? frontmatter.type : null,
      // toISO() returns null for a value Luxon cannot parse, so such a note
      // has no created date and never matches a created filter
      created: isString(frontmatter.created) ? DateTime.fromISO(frontmatter.created).toISO() : null,
      mtime: fileStat.mtimeMs,
      properties: JSON.stringify(frontmatter),
      leading_callout: leadingCallout ? JSON.stringify(leadingCallout) : null,
      bytes: fileStat.size,
      kanban_done_lanes: kanbanDoneLanes,
      body_tags: JSON.stringify(getBodyTagsToStore()),
    }

    const metadataText = buildFtsMetadataText(frontmatter)
    // The FTS title column holds the aliases beside the title, so an alias match
    // ranks like a title match; the notes row keeps the title alone
    const { titleText: ftsTitleText, foldedNames: ftsFoldedNames } = buildFtsNameText({
      title: note.title,
      aliases: parseFrontmatterAliases(frontmatter),
    })

    // Task rows carry the full immediate-parent folder, unlike
    // notes.folder which stores only the first path segment — task triage
    // needs project-level attribution ("Code Projects/vault-cortex", not
    // "Code Projects").
    const taskFolder = getParentFolder(filePath)
    // Tasks read the whole file, not noteBody, so their line numbers match the
    // file's lines; extractTasks skips the properties block with
    // splitPropertiesBlock, the same split noteBody comes from
    const extractedTasks = tasks.extractTasks(rawContent, statusRegistry)
    const memoryFile = memoryFileNameFromPath(filePath)

    // All index writes commit or roll back together — a mid-sequence throw
    // must not leave notes/FTS/tasks/links mutually inconsistent. The
    // `skipLinks` return exits the transaction callback (return commits,
    // throw rolls back), so code after the wrap runs on both paths
    // — no link-phase work may live there. The wrap is immediate because it
    // reads whether the note is new before its first write.
    db.transaction(() => {
      const isNewNote = !selectNotePathStmt.get(note.path)
      const upsertedNoteRow = upsertNotesStmt.get(
        note.path,
        note.title,
        note.content,
        note.tags,
        note.related,
        note.folder,
        note.type,
        note.created,
        note.mtime,
        note.properties,
        note.leading_callout,
        note.bytes,
        note.kanban_done_lanes,
        note.body_tags,
      )

      // RETURNING yields the inserted or updated row on every upsert.
      if (!upsertedNoteRow) throw new Error(`note upsert returned no row: ${note.path}`)
      deleteFtsStmt.run(upsertedNoteRow.rowid)
      insertFtsStmt.run({
        rowid: upsertedNoteRow.rowid,
        path: note.path,
        title: ftsTitleText,
        content: note.content,
        metadata: metadataText,
        names: ftsFoldedNames,
      })

      deleteTasksStmt.run(note.path)
      // Line→blockId lookup so each child can resolve its parent's
      // block_id from the same extraction batch (no second pass needed).
      const blockIdByLine = new Map(
        extractedTasks.map((extractedTask) => [extractedTask.line, extractedTask.blockId]),
      )
      for (const extractedTask of extractedTasks) {
        const { parentLine } = extractedTask
        const parentBlockId = parentLine === null ? null : (blockIdByLine.get(parentLine) ?? null)
        insertTaskStmt.run({
          notePath: note.path,
          line: extractedTask.line,
          statusChar: extractedTask.statusChar,
          status: extractedTask.status,
          description: extractedTask.description,
          created: extractedTask.createdDate,
          scheduled: extractedTask.scheduledDate,
          start: extractedTask.startDate,
          due: extractedTask.dueDate,
          done: extractedTask.doneDate,
          cancelled: extractedTask.cancelledDate,
          priority: extractedTask.priority,
          recurrence: extractedTask.recurrence,
          onCompletion: extractedTask.onCompletion,
          taskId: extractedTask.taskId,
          dependsOn: JSON.stringify(extractedTask.dependsOn),
          tags: JSON.stringify(extractedTask.tags),
          blockId: extractedTask.blockId,
          heading: extractedTask.heading,
          folder: taskFolder,
          depth: extractedTask.depth,
          parentLine: extractedTask.parentLine,
          parentBlockId,
        })
      }

      // Memory files additionally maintain their entry-granular index. Placed
      // before the skipLinks return so rebuild Pass 1 covers it.
      if (memoryFile) {
        upsertMemoryEntries({ memoryFile, noteBody }, logger)
      }

      if (skipLinks) return

      const allPaths = selectAllNotePathsStmt.all()
      const pathList = allPaths.map((row) => row.path)

      deleteLinksStmt.run(note.path)
      insertTypedLinks({
        source: note.path,
        linkTexts: links.extractAll(noteBody, frontmatter),
        notePaths: pathList,
      })

      // An edit leaves the set of paths, and so every other link's answer,
      // unchanged; a new path can claim the links that name it.
      if (isNewNote) reResolveLinksNaming([links.pathToLinkName(note.path)])
    }).immediate()

    cachedNotePathsForCanvasLinks = undefined
    const sourceVersion = Symbol()
    sourceVersions.set(filePath, sourceVersion)

    // Logged after the index write, so a write that rolls back does not warn
    if (unreadableBlockError) {
      logger.warn("indexed note without its unreadable properties block", {
        path: filePath,
        error: describeError(unreadableBlockError),
      })
    }

    logger.debug("indexed note", {
      path: note.path,
      bytes: note.bytes,
      tasksIndexed: extractedTasks.length,
    })
    return sourceVersion
  }

  // ── Embedding pipeline ─────────────────────────────────────────

  /** Tool calls and prompts in flight. Background model calls wait on it. The MCP
   *  layer runs each tool call (`createGatedRegisterTool` in tool-definitions.ts)
   *  and each prompt (`trackedPromptHandler` in prompt-helpers.ts) through
   *  trackForegroundWork. */
  const foregroundWork = createActivityTracker()

  /** Makes one background model call (`callModel`: a chunk's text, or a batch of
   *  memory entries).
   *  - It first waits while a tool call or prompt runs, for at most
   *    BACKGROUND_EMBED_MAX_WAIT_MS, then calls the model either way.
   *  - It returns null when a newer write to the source superseded the job
   *    during the wait.
   *  - The caller checks the source version again before it writes the result. */
  const callModelWhenIdle = async <ModelOutput>(
    params: { sourcePath: string; sourceVersion: symbol; callModel: () => Promise<ModelOutput> },
    logger: Logger,
  ): Promise<ModelOutput | null> => {
    const { sourcePath, sourceVersion, callModel } = params

    await foregroundWork.waitUntilIdle({ maxWaitMs: BACKGROUND_EMBED_MAX_WAIT_MS })

    if (!isCurrentSourceVersion({ sourcePath, sourceVersion }, logger)) return null
    return callModel()
  }

  /** Embeds one chunk's text through callModelWhenIdle and returns the vector's
   *  bytes, or null when the job was superseded during the wait. */
  const embedChunkWhenIdle = async (
    params: { text: string; sourcePath: string; sourceVersion: symbol },
    logger: Logger,
  ): Promise<Buffer | null> => {
    const { text, sourcePath, sourceVersion } = params

    // Callers return early without an embedder, so this throw only narrows its type
    if (!embedder) throw new Error("background embedding ran without an embedder")

    const embedding = await callModelWhenIdle(
      { sourcePath, sourceVersion, callModel: () => embedder.embedText(text) },
      logger,
    )

    if (!embedding) return null
    return Buffer.from(embedding.buffer, embedding.byteOffset, embedding.byteLength)
  }

  // The note or file embedding job queued last. Reassigned as each job joins,
  // so `let`.
  let lastEmbeddingJob: Promise<unknown> = Promise.resolve()

  /** Runs a note or file embedding job after the previous one settles, whatever
   *  its outcome, and returns the job's own result or rejection.
   *  - Jobs for different paths take turns, so the server holds one note's or
   *    file's chunks at a time.
   *  - Only the running job waits on a tool call, so when the foreground wait
   *    times out, one of these jobs' model calls runs, not one per waiting job.
   *  - embedMemoryEntriesForFile runs outside this queue, so its batches can
   *    wait and call the model while a job here does. */
  const runEmbeddingJob = <JobResult>(job: () => Promise<JobResult>): Promise<JobResult> => {
    // A promise chain is the queue: each job starts from the one before it.
    // allSettled lets a rejected job release the next one, while the rejection
    // still reaches that job's own caller.
    const currentJob = Promise.allSettled([lastEmbeddingJob]).then(() => job())
    lastEmbeddingJob = currentJob
    return currentJob
  }

  /** Embeds a note's chunks.
   *  - `rawContent` is the content upsertNote indexed under `sourceVersion`, so upsertNote
   *    has already warned about an unreadable properties block in it.
   *  - The return counts changed chunks committed before completion or obsolescence.
   *    Zero covers disabled, cached and obsolete calls.
   *  - It runs in its turn through runEmbeddingJob (embedAndStoreChunks). */
  const embedAndStoreChunksNow = async (
    params: { notePath: string; rawContent: string; sourceVersion: symbol },
    logger: Logger,
    // eslint-disable-next-line complexity -- this function is over the limit; split it before adding a branch
  ): Promise<number> => {
    const { notePath, rawContent, sourceVersion } = params

    if (
      !embedder ||
      !upsertChunkStmt ||
      !selectChunkHashesStmt ||
      !selectChunkIdStmt ||
      !deleteStaleChunksStmt ||
      !insertVectorStmt ||
      !deleteVectorByChunkIdStmt ||
      !selectNoteVectorsStmt
    ) {
      return 0
    }

    if (!isCurrentSourceVersion({ sourcePath: notePath, sourceVersion }, logger)) return 0

    // Re-parsing is pure, so this reads what upsertNote read; the unreadable-block
    // error is ignored because upsertNote already logged it
    const { data: frontmatter, content: noteBody } = parseNoteSkippingUnreadableBlock(rawContent)
    const chunkTitleLine = buildChunkTitleLine({
      title: resolveNoteTitle({ frontmatter, notePath }),
      aliases: parseFrontmatterAliases(frontmatter),
    })

    // Metadata enrichment changes chunk text, so every note re-embeds once
    // (content-hash gated) after the option flips — kept off until the
    // search-eval measurements justify it.
    const metadataPrefix = options?.ranking?.enrichChunkMetadata
      ? buildChunkMetadataPrefix({
          type: isString(frontmatter.type) ? frontmatter.type : null,
          tags: parseFrontmatterTags(frontmatter),
        })
      : null
    const chunks = chunkContent({
      noteTitle: chunkTitleLine,
      bodyContent: noteBody,
      metadataPrefix,
      sourcePath: notePath,
    })

    // Load existing hashes for content-hash gating
    const existingHashes = new Map(
      selectChunkHashesStmt.all(notePath).map((row) => [row.chunk_index, row.content_hash]),
    )

    const storedVectors = createStoredVectorLookup(() => selectNoteVectorsStmt.all(notePath))

    // The debug log line reports the rows written and how many of them reused
    // a stored vector instead of calling the model
    let embeddedCount = 0
    let reusedCount = 0

    for (const chunk of chunks) {
      if (chunk.index > 0 && chunk.index % CHUNKS_PER_EVENT_LOOP_YIELD === 0) {
        await setImmediateAsync()
      }

      const hash = contentHash(chunk.text)

      // Skip if content hasn't changed
      if (existingHashes.get(chunk.index) === hash) continue

      const storedVector = storedVectors.find(hash)
      const vectorBytes =
        storedVector ??
        (await embedChunkWhenIdle(
          { text: chunk.text, sourcePath: notePath, sourceVersion },
          logger,
        ))

      if (!vectorBytes) return embeddedCount
      // No await separates this check from the write below, so a job
      // superseded while it waited or while the model ran writes nothing
      const isCurrentJob = isCurrentSourceVersion({ sourcePath: notePath, sourceVersion }, logger)

      if (!isCurrentJob) return embeddedCount
      if (!storedVector) storedVectors.remember(hash, vectorBytes)

      // Wrap the DB writes in a transaction so the content hash is never
      // saved without its corresponding vector — prevents a crash between
      // chunk upsert and vector insert from permanently marking the chunk
      // as "already embedded" while its vector is missing.
      db.transaction(() => {
        const existingChunk = selectChunkIdStmt.get(notePath, chunk.index)

        if (existingChunk) {
          deleteVectorByChunkIdStmt.run(BigInt(existingChunk.id))
        }

        upsertChunkStmt.run({
          note_path: notePath,
          chunk_index: chunk.index,
          chunk_text: chunk.text,
          content_hash: hash,
        })

        // INSERT OR REPLACE assigns a new rowid, so the vector must use the replacement's ID.
        const chunkRow = selectChunkIdStmt.get(notePath, chunk.index)

        if (!chunkRow) {
          throw new Error(
            `chunk row missing after upsert: ${notePath} chunk ${String(chunk.index)}`,
          )
        }
        insertVectorStmt.run(BigInt(chunkRow.id), vectorBytes)
      })()
      embeddedCount++

      if (storedVector) reusedCount++
    }

    if (!isCurrentSourceVersion({ sourcePath: notePath, sourceVersion }, logger)) {
      return embeddedCount
    }

    // chunkContent assigns indices 0 through length - 1, so the stored chunks past
    // the note's new count (after an edit, or once chunkContent's limits cut the
    // note) start at chunks.length; remove their vectors before their parent rows,
    // in one transaction so a crash cannot leave a chunk row whose vector is gone.
    db.transaction(() => {
      if (deleteStaleVectorsStmt) deleteStaleVectorsStmt.run(notePath, chunks.length)
      deleteStaleChunksStmt.run(notePath, chunks.length)
    })()

    logger.debug("embedded note", {
      path: notePath,
      totalChunks: chunks.length,
      embeddedCount,
      reusedCount,
    })
    return embeddedCount
  }

  /** embedAndStoreChunksNow in its turn among the note and file embedding jobs. */
  const embedAndStoreChunks = (
    params: { notePath: string; rawContent: string; sourceVersion: symbol },
    logger: Logger,
  ): Promise<number> => {
    return runEmbeddingJob(() => embedAndStoreChunksNow(params, logger))
  }

  /** How many memory entries go to the embedder per embedBatch call. Entries
   *  are uniformly short (~20–80 tokens), so padding waste inside a batch is
   *  negligible while the initial whole-corpus backfill collapses from one
   *  pipeline call per entry to one per 16. */
  const MEMORY_EMBED_BATCH_SIZE = 16

  /** Missing vectors are retried on the next call if embedding stops after source indexing.
   *  - memoryFile is the bare name ("Agents"); notePath is its full vault-relative .md path.
   *  - The return counts committed entries, including completed batches before obsolescence. */
  const embedMemoryEntriesForFile = async (
    params: { memoryFile: string; notePath: string; sourceVersion: symbol },
    logger: Logger,
  ): Promise<number> => {
    const { memoryFile, notePath, sourceVersion } = params

    if (!embedder || !selectUnembeddedMemoryEntriesStmt || !insertMemoryVectorStmt) {
      return 0
    }

    if (!isCurrentSourceVersion({ sourcePath: notePath, sourceVersion }, logger)) return 0

    const unembeddedRows = selectUnembeddedMemoryEntriesStmt.all(memoryFile)

    if (unembeddedRows.length === 0) return 0

    /** Only completed batch writes count when a later batch becomes obsolete. */
    let embeddedCount = 0

    for (
      let batchStart = 0;
      batchStart < unembeddedRows.length;
      batchStart += MEMORY_EMBED_BATCH_SIZE
    ) {
      const batchRows = unembeddedRows.slice(batchStart, batchStart + MEMORY_EMBED_BATCH_SIZE)
      const batchTexts = batchRows.map(memoryEntryModelText)
      const embeddings = await callModelWhenIdle(
        { sourcePath: notePath, sourceVersion, callModel: () => embedder.embedBatch(batchTexts) },
        logger,
      )

      if (!embeddings) return embeddedCount
      // No await separates this check from the write below, so a job superseded
      // while the model ran writes nothing
      const isCurrentJob = isCurrentSourceVersion({ sourcePath: notePath, sourceVersion }, logger)

      if (!isCurrentJob) return embeddedCount

      db.transaction(() => {
        for (const [rowIndexInBatch, entryRow] of batchRows.entries()) {
          const embedding = embeddings[rowIndexInBatch]

          if (embedding === undefined) {
            throw new Error(
              `embedBatch returned ${String(embeddings.length)} vectors for ${String(batchRows.length)} entries`,
            )
          }

          insertMemoryVectorStmt.run(
            BigInt(entryRow.id),
            Buffer.from(embedding.buffer, embedding.byteOffset, embedding.byteLength),
          )
        }
      })()
      embeddedCount += batchRows.length
    }

    logger.debug("embedded memory entries", {
      file: memoryFile,
      embeddedCount,
    })
    return embeddedCount
  }

  /** Embed a note's content into vector storage — section-level chunks for
   *  every note, plus entry-level vectors when the note is a memory file.
   *  No-op when the embedding pipeline is disabled (no embedder provided).
   *  Safe to call unconditionally. */
  const embedNote = async (
    params: { notePath: string; rawContent: string; sourceVersion: symbol },
    logger: Logger,
  ): Promise<void> => {
    const { notePath, sourceVersion } = params

    if (!embedder) return
    await embedAndStoreChunks(params, logger)
    const memoryFile = memoryFileNameFromPath(notePath)

    if (memoryFile && isCurrentSourceVersion({ sourcePath: notePath, sourceVersion }, logger)) {
      await embedMemoryEntriesForFile({ memoryFile, notePath, sourceVersion }, logger)
    }
  }

  /** Embeds a file's indexed text from file_content. The return counts changed
   *  chunks committed before completion or obsolescence. Zero covers disabled,
   *  unembedded-kind, cached and obsolete calls. The chunk loop mirrors
   *  embedAndStoreChunksNow above, so a change to its wait, check and write
   *  sequence goes in both. It runs in its turn through runEmbeddingJob
   *  (embedAndStoreFileChunks). */
  const embedAndStoreFileChunksNow = async (
    params: { filePath: string; sourceVersion: symbol },
    logger: Logger,
    // eslint-disable-next-line complexity -- this function is over the limit; split it before adding a branch
  ): Promise<number> => {
    const { filePath, sourceVersion } = params

    if (
      !fileContentVectorEnabled ||
      !selectFileContentForEmbeddingStmt ||
      !upsertFileChunkStmt ||
      !selectFileChunkHashesStmt ||
      !selectFileChunkIdStmt ||
      !deleteStaleFileChunksStmt ||
      !insertFileVectorStmt ||
      !deleteFileVectorByChunkIdStmt ||
      !selectFileVectorsStmt
    ) {
      return 0
    }

    // Checked before the content loads, so a script's text is never read for embedding
    if (!EMBEDDED_FILE_KINDS.has(getFileKind(filePath))) return 0
    if (!isCurrentSourceVersion({ sourcePath: filePath, sourceVersion }, logger)) {
      return 0
    }

    const fileContentRow = selectFileContentForEmbeddingStmt.get(filePath)

    if (!fileContentRow) return 0

    // chunkContent handles file content too — sourcePath extracts folder
    // segments for the TOC chunk's disambiguation line.
    const chunks = chunkContent({
      noteTitle: fileContentRow.title,
      bodyContent: fileContentRow.content,
      sourcePath: filePath,
    })

    const existingHashes = new Map(
      selectFileChunkHashesStmt
        .all(filePath)
        .map((chunkHashRow) => [chunkHashRow.chunk_index, chunkHashRow.content_hash]),
    )

    const storedVectors = createStoredVectorLookup(() => selectFileVectorsStmt.all(filePath))

    // The debug log line reports the rows written and how many of them reused
    // a stored vector instead of calling the model
    let embeddedCount = 0
    let reusedCount = 0

    for (const chunk of chunks) {
      if (chunk.index > 0 && chunk.index % CHUNKS_PER_EVENT_LOOP_YIELD === 0) {
        await setImmediateAsync()
      }

      const hash = contentHash(chunk.text)

      if (existingHashes.get(chunk.index) === hash) continue

      const storedVector = storedVectors.find(hash)
      const vectorBytes =
        storedVector ??
        (await embedChunkWhenIdle(
          { text: chunk.text, sourcePath: filePath, sourceVersion },
          logger,
        ))

      if (!vectorBytes) return embeddedCount
      // No await separates this check from the write below, so a job
      // superseded while it waited or while the model ran writes nothing
      const isCurrentJob = isCurrentSourceVersion({ sourcePath: filePath, sourceVersion }, logger)

      if (!isCurrentJob) return embeddedCount
      if (!storedVector) storedVectors.remember(hash, vectorBytes)

      db.transaction(() => {
        const existingChunk = selectFileChunkIdStmt.get(filePath, chunk.index)

        if (existingChunk) {
          deleteFileVectorByChunkIdStmt.run(BigInt(existingChunk.id))
        }

        upsertFileChunkStmt.run({
          file_path: filePath,
          chunk_index: chunk.index,
          chunk_text: chunk.text,
          content_hash: hash,
        })

        // INSERT OR REPLACE assigns a new rowid, so the vector must use the replacement's ID.
        const chunkRow = selectFileChunkIdStmt.get(filePath, chunk.index)

        if (!chunkRow) {
          throw new Error(
            `file chunk row missing after upsert: ${filePath} chunk ${String(chunk.index)}`,
          )
        }
        insertFileVectorStmt.run(BigInt(chunkRow.id), vectorBytes)
      })()
      embeddedCount++

      if (storedVector) reusedCount++
    }

    if (!isCurrentSourceVersion({ sourcePath: filePath, sourceVersion }, logger)) {
      return embeddedCount
    }

    // chunkContent assigns indices 0 through length - 1, so the stored chunks past
    // the file's new count (after an edit, or once chunkContent's limits cut the
    // file) start at chunks.length; remove their vectors before their parent rows,
    // in one transaction so a crash cannot leave a chunk row whose vector is gone.
    db.transaction(() => {
      if (deleteStaleFileVectorsStmt) deleteStaleFileVectorsStmt.run(filePath, chunks.length)
      deleteStaleFileChunksStmt.run(filePath, chunks.length)
    })()

    logger.debug("embedded file content", {
      path: filePath,
      totalChunks: chunks.length,
      embeddedCount,
      reusedCount,
    })
    return embeddedCount
  }

  /** embedAndStoreFileChunksNow in its turn among the note and file embedding jobs. */
  const embedAndStoreFileChunks = (
    params: { filePath: string; sourceVersion: symbol },
    logger: Logger,
  ): Promise<number> => {
    return runEmbeddingJob(() => embedAndStoreFileChunksNow(params, logger))
  }

  /** The watcher's entry point for embedding a file. It drops
   *  embedAndStoreFileChunks' chunk count, so file-watcher's pendingEmbeds map
   *  holds one promise type for notes and files. Safe to call for any
   *  file: it does nothing when embedding or file tools are off, for a kind
   *  search does not embed, or for a file not in the index. */
  const embedFileContent = async (
    params: { filePath: string; sourceVersion: symbol },
    logger: Logger,
  ): Promise<void> => {
    await embedAndStoreFileChunks(params, logger)
  }

  /** Removes a note's chunks and their vectors, and does nothing when notes are not embedded.
   *  The vectors go first, because their delete finds them through the chunk rows. */
  const removeNoteChunksAndVectors = (notePath: string): void => {
    if (!deleteVectorsForNoteStmt || !deleteChunksForNoteStmt) return

    // Both deletes share a transaction, so a crash cannot leave a chunk row whose vector is gone
    db.transaction(() => {
      deleteVectorsForNoteStmt.run(notePath)
      deleteChunksForNoteStmt.run(notePath)
    })()
  }

  /** Removes a note from the notes table, FTS index, links, tasks, vectors,
   *  and — for memory files — the entry-granular index. Links that resolved
   *  to the note re-resolve, to another file or to their text. A watcher rename
   *  arrives as unlink+add, so a renamed memory file behaves as delete+create:
   *  its entries re-enter as new rows and re-embed once in the background. */
  const removeNote = (filePath: string): void => {
    const memoryFile = memoryFileNameFromPath(filePath)

    // All deletes commit or roll back together — a mid-sequence throw must
    // not leave the note half-removed across notes/FTS/tasks/links.
    db.transaction(() => {
      const removedNoteRow = removeNotesStmt.get(filePath)

      if (removedNoteRow) deleteFtsStmt.run(removedNoteRow.rowid)
      deleteLinksStmt.run(filePath)
      reResolveLinksTo(filePath)
      deleteTasksStmt.run(filePath)
      removeNoteChunksAndVectors(filePath)
      if (memoryFile) {
        removeMemoryEntriesForFile(memoryFile)
      }
    })()
    cachedNotePathsForCanvasLinks = undefined
    sourceVersions.delete(filePath)
  }

  /** Rebuilds note, task, file and graph indexes; reconciles retained memory rows and vectors.
   * Returns the note count, background embedding and body-tag passes, and a deferred PDF pass.
   * - No source write may run while it does. A source write is an upsert or remove call
   *   that changes the tables this clears; one that lands during its reads is replaced by
   *   the older content it read.
   * - The file watcher is the only caller that makes source writes at runtime, and
   *   watchVaultAndBuildIndex holds it until this returns; a new runtime caller must go
   *   through that hold.
   * - Each returned pass promise rejects if its pass fails. This function already logs
   *   that failure, so a caller may leave the promises unawaited. */
  const rebuildFromVault = async (
    params: {
      vaultPath: string
      bodyTagParser: BodyTagParser
      pdfExtractor: PdfExtractor
      maxFileBytes: number
    },
    logger: Logger,
  ): Promise<RebuildResult> => {
    const { vaultPath, bodyTagParser, pdfExtractor, maxFileBytes } = params

    // Embedding work that outlived its source can leave vectors whose chunk or
    // memory entry is gone. They would take nearest-neighbour slots from live
    // vectors, so they are dropped before anything else.
    const orphanNoteVectorsRemoved = deleteOrphanNoteVectorsStmt?.run().changes ?? 0
    const orphanFileVectorsRemoved = deleteOrphanFileVectorsStmt?.run().changes ?? 0
    const orphanMemoryVectorsRemoved = deleteOrphanMemoryVectorsStmt?.run().changes ?? 0

    // Each note keeps the body tags stored before this rebuild until the
    // background pass parses it again, so a tag search right after a restart
    // still finds them
    const storedBodyTags = new Map(
      selectAllBodyTagsStmt
        .all()
        .map((row) => [
          row.path,
          readStoredBodyTags({ bodyTagsJson: row.body_tags, path: row.path }, logger),
        ]),
    )

    sourceVersions.clear()
    cachedNotePathsForCanvasLinks = undefined

    // If directory listing fails after this reset, source tables stay empty until the next rebuild.
    db.exec("DELETE FROM notes_fts")
    db.exec("DELETE FROM notes")
    db.exec("DELETE FROM links")
    db.exec("DELETE FROM non_md_files")
    db.exec("DELETE FROM tasks")
    if (fileToolsEnabled) {
      db.exec("DELETE FROM file_content_fts")
      db.exec("DELETE FROM file_content")
    }
    // Chunk and vector tables are NOT wiped.
    // - Embedding skips a chunk whose content hash is unchanged, so only new or
    //   changed notes and files re-embed.
    // - Pass 3, the background embedding pass after the two indexing passes below,
    //   removes deleted notes' chunks and vectors before it embeds notes, and
    //   deleted files' before it embeds files.

    type RebuildFilePaths = { relativePath: string; absolutePath: string }
    type RebuildFileContent = {
      relativePath: string
      content: string
      modifiedAtMs: number
      sizeBytes: number
    }

    const normalizedVault = resolve(vaultPath)
    const allEntries = await readdir(vaultPath, {
      recursive: true,
      withFileTypes: true,
    })

    // Symlinks may point outside the vault (e.g. ARCHITECTURE.md →
    // ~/Code/repo/ARCHITECTURE.md) — Obsidian supports this natively, so we
    // follow suit. Only broken symlinks and non-file targets are excluded.
    const entries = await filterValidSymlinks({
      entries: allEntries,
      normalizedRoot: normalizedVault,
      logger,
    })

    // Filter directory entries to visible files of one kind (.md notes or
    // non-md files) — shared by the notes pass and the non-md stat pass.
    // Named stages keep each pass O(n) (a spread-accumulating reduce would
    // re-copy the array per entry) and let the chain read top-to-bottom.
    const visibleFilesOfKind = (fileKind: "note" | "file"): RebuildFilePaths[] => {
      const matchesKind = (directoryEntry: Dirent): boolean => {
        if (!directoryEntry.isFile() && !directoryEntry.isSymbolicLink()) return false
        const isNoteFile = directoryEntry.name.endsWith(".md")
        return fileKind === "note" ? isNoteFile : !isNoteFile
      }
      const toFilePaths = (directoryEntry: Dirent): RebuildFilePaths => {
        const absolutePath = join(directoryEntry.parentPath, directoryEntry.name)
        return {
          relativePath: relative(normalizedVault, absolutePath),
          absolutePath,
        }
      }
      const isVisiblePath = (file: { relativePath: string }): boolean =>
        !hasHiddenPathSegment(file.relativePath)

      return entries.filter(matchesKind).map(toFilePaths).filter(isVisiblePath)
    }

    const markdownFiles = visibleFilesOfKind("note")

    // Identify all non-md files once — reused for stat, content indexing,
    // and read-strategy splitting below.
    const allNonMdFiles = visibleFilesOfKind("file")

    // Stat non-md files before the write transaction (fs stays out of it).
    // A file vanishing between listing and stat (sync race) is dropped here
    // and re-indexed by its own watcher event.
    const readFileStat = async (
      file: RebuildFilePaths,
    ): Promise<{ relativePath: string; bytes: number; modifiedAtMs: number } | null> => {
      try {
        const fileStat = await statOrNull(file.absolutePath)

        if (!fileStat) return null
        return {
          relativePath: file.relativePath,
          bytes: fileStat.size,
          modifiedAtMs: fileStat.mtimeMs,
        }
      } catch (error) {
        logger.warn("skipped unstattable file during rebuild", {
          path: file.relativePath,
          error: describeError(error),
        })
        return null
      }
    }
    const nonMarkdownFileStatResults = await mapWithConcurrency({
      items: allNonMdFiles,
      concurrency: INDEXING_FILE_READ_CONCURRENCY,
      mapper: readFileStat,
    })
    const nonMarkdownFileStats = nonMarkdownFileStatResults.filter((entry) => entry !== null)
    // A canvas is read for its links whether or not file tools are on. Text,
    // HTML and script content is read only when the file content tables exist;
    // PDFs join their separate deferred pass below. The switch
    // names every kind, so a new kind does not compile until it has a reader.
    const rebuildReaderFor = (fileKind: FileKind): "canvas" | "text" | "htmlOrScript" | null => {
      switch (fileKind) {
        case "canvas":
          return "canvas"
        case "text":
          return fileToolsEnabled ? "text" : null
        case "html":
        case "script":
          return fileToolsEnabled ? "htmlOrScript" : null
        case "pdf":
        case "image":
        case "other":
          return null
      }
    }
    const nonMdFilesByReader = Map.groupBy(allNonMdFiles, (file) => {
      return rebuildReaderFor(getFileKind(file.relativePath))
    })
    const canvasFiles = nonMdFilesByReader.get("canvas") ?? []
    const textFiles = nonMdFilesByReader.get("text") ?? []
    const htmlAndScriptFiles = nonMdFilesByReader.get("htmlOrScript") ?? []

    const readRebuildFileContent = async (params: {
      file: RebuildFilePaths
      sourceKind: "canvas file" | "text file" | "note"
    }): Promise<RebuildFileContent | null> => {
      const { file, sourceKind } = params

      // Search keeps a text file's first MAX_INDEXED_CONTENT_BYTES only, so no
      // more is read. A canvas's links and a note's body need the whole file.
      const readContent = (): Promise<string> => {
        switch (sourceKind) {
          case "text file":
            return readFileTextPrefix({
              path: file.absolutePath,
              maxBytes: MAX_INDEXED_CONTENT_BYTES,
            })
          case "canvas file":
          case "note":
            return readFile(file.absolutePath, "utf8")
        }
      }

      try {
        const [content, fileStat] = await Promise.all([readContent(), stat(file.absolutePath)])
        return {
          relativePath: file.relativePath,
          content,
          modifiedAtMs: fileStat.mtimeMs,
          sizeBytes: fileStat.size,
        }
      } catch (error) {
        logger.warn(`skipped unreadable ${sourceKind} during rebuild`, {
          path: file.relativePath,
          error: describeError(error),
        })
        return null
      }
    }

    // Read canvas files for content indexing + link extraction.
    const canvasContentResults = await mapWithConcurrency({
      items: canvasFiles,
      concurrency: INDEXING_FILE_READ_CONCURRENCY,
      mapper: (file) => readRebuildFileContent({ file, sourceKind: "canvas file" }),
    })
    const canvasContents = canvasContentResults.filter((entry) => entry !== null)

    // Each PDF gets a name-only row now, which is a file_content row with empty text.
    // - Search finds the PDF by name from this write on, and keyword search finds its text again
    //   once the PDF pass publishes it.
    // - Its chunks and vectors are kept, so semantic search answers from them meanwhile, and the
    //   pass re-embeds only chunks whose text changed.
    const pdfsAwaitingText = fileToolsEnabled
      ? nonMarkdownFileStats
          .filter((file) => getFileKind(file.relativePath) === "pdf")
          .map((file) => ({
            relativePath: file.relativePath,
            content: "",
            modifiedAtMs: file.modifiedAtMs,
            sizeBytes: file.bytes,
          }))
      : []
    // The PDF pass never extracts a PDF over the byte cap, so it keeps only its name-only row.
    const pdfTooLargeToExtract = (pdf: { sizeBytes: number }): boolean => {
      return pdf.sizeBytes > maxFileBytes
    }
    // The source version of each PDF's name-only row: the symbol upsertFileContent returned for
    // it, which a later write or removal of the path replaces in sourceVersions. The PDF pass
    // checks it before it writes, so a watcher change to the PDF wins over the pass.
    const nameOnlyRowVersions = new Map<string, symbol>()

    // Text formats decode leniently, so a text file with a stray invalid byte
    // or NUL padding still indexes; HTML pages and scripts get the strict check below.
    const textFileContentResults = await mapWithConcurrency({
      items: textFiles,
      concurrency: INDEXING_FILE_READ_CONCURRENCY,
      mapper: (file) => readRebuildFileContent({ file, sourceKind: "text file" }),
    })
    const textFileContents = textFileContentResults.filter((entry) => entry !== null)

    /** Reads an HTML page or script for indexing:
     *  - a page or script over the size limit is never read and keeps empty
     *    text, so its file_content row still lets search find it by name;
     *  - any other file keeps its text only when its bytes are UTF-8 with no NUL
     *    byte early on, the test vault_read_file applies, so search never holds
     *    text that a read refuses. */
    const readHtmlOrScriptFile = async (
      file: RebuildFilePaths,
    ): Promise<RebuildFileContent | null> => {
      // Decoding throws on text longer than V8's string limit, so it shares the
      // read's try, and one such file is skipped rather than failing the rebuild.
      const readDecodedFile = async () => {
        try {
          const fileStat = await stat(file.absolutePath)
          const tooLargeToRead = isHtmlOrScriptTooLargeToRead({
            filePath: file.relativePath,
            fileBytes: fileStat.size,
          })

          if (tooLargeToRead) {
            return { decodedText: { status: "text", text: "" } as const, fileStat }
          }
          return { decodedText: decodeTextBuffer(await readFile(file.absolutePath)), fileStat }
        } catch (error) {
          logger.warn("skipped unreadable file during rebuild", {
            path: file.relativePath,
            error: describeError(error),
          })
          return null
        }
      }
      const decodedFile = await readDecodedFile()

      if (!decodedFile) return null

      const { decodedText, fileStat } = decodedFile

      switch (decodedText.status) {
        case "text":
          return {
            relativePath: file.relativePath,
            content: decodedText.text,
            modifiedAtMs: fileStat.mtimeMs,
            sizeBytes: fileStat.size,
          }
        case "binary":
        case "invalid-utf8":
          logger.debug("left a file that is not UTF-8 text out of the index", {
            path: file.relativePath,
            decodeStatus: decodedText.status,
          })
          return null
      }
    }
    const htmlAndScriptContentResults = await mapWithConcurrency({
      items: htmlAndScriptFiles,
      concurrency: INDEXING_FILE_READ_CONCURRENCY,
      mapper: readHtmlOrScriptFile,
    })
    const htmlAndScriptContents = htmlAndScriptContentResults.filter((entry) => entry !== null)

    const noteContentResults = await mapWithConcurrency({
      items: markdownFiles,
      concurrency: INDEXING_FILE_READ_CONCURRENCY,
      mapper: (file) => readRebuildFileContent({ file, sourceKind: "note" }),
    })
    const noteContents = noteContentResults.filter((entry) => entry !== null)

    // Notes whose Pass 1 index write throws are skipped with a warning instead
    // of aborting the rebuild — one note must never prevent the server from
    // starting. An unreadable properties block is not such a failure,
    // because parseNoteSkippingUnreadableBlock reads the body without it.
    const skippedNotePaths = new Set<string>()

    // The note versions this rebuild wrote, for the background embedding and
    // body-tag passes; each pass skips a note a later write replaced
    const indexedNoteSources: Array<{
      relativePath: string
      content: string
      sourceVersion: symbol
    }> = []
    // The non-PDF file versions this rebuild wrote, for the background embedding pass
    const fileVersionsForEmbedding = new Map<string, symbol>()

    // If this transaction rolls back, the catch clears the source versions its upserts
    // recorded, so no embed runs against rows the rollback removed.
    try {
      db.transaction(() => {
        // Index non-markdown files so extensionless wikilinks to .canvas, .base,
        // etc. are recognized as file references rather than broken note links.
        const nonMdCount = indexNonMarkdownFiles(nonMarkdownFileStats)
        logger.debug("indexed non-md files", { count: nonMdCount })

        // Pass 1 indexes note content before links can resolve against the complete path list.
        // Queue every successful upsert for embedding, even if its later link pass fails.
        for (const note of noteContents) {
          try {
            const sourceVersion = upsertNote(
              {
                filePath: note.relativePath,
                rawContent: note.content,
                fileStat: { mtimeMs: note.modifiedAtMs, size: note.sizeBytes },
                bodyTags: storedBodyTags.get(note.relativePath) ?? [],
                skipLinks: true,
              },
              logger,
            )

            indexedNoteSources.push({
              relativePath: note.relativePath,
              content: note.content,
              sourceVersion,
            })
          } catch (error) {
            skippedNotePaths.add(note.relativePath)
            logger.warn("skipped note that failed to index during rebuild", {
              path: note.relativePath,
              error: describeError(error),
            })
          }
        }

        // Entry-index reconciliation for memory files deleted while the server
        // was down: memory_entries is not wiped above (like the vector tables,
        // its rows survive on content-hash identity), so files that vanished
        // from disk leave orphaned entries the per-file upsert never touches.
        if (selectDistinctMemoryFilesStmt) {
          // Built from the disk listing (markdownFiles) on purpose: a note
          // that failed to read or index still exists on disk, and treating
          // it as deleted here would permanently remove its memory_entries
          // rows (the table survives rebuilds on content-hash identity).
          const memoryFilesOnDisk = new Set(
            markdownFiles
              .map((file) => memoryFileNameFromPath(file.relativePath))
              .filter((fileName) => fileName !== null),
          )
          const deletedMemoryFiles = selectDistinctMemoryFilesStmt
            .all()
            .map((row) => row.file)
            .filter((fileName) => !memoryFilesOnDisk.has(fileName))
          for (const deletedFile of deletedMemoryFiles) {
            removeMemoryEntriesForFile(deletedFile)
          }
          if (deletedMemoryFiles.length > 0) {
            logger.info("cleaned up entries for deleted memory files", {
              count: deletedMemoryFiles.length,
            })
          }
        }

        // Pass 2: re-extract links now that all paths are in the notes table,
        // resolving targets that the per-note upsertNote pass may have missed
        // (e.g. Note A links to Note B, but Note B was indexed after Note A).
        // Each link resolves as in upsertNote's link step.
        const allPaths = selectAllNotePathsStmt.all()
        const pathList = allPaths.map((row) => row.path)
        cachedNotePathsForCanvasLinks = pathList

        // No source write may run during a rebuild, so this second clear
        // normally finds nothing. It stays so that a link written during the
        // file reads above, against that rule, cannot outlive the rebuild.
        db.exec("DELETE FROM links")
        for (const note of noteContents) {
          if (skippedNotePaths.has(note.relativePath)) continue
          try {
            // Each note gets its own savepoint, so a note whose links fail
            // partway keeps none of the links it inserted. Its Pass 1 rows
            // stay committed, so it is still counted as indexed.
            db.transaction(() => {
              // Re-parsing is pure, so this reads what Pass 1 read; Pass 1 already
              // warned about an unreadable block for this note
              const parsed = parseNoteSkippingUnreadableBlock(note.content)
              insertTypedLinks({
                source: note.relativePath,
                linkTexts: links.extractAll(parsed.content, parsed.data),
                notePaths: pathList,
              })
            })()
          } catch (error) {
            logger.warn("skipped the links of a note whose link pass failed during rebuild", {
              path: note.relativePath,
              error: describeError(error),
            })
          }
        }

        // Canvas content is indexed with its links, and PDF, text, HTML and
        // script content for search only. upsertFileContent deletes old canvas
        // links before inserting, so canvas links append cleanly after the note link pass.
        const allFileContents = [
          ...canvasContents,
          ...pdfsAwaitingText,
          ...textFileContents,
          ...htmlAndScriptContents,
        ]
        for (const fileEntry of allFileContents) {
          try {
            const isPdf = getFileKind(fileEntry.relativePath) === "pdf"

            // A PDF the PDF pass will not extract would otherwise keep chunks and
            // vectors that answer for text search no longer has.
            if (isPdf && pdfTooLargeToExtract(fileEntry)) {
              removeFileChunksAndVectors(fileEntry.relativePath)
            }
            const sourceVersion = upsertFileContent(
              {
                filePath: fileEntry.relativePath,
                rawContent: fileEntry.content,
                fileStat: {
                  mtimeMs: fileEntry.modifiedAtMs,
                  size: fileEntry.sizeBytes,
                },
              },
              logger,
            )

            // Embedding a PDF's empty text would replace its kept chunks, so the PDF
            // pass embeds a PDF once it publishes the text.
            if (isPdf) nameOnlyRowVersions.set(fileEntry.relativePath, sourceVersion)
            else fileVersionsForEmbedding.set(fileEntry.relativePath, sourceVersion)
          } catch (error) {
            logger.warn("skipped malformed file during rebuild", {
              path: fileEntry.relativePath,
              error: describeError(error),
            })
          }
        }
      })()
    } catch (error) {
      sourceVersions.clear()
      cachedNotePathsForCanvasLinks = undefined
      throw error
    }

    /** The rebuild count excludes notes whose Pass 1 index write failed; embedding uses the same set. */
    const indexedNotes = noteContents.filter((note) => !skippedNotePaths.has(note.relativePath))
    const totalBytes = indexedNotes.reduce((sum, note) => sum + note.sizeBytes, 0)
    logger.info("rebuilt index", {
      count: indexedNotes.length,
      totalBytes,
      orphanNoteVectorsRemoved,
      orphanFileVectorsRemoved,
      orphanMemoryVectorsRemoved,
      ...(skippedNotePaths.size > 0 ? { skipped: skippedNotePaths.size } : {}),
    })

    // Files of an embedded kind whose text this rebuild indexed. Each file's
    // text loads from file_content only when the embedding pass reaches it,
    // so the pass holds one file's text at a time.
    const filesForEmbedding = fileContentVectorEnabled
      ? [...fileVersionsForEmbedding]
          .map(([path, sourceVersion]) => ({ path, sourceVersion }))
          .filter((file) => EMBEDDED_FILE_KINDS.has(getFileKind(file.path)))
      : []
    // Every note read from disk, including notes that failed to index, unlike indexedNotes
    const readableNotePaths = new Set(noteContents.map((note) => note.relativePath))

    // Pass 3 runs in the background, so startup does not wait for it. Until a
    // note's vectors exist, search finds that note by keyword only.
    const embeddingPromise =
      embedder && selectAllNoteChunkPathsStmt
        ? (async () => {
            /** Keep chunks only for notes read into this rebuild's snapshot.
             *  Notes missing from disk or that failed to read lose their vectors;
             *  notes that failed to index keep them. */
            const indexedChunkPaths = selectAllNoteChunkPathsStmt
              .all()
              .map((chunkPath) => chunkPath.note_path)

            const deletedPaths = indexedChunkPaths.filter((path) => !readableNotePaths.has(path))

            if (deletedPaths.length > 0) {
              for (const path of deletedPaths) {
                removeNoteChunksAndVectors(path)
              }
              logger.info("cleaned up vectors for deleted notes", {
                count: deletedPaths.length,
              })
            }

            // Running totals accumulated across the sequential embedding loop
            let chunksEmbedded = 0
            let entriesEmbedded = 0
            let embedErrors = 0
            for (const note of indexedNoteSources) {
              const noteVersionIsCurrent = isCurrentSourceVersion(
                { sourcePath: note.relativePath, sourceVersion: note.sourceVersion },
                logger,
              )

              if (!noteVersionIsCurrent) continue

              try {
                chunksEmbedded += await embedAndStoreChunks(
                  {
                    notePath: note.relativePath,
                    rawContent: note.content,
                    sourceVersion: note.sourceVersion,
                  },
                  logger,
                )
                const memoryFile = memoryFileNameFromPath(note.relativePath)

                // Checked again after the await above: a newer write to the
                // note during the chunk embedding makes this entry pass obsolete.
                if (
                  memoryFile &&
                  isCurrentSourceVersion(
                    { sourcePath: note.relativePath, sourceVersion: note.sourceVersion },
                    logger,
                  )
                ) {
                  entriesEmbedded += await embedMemoryEntriesForFile(
                    { memoryFile, notePath: note.relativePath, sourceVersion: note.sourceVersion },
                    logger,
                  )
                }
              } catch (err) {
                embedErrors++
                logger.warn("failed to embed note", {
                  path: note.relativePath,
                  error: describeError(err),
                })
              }

              // Yield to the event loop between notes so pending I/O callbacks
              // (Express healthz, MCP tool handlers) can drain. The foreground
              // wait before each model call does not replace this: a run of
              // unchanged notes makes no model call, and a request's handler has
              // to start before the wait can see it.
              await setImmediateAsync()
            }
            // ── File content embedding ──────────────────────────────
            // Clean up vectors for files that no longer exist — runs
            // unconditionally so deletions while the server was down are caught
            // even when filesForEmbedding is empty (mirroring the note-side cleanup).
            const canCleanUpFileVectors =
              fileContentVectorEnabled &&
              selectAllFileContentPathsStmt &&
              selectAllFileChunkPathsStmt

            if (canCleanUpFileVectors) {
              // Query the live table instead of the pre-loop snapshot — files
              // the watcher indexed during the note embedding loop are in the
              // table but absent from the snapshot.
              const fileContentPaths = selectAllFileContentPathsStmt.all().map((file) => file.path)
              const currentFilePaths = new Set(fileContentPaths)
              const indexedFileChunkPaths = selectAllFileChunkPathsStmt
                .all()
                .map((chunkPath) => chunkPath.file_path)

              // A file counts as gone when it has no file_content row, so a PDF keeps
              // its chunks through its name-only row until the PDF pass embeds it.
              const deletedFilePaths = indexedFileChunkPaths.filter(
                (path) => !currentFilePaths.has(path),
              )

              if (deletedFilePaths.length > 0) {
                for (const path of deletedFilePaths) {
                  removeFileChunksAndVectors(path)
                }
                logger.info("cleaned up vectors for deleted files", {
                  count: deletedFilePaths.length,
                })
              }
            }

            if (filesForEmbedding.length > 0) {
              let fileChunksEmbedded = 0
              let fileEmbedErrors = 0
              for (const file of filesForEmbedding) {
                const fileVersionIsCurrent = isCurrentSourceVersion(
                  { sourcePath: file.path, sourceVersion: file.sourceVersion },
                  logger,
                )

                if (!fileVersionIsCurrent) continue

                try {
                  fileChunksEmbedded += await embedAndStoreFileChunks(
                    { filePath: file.path, sourceVersion: file.sourceVersion },
                    logger,
                  )
                } catch (err) {
                  fileEmbedErrors++
                  logger.warn("failed to embed file content", {
                    path: file.path,
                    error: describeError(err),
                  })
                }

                await setImmediateAsync()
              }
              logger.info("file content embedding pass complete", {
                files: filesForEmbedding.length,
                fileChunksEmbedded,
                ...(fileEmbedErrors > 0 ? { fileEmbedErrors } : {}),
              })
            }

            logger.info("embedding pass complete", {
              notes: indexedNoteSources.length,
              chunksEmbedded,
              ...(entriesEmbedded > 0 ? { entriesEmbedded } : {}),
              ...(embedErrors > 0 ? { embedErrors } : {}),
            })
          })()
        : Promise.resolve()

    // Log but don't crash on unhandled embedding errors
    embeddingPromise.catch((err) => {
      logger.error("embedding pass failed", { error: describeError(err) })
    })

    // The body-tag pass also runs in the background, so startup never waits on
    // the parser. It awaits each note's parse before queuing the next, and the
    // parser takes queued notes in order, so a note the file watcher parses
    // waits behind at most one note of this pass.
    const bodyTagPromise = (async () => {
      const passStart = performance.now()
      // Each note's parse outcome, or "superseded" when a later write replaced
      // the version this rebuild wrote
      const noteResults: Array<BodyTagParseResult["outcome"] | "superseded"> = []
      const updatedPaths: string[] = []

      for (const note of indexedNoteSources) {
        if (sourceVersions.get(note.relativePath) !== note.sourceVersion) {
          noteResults.push("superseded")
          continue
        }

        const { body } = splitPropertiesBlock(note.content)
        const parseResult = await bodyTagParser.parse({ notePath: note.relativePath, body }, logger)

        // The server's shutdown handler closes the parser, and the pass stops with it
        if (parseResult.outcome === "closed") {
          logger.info("body-tag pass stopped because the parser closed", {
            notes: indexedNoteSources.length,
            notesReached: noteResults.length,
          })
          return
        }

        // A worker that cannot start says nothing about the notes, so the pass
        // stops, and every note it has not reached keeps the tags stored before
        // the restart. The parser has already logged why.
        if (parseResult.outcome === "unavailable") {
          logger.warn("body-tag pass stopped because the body-tag worker could not start", {
            notes: indexedNoteSources.length,
            notesReached: noteResults.length,
          })
          return
        }

        // Checked again after the parse, with no await before the write, so a
        // write or removal during the parse wins
        if (sourceVersions.get(note.relativePath) !== note.sourceVersion) {
          noteResults.push("superseded")
          continue
        }

        noteResults.push(parseResult.outcome)
        const bodyTagsJson = JSON.stringify(bodyTagsFromParseResult(parseResult))
        const storedBodyTagsJson = JSON.stringify(storedBodyTags.get(note.relativePath) ?? [])

        // Pass 1 wrote the stored tags into this note's row, so only a change
        // needs a write
        if (bodyTagsJson !== storedBodyTagsJson) {
          updateBodyTagsStmt.run(bodyTagsJson, note.relativePath)
          updatedPaths.push(note.relativePath)
        }
        await setImmediateAsync()
      }

      const countNoteResults = (result: (typeof noteResults)[number]): number => {
        return noteResults.filter((noteResult) => noteResult === result).length
      }
      logger.info("body-tag pass complete", {
        notes: indexedNoteSources.length,
        parsed: countNoteResults("parsed"),
        withoutCandidate: countNoteResults("no-candidate"),
        overLimit: countNoteResults("over-limit"),
        failed: countNoteResults("failed"),
        superseded: countNoteResults("superseded"),
        updated: updatedPaths.length,
        durationMs: Math.round(performance.now() - passStart),
      })
    })()

    bodyTagPromise.catch((error) => {
      logger.error("body-tag pass failed", { error: describeError(error) })
    })

    type PdfAwaitingText = (typeof pdfsAwaitingText)[number]

    /** The extractor's outcome, or "failed" when extraction threw, which is logged. */
    const extractPdfTextForIndex = async (
      file: PdfAwaitingText,
    ): Promise<PdfIndexExtraction | { status: "failed" }> => {
      try {
        return await pdfExtractor.extractForIndex({ path: file.relativePath }, logger)
      } catch (error) {
        // describeErrorForLog keeps the cause, which carries the child's own reason.
        logger.warn("PDF content pass could not index file", {
          path: file.relativePath,
          ...describeErrorForLog(error),
        })
        return { status: "failed" }
      }
    }

    /** The published row's version, or undefined when the write failed; the failure is logged. */
    const publishPdfText = (file: PdfAwaitingText, text: string): symbol | undefined => {
      try {
        return upsertFileContent(
          {
            filePath: file.relativePath,
            rawContent: text,
            fileStat: { mtimeMs: file.modifiedAtMs, size: file.sizeBytes },
          },
          logger,
        )
      } catch (error) {
        logger.warn("PDF content pass could not publish file", {
          path: file.relativePath,
          ...describeErrorForLog(error),
        })
        return undefined
      }
    }

    /** Removes the kept chunks and vectors of a PDF the pass leaves name-only. A failure is
     *  logged like a failed publish, so one PDF's failed delete never stops the pass. */
    const removeUnpublishedPdfChunksAndVectors = (file: PdfAwaitingText): void => {
      try {
        removeFileChunksAndVectors(file.relativePath)
      } catch (error) {
        logger.warn("PDF content pass could not remove old chunks and vectors", {
          path: file.relativePath,
          ...describeErrorForLog(error),
        })
      }
    }

    /** Extracts and publishes each PDF in turn, then embeds the published PDFs. The first
     *  extraction waits inside the extractor until the server has listened, so the pass never
     *  delays startup. */
    const pdfPass = (async (): Promise<void> => {
      const passStart = performance.now()
      // An extraction or publish failure is the PDF's own, logged per file, and the pass goes on.
      // An embedding failure is the server's, so the pass finishes the other files and then
      // rejects, and a caller awaiting completion sees it.
      const embeddingFailures: unknown[] = []
      // Every PDF's text is published before any PDF is embedded. Each
      // embedding waits while a tool call or prompt runs, so embedding inside
      // this loop would also hold back the next PDF's keyword text.
      const publishedPdfs: Array<{ relativePath: string; sourceVersion: symbol }> = []
      for (const file of pdfsAwaitingText) {
        const nameOnlyRowVersion = nameOnlyRowVersions.get(file.relativePath)
        // A name-only row whose write failed has no version. The live watcher writing or
        // removing the same path replaces its version, and that change wins over this pass; the
        // check runs again after each await.
        const nameOnlyRowIsCurrent = (): boolean => {
          if (!nameOnlyRowVersion) return false
          return sourceVersions.get(file.relativePath) === nameOnlyRowVersion
        }

        if (pdfTooLargeToExtract(file)) {
          logger.debug("PDF over MAX_FILE_BYTES kept name-only", { path: file.relativePath })
          continue
        }
        if (!nameOnlyRowIsCurrent()) continue
        const extraction = await extractPdfTextForIndex(file)

        // No await separates this check from the removals below, so a newer watcher write
        // keeps its own chunks and vectors.
        if (!nameOnlyRowIsCurrent()) continue
        switch (extraction.status) {
          // Only shutdown's cancellation gets past the check above, because the watcher replaces
          // the PDF's row before it supersedes a request. The next boot reuses the kept vectors.
          case "cancelled":
            continue
          // The PDF stays name-only, so its kept chunks and vectors would answer for text that
          // search no longer has.
          case "failed":
            removeUnpublishedPdfChunksAndVectors(file)
            continue
          case "extracted": {
            const publishedVersion = publishPdfText(file, extraction.result.text)

            // A failed write leaves the name-only row, as a failed extraction does.
            if (!publishedVersion) {
              removeUnpublishedPdfChunksAndVectors(file)
              continue
            }
            publishedPdfs.push({ relativePath: file.relativePath, sourceVersion: publishedVersion })
            break
          }
          // A new extraction status fails to compile here until the pass handles it
          default: {
            const unhandledExtraction: never = extraction
            throw new Error(
              `unhandled PDF extraction status: ${JSON.stringify(unhandledExtraction)}`,
            )
          }
        }
      }

      for (const { relativePath, sourceVersion } of publishedPdfs) {
        try {
          await embedAndStoreFileChunks({ filePath: relativePath, sourceVersion }, logger)
        } catch (error) {
          embeddingFailures.push(error)
          logger.error("PDF embedding failed", {
            path: relativePath,
            ...describeErrorForLog(error),
          })
        }
      }
      logger.info("PDF content pass complete", {
        scheduledFiles: pdfsAwaitingText.length,
        // Files whose text reached the index, so the summary reports coverage
        // rather than the schedule
        publishedFiles: publishedPdfs.length,
        durationMs: Math.round(performance.now() - passStart),
      })

      if (embeddingFailures.length > 0) {
        throw new AggregateError(embeddingFailures, "PDF embedding pass failed")
      }
    })()
    // Logged here like the sibling passes, so a caller may leave the pass unawaited.
    pdfPass.catch((error: unknown) => {
      logger.error("PDF content pass failed", { error: describeError(error) })
    })
    return {
      count: indexedNotes.length,
      embedding: embeddingPromise,
      bodyTags: bodyTagPromise,
      pdfPass,
    }
  }

  // ── Trash entries (retention-sweep bookkeeping) ──────────────

  type TrashEntryRow = { trash_path: string; trashed_at: number; file_identity: string | null }

  const upsertTrashEntryStmt = db.prepare(`
    INSERT OR REPLACE INTO trash_entries (trash_key, trash_path, trashed_at, file_identity)
    VALUES (?, ?, ?, ?)
  `)
  const selectTrashEntryStmt = db.prepare<[string], TrashEntryRow>(
    `SELECT trash_path, trashed_at, file_identity FROM trash_entries WHERE trash_key = ?`,
  )
  const selectAllTrashEntriesStmt = db.prepare<[], TrashEntryRow>(
    `SELECT trash_path, trashed_at, file_identity FROM trash_entries`,
  )
  const selectExpiredTrashEntriesStmt = db.prepare<[number], TrashEntryRow>(
    `SELECT trash_path, trashed_at, file_identity FROM trash_entries WHERE trashed_at < ?`,
  )
  const deleteTrashEntryStmt = db.prepare(`DELETE FROM trash_entries WHERE trash_key = ?`)

  const toTrashEntry = (row: TrashEntryRow): TrashEntry => {
    return { trashPath: row.trash_path, trashedAt: row.trashed_at, fileIdentity: row.file_identity }
  }

  /** Records a file this server moved to .trash/ — the retention sweep only
   *  ever deletes recorded entries, and only while the file at the path still
   *  has the recorded identity. Reusing a path (or a case alias of one, via
   *  the folded key) replaces the old row, restarting the retention clock for
   *  the file now at that path. */
  const recordTrashEntry = (entry: { trashPath: string; fileIdentity: string }): void => {
    upsertTrashEntryStmt.run(
      caseFoldPath(entry.trashPath),
      entry.trashPath,
      DateTime.now().toUnixInteger(),
      entry.fileIdentity,
    )
  }

  /** Looks the row up by the case-folded key, so the returned trashPath is
   *  the spelling recorded last, which can be a case alias of the argument. */
  const getTrashEntry = (trashPath: string): TrashEntry | null => {
    const row = selectTrashEntryStmt.get(caseFoldPath(trashPath))

    if (!row) return null
    return toTrashEntry(row)
  }

  /** Every recorded trash entry — the orphan purge's candidate list. */
  const listAllTrashEntries = (): TrashEntry[] => {
    return selectAllTrashEntriesStmt.all().map(toTrashEntry)
  }

  /** Rows recorded strictly before the cutoff — the sweep's candidate list. */
  const listExpiredTrashEntries = (cutoffEpochSeconds: number): TrashEntry[] => {
    return selectExpiredTrashEntriesStmt.all(cutoffEpochSeconds).map(toTrashEntry)
  }

  const deleteTrashEntry = (trashPath: string): void => {
    deleteTrashEntryStmt.run(caseFoldPath(trashPath))
  }

  // ── Query context + delegation ───────────────────────────────

  const queryContext: queries.SearchQueryContext = {
    db,
    vector: {
      embedder,
      knnSearchStmt,
      knnSearchInFolderStmt,
      selectNoteMetadataStmt,
    },
    reranker,
    ranking: options?.ranking,
    selectFirstChunkStmt,
    // Null when no memory dir is configured — memoryRecall rejects with a
    // remediation message. KNN statements are additionally null without an embedder
    // (lexical-only recall).
    memory: memoryFtsSearchStmt
      ? {
          embedder,
          ftsSearchStmt: memoryFtsSearchStmt,
          knnStmt: memoryKnnStmt,
          knnInFileStmt: memoryKnnInFileStmt,
        }
      : null,
    fileContentFts: searchFileContentFtsStmt ? { searchStmt: searchFileContentFtsStmt } : null,
    fileContentVector:
      fileContentKnnSearchStmt && fileContentKnnSearchInFolderStmt
        ? {
            knnSearchStmt: fileContentKnnSearchStmt,
            knnSearchInFolderStmt: fileContentKnnSearchInFolderStmt,
            selectFirstFileChunkStmt,
          }
        : null,
    selectFileContentMetadataStmt,
  }

  /** Binds the query context as the first argument of a query function,
   *  producing the two-arg (params, logger) signature the factory exposes. */
  const bindQueryContext = <P, R>(
    fn: (context: queries.SearchQueryContext, params: P, logger: Logger) => R,
  ): ((params: P, logger: Logger) => R) => {
    return (params, logger) => fn(queryContext, params, logger)
  }

  return {
    upsertNote,
    embedNote,
    removeNote,
    rebuildFromVault,
    upsertNonMdFile,
    removeNonMdFile,
    upsertFileContent,
    removeFileContent,
    embedFileContent,
    recordTrashEntry,
    getTrashEntry,
    listAllTrashEntries,
    listExpiredTrashEntries,
    deleteTrashEntry,
    fullTextSearch: bindQueryContext(queries.fullTextSearch),
    hybridSearch: bindQueryContext(hybridSearch),
    memoryRecall: bindQueryContext(queries.memoryRecall),
    searchByTag: bindQueryContext(queries.searchByTag),
    searchByFolder: bindQueryContext(queries.searchByFolder),
    listTasks: bindQueryContext(queries.listTasks),
    listAllTags: bindQueryContext(queries.listAllTags),
    recentNotes: bindQueryContext(queries.recentNotes),
    listPropertyKeys: bindQueryContext(queries.listPropertyKeys),
    listPropertyValues: bindQueryContext(queries.listPropertyValues),
    searchByProperty: bindQueryContext(queries.searchByProperty),
    getBacklinks: bindQueryContext(queries.getBacklinks),
    getOutgoingLinks: bindQueryContext(queries.getOutgoingLinks),
    findOrphans: bindQueryContext(queries.findOrphans),
    brokenLinkCount: bindQueryContext(queries.brokenLinkCount),
    modifiedOnDate: bindQueryContext(queries.modifiedOnDate),
    vaultStats: bindQueryContext(queries.vaultStats),
    fileContentIndexingEnabled: fileToolsEnabled,
    statusRegistry,
    trackForegroundWork: foregroundWork.track,
  }
}

export type SearchIndex = ReturnType<typeof createSearchIndex>

/** A file this server moved to .trash/, as recorded for the retention sweep. */
export type TrashEntry = {
  trashPath: string
  /** Unix time when the row was recorded, rounded down to a whole second. */
  trashedAt: number
  /** The recorded file's `TrashFileState.identity`; null on a row recorded
   *  before identities were kept, which the sweep cannot match to any file. */
  fileIdentity: string | null
}

/** The slice of the index the trash sweeper needs — injected so
 *  vault-operations/ never runtime-imports search/ (lint-enforced layering). */
export type TrashEntryStore = Pick<
  SearchIndex,
  "listAllTrashEntries" | "listExpiredTrashEntries" | "getTrashEntry" | "deleteTrashEntry"
>
