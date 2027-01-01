import Database from "better-sqlite3"
import { DateTime } from "luxon"
import { realpathSync } from "node:fs"
import { readFile, stat } from "node:fs/promises"
import { basename, dirname, join, posix, resolve } from "node:path"
import { setImmediate as setImmediateAsync } from "node:timers/promises"
import type { Logger } from "../../logger.js"
import { parseLeadingCallout } from "../obsidian-markdown/callouts.js"
import type { LeadingCallout } from "../obsidian-markdown/callouts.js"
import { extractCanvasLinks } from "../obsidian-markdown/canvas.js"
import { getFileKind, isCanvasPath } from "../obsidian-markdown/file-kinds.js"
import type { FileKind } from "../obsidian-markdown/file-kinds.js"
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
import { contentHash, type Embedder, type VectorSettings } from "./embedder.js"
import type { Reranker } from "./reranker.js"
import { buildChunkMetadataPrefix, chunkContent, memoryEntryModelText } from "./chunker.js"
import type { PdfExtractor, PdfIndexExtraction } from "../vault-operations/pdf-extractor.js"
import { caseFoldPath } from "../../utils/case-fold-path.js"
import { groupBySize } from "../../utils/group-by-size.js"
import { isErrnoException } from "../../utils/is-errno-exception.js"
import { describeError, describeErrorForLog } from "../../utils/describe-error.js"
import { isMissingPathError } from "../../utils/fs.js"
import { getUtf8BytePrefix } from "../../utils/get-utf8-byte-prefix.js"
import { mapWithConcurrency } from "../../utils/map-with-concurrency.js"
import { createActivityTracker } from "../../utils/activity-tracker.js"
import {
  isString,
  coerceToArray,
  buildChunkTitleLine,
  buildFtsMetadataText,
  buildFtsNameText,
  parseRecord,
  parseStringArray,
} from "./search-helpers.js"
import { parseNoteSkippingUnreadableBlock } from "../obsidian-markdown/frontmatter.js"
import {
  bodyTagNamesFromParseResult,
  type BodyTagParser,
  type BodyTagParseResult,
} from "./body-tag-parser.js"
import * as queries from "./search-queries.js"
import { retrieveSearchCandidates } from "./search-retrieval.js"
import type { RetrieveSearchCandidates } from "./search-retrieval.js"
import {
  prepareNoteTextStatement,
  prepareSearchStatements,
  registerSearchExtensions,
} from "./search-statements.js"
import type { SearchRetrievalSettings } from "./search-statements.js"
import { memoryRecall } from "./memory-recall.js"
import { hybridSearch } from "./hybrid-search.js"
import { searchTags } from "./tag-queries.js"
import { listTasks, searchTasks } from "./task-queries.js"
import { createTaskTagTexts, createTaskTagTextTables } from "./task-tag-texts.js"
import { createVectorTableCompaction } from "./vector-table-compaction.js"
import type { VectorTableName } from "./vector-table-compaction.js"
import { createPdfLaterPagesReader, type PublishedPdf } from "./pdf-later-pages.js"
import {
  fileTextToIndexedText,
  isCanvasTooLargeToIndex,
  MAX_SEARCH_ROW_TEXT_BYTES,
  MAX_KEYWORD_INDEXED_FILE_TEXT_BYTES,
  readFileSearchText,
  splitDeepTextParts,
  splitFollowingTextParts,
  type SearchRowReader,
} from "./search-row-text.js"
import {
  compareVaultWithIndex,
  createStoredFileIndexes,
  listVaultFiles,
  markEveryFileUnread,
  readStoredTimesAndSizes,
  statVaultFile,
  type RefusesLink,
  type VaultFile,
} from "./vault-comparison.js"

// ── File content indexing constants ─────────────────────────────

/** Files read at once while indexing from disk, by a start and by
 *  the file watcher's startup batch, so a large vault cannot open every file
 *  at once. */
export const INDEXING_FILE_READ_CONCURRENCY = 16

/** File kinds whose indexed text is also embedded for semantic search. A
 *  script is found by keyword only, because the markdown chunker reads its
 *  "# comment" lines as headings. */
const EMBEDDED_FILE_KINDS: ReadonlySet<FileKind> = new Set(["canvas", "pdf", "text", "svg", "html"])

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
  /** Every property of the note, the ones with a field of their own included. */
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

/** searchTasks response: the tasks nearest the query. It has no total, because with vectors every
 *  task the filters keep is ranked, so a count would say nothing about matches. */
export type SearchTasksResult = { tasks: TaskEntry[]; search_mode: "hybrid" | "fts" }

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
 *  ascending date order; total counts every entry the recall kept before the
 *  limit, so truncated = total > entries.length tells the client the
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
// The links that notes and Canvases hold are tracked in a `links` table
// (source → target) to power backlink queries, outgoing link lookups, and
// orphan detection.
// The link grammar — recognizing, parsing, and resolving links — lives in
// ../obsidian-markdown/links.ts; this section only composes it for indexing.
//
// Indexing flow:
//   1. links.extractFromBody() parses wikilinks ([[target]]) and markdown
//      links ([text](target) / ![alt](target)) from the note body (skipping fenced code
//      blocks and inline code spans); links.extractFromFrontmatter() adds
//      [[wikilinks]] from frontmatter property values (e.g. related:).
//   2. links.resolveNoteOrAsset(), which the mover uses too, maps each raw
//      target to a note path, or to a non_md_files path when no note matches.
//   3. upsertNote stores each link's resolved target beside its text. Unresolved
//      targets are stored as-is (raw text) for broken-link detection.
//      upsertFileContent stores the links typed in a Canvas's text cards the
//      same way, and each exact path the Canvas holds as an "exact-path" row,
//      which step 4 never reads.
//   4. Each link re-resolves from its text when the files it could name change:
//      - adding a file new to the index re-resolves the links whose name
//        matches it, covering Obsidian's "link first, create later" workflow
//        and a file that now ranks before the one a link reached;
//      - removing a file re-resolves the links that pointed at it.
//      A rename therefore ends where a first index would put each link, whichever
//      of its two events arrives first.
//   5. updateFromVault fixes the list of paths links resolve against to the vault's
//      listing while it writes, so a link to a file it has not written yet resolves too.

/** "link" is typed in a note or a Canvas text card and resolves like one;
 *  "exact-path" is a Canvas file card or group background, stored as the exact
 *  path it names. */
type LinkKind = "link" | "exact-path"

/** A "link" row's key without its link_kind, which re-resolution reads and updates. */
type StoredLink = { source: string; target: string; linkText: string }

/** What an embedding pass did with its notes. */
type EmbeddingTotals = {
  notes: number
  chunksEmbedded: number
  entriesEmbedded: number
  embedErrors: number
}

/** Each background pass logs its own failure, so a caller may leave its promise unawaited. The passes
 *  behind the promises go over the files read before the server listens, which are the new and
 *  changed ones and every memory file, and the PDF pass also over the kept PDFs. */
export type UpdateResult = {
  /** The notes read and indexed before the server listens. */
  count: number
  /** Resolves once those notes, their memory entries and those files other than PDFs are embedded,
   *  apart from a large text file that `rereadStoredFiles` has already written again, which that
   *  pass embeds.
   *  Tasks and tags are embedded apart from it: once this and `bodyTags` settle, or earlier when a
   *  note is saved. Nothing awaits them. */
  embedding: Promise<EmbeddingTotals>
  bodyTags: Promise<void>
  /** Resolves once each PDF has its text, later pages included, and its vectors. Rejects only when
   *  a PDF's embedding failed; an extraction or publish failure is the PDF's own and is logged per
   *  file.
   *  The extractor holds the extractions until `pdfExtractor.startIndexing()`, which server.ts
   *  calls once it listens. */
  pdfPass: Promise<void>
  /** Reads the rest of each large text file whose search row the start wrote, then every kept file
   *  except the PDFs that `pdfPass` reads. It embeds what changed, and logs "embedding pass complete"
   *  once the files behind `embedding` are done too. Call it on every start, once the server listens:
   *  until it reaches a kept file, search answers from what an earlier start or an earlier release
   *  made of it. */
  rereadStoredFiles: () => Promise<void>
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

/** How long a background model call (a chunk, a task or tag, or a batch of
 *  memory entries) waits for running tool calls and prompts to finish.
 *  - A model call holds the JavaScript thread until it returns (see
 *    `computeVectors` in embedder.ts), so one made during a tool call delays
 *    that call by one inference.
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

/** How long the re-read pass works before it waits for running tool calls. The wait ends after
 *  BACKGROUND_EMBED_MAX_WAIT_MS, so a tool call that never ends gives the pass about a sixth of the
 *  time, and the pass still finishes within minutes on a server that is never idle. */
const REREAD_WORK_BETWEEN_WAITS_MS = 1000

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
 *    changed chunks reads no rows.
 *  - All rows are read at once, and the caller looks a chunk up before it writes
 *    any vector. A write overwrites a stored vector in place, so a later read
 *    could miss the vector of a chunk that moved.
 *  - Vectors the model returns during the job are added, so repeated new text
 *    reaches the model once. */
const createStoredVectorLookup = (
  readStoredVectors: () => readonly StoredVectorRow[],
): StoredVectorLookup => {
  // Null until the first lookup reads the stored rows
  let vectorsByHash: Map<string, Buffer> | null = null

  const loadVectorsByHash = (): Map<string, Buffer> => {
    vectorsByHash ??= new Map(
      readStoredVectors().map((vector) => [vector.content_hash, vector.embedding]),
    )
    return vectorsByHash
  }

  return {
    find: (hash: string): Buffer | undefined => loadVectorsByHash().get(hash),
    remember: (hash: string, vectorBytes: Buffer): void => {
      loadVectorsByHash().set(hash, vectorBytes)
    },
  }
}

/** Stores the vector of a chunk whose row was just written, inside that write's transaction.
 *  - A chunk that had a vector gets the new one in its place. Deleting and inserting would move the
 *    vector to the newest block and leave its slot in an older block empty, and every search reads
 *    the empty slots too (vector-table-compaction.ts). */
const storeVector = (params: {
  updateVectorStmt: Database.Statement<[Buffer, bigint]>
  insertVectorStmt: Database.Statement<[bigint, Buffer]>
  /** Undefined only in its type, because an upsert with RETURNING always gives its row. */
  chunkRow: { id: number } | undefined
  vectorBytes: Buffer
}): void => {
  const { updateVectorStmt, insertVectorStmt, chunkRow, vectorBytes } = params

  if (!chunkRow) throw new Error("chunk upsert returned no row")

  const vectorKey = BigInt(chunkRow.id)
  const { changes: updatedVectors } = updateVectorStmt.run(vectorBytes, vectorKey)

  if (updatedVectors === 0) insertVectorStmt.run(vectorKey, vectorBytes)
}

/** The note's `title` property when it is text, else its file name without `.md`. */
const resolveNoteTitle = (params: {
  frontmatter: Record<string, unknown>
  notePath: string
}): string => {
  const { frontmatter, notePath } = params
  return isString(frontmatter.title) ? frontmatter.title : basename(notePath, ".md")
}

/** The note's `type` property when it is text, else null. */
const resolveNoteType = (frontmatter: Record<string, unknown>): string | null => {
  return isString(frontmatter.type) ? frontmatter.type : null
}

/** Matches the space between a full date and HH:MM. Templater writes created dates as
 *  `2024-03-02 10:00` by default, and Obsidian reads that form as a date. */
const DATE_TIME_SPACE_PATTERN = /(?<=^\d{4}-\d{2}-\d{2}) (?=\d{2}:\d{2})/

/** Matches text that is a date up to its `T` (Luxon also takes `t`) or its end. Luxon reads a
 *  time with no date (`10:00`, `1030Z`) as that time on the current day. */
const DATE_START_PATTERN = /^[+-]?\d{4}[\dW-]*(?:[Tt]|$)/

/** The note's `created` property as a full ISO timestamp with the server's UTC offset, or null
 *  when it is missing or not a date.
 *  A note with a null created date never matches a created filter. */
const resolveCreatedDate = (frontmatter: Record<string, unknown>): string | null => {
  const { created } = frontmatter

  if (!isString(created)) return null

  const isoText = created.replace(DATE_TIME_SPACE_PATTERN, "T")

  if (!DATE_START_PATTERN.test(isoText)) return null

  // toISO() returns null for text Luxon cannot parse
  return DateTime.fromISO(isoText).toISO()
}

// ── File content statements ─────────────────────────────────────

/** Rowids file_content_deep_fts sets aside for one file: part n of the file whose search row has
 *  rowid r, counting from 0, is stored at r × DEEP_PART_ROWIDS_PER_FILE + n, so one rowid range
 *  holds every part. A part is at least three quarters of 100 KiB, so 4 MiB of text makes at
 *  most 55 parts. A PDF is cut read by read: 41 reads of 100 KiB make two parts each, and at most
 *  four more end at the 500-page limit, which makes about 90. Both are far under this. */
const DEEP_PART_ROWIDS_PER_FILE = 1024

/** The first and last rowid file_content_deep_fts sets aside for a file's parts. They are BigInts
 *  because better-sqlite3 binds a number as REAL, and FTS5 ignores a REAL rowid limit: each query
 *  over the range would then read every file's parts. */
const getDeepPartRowidRange = (fileRowid: number): { first: bigint; last: bigint } => {
  const rangeStart = BigInt(fileRowid * DEEP_PART_ROWIDS_PER_FILE)

  return { first: rangeStart, last: rangeStart + BigInt(DEEP_PART_ROWIDS_PER_FILE - 1) }
}

/** The write statements over the file_content tables, which exist only while file tools are on. Each
 *  file_content_fts row has its file_content row's rowid, as the comment above upsertNotesStmt
 *  explains, and each file_content_deep_fts row a rowid in its file's range. */
const prepareFileContentStatements = (db: Database.Database) => {
  return {
    upsertRow: db.prepare<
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
    ),
    deleteRow: db.prepare<[string], { rowid: number }>(
      `DELETE FROM file_content WHERE path = ? RETURNING rowid`,
    ),
    deleteFtsRow: db.prepare<[number]>(`DELETE FROM file_content_fts WHERE rowid = ?`),
    insertFtsRow: db.prepare<[number, string, string, string]>(
      `INSERT INTO file_content_fts (rowid, path, title, content) VALUES (?, ?, ?, ?)`,
    ),
    selectRowid: db.prepare<[string], { rowid: number }>(
      `SELECT rowid FROM file_content WHERE path = ?`,
    ),
    deleteDeepParts: db.prepare<[bigint, bigint]>(
      `DELETE FROM file_content_deep_fts WHERE rowid BETWEEN ? AND ?`,
    ),
    selectLastDeepPart: db.prepare<[bigint, bigint], { rowid: number }>(
      `SELECT rowid FROM file_content_deep_fts WHERE rowid BETWEEN ? AND ?
       ORDER BY rowid DESC LIMIT 1`,
    ),
    insertDeepPart: db.prepare<[bigint, string, string]>(
      `INSERT INTO file_content_deep_fts (rowid, path, content) VALUES (?, ?, ?)`,
    ),
  }
}

// ── Vector tables ───────────────────────────────────────────────

/** The settings assumed for a database that records none. Any vectors in it come from a release
 *  that ran this model only, so the value stays as it is when the default model changes. */
const UNRECORDED_VECTOR_SETTINGS: VectorSettings = {
  model: "Xenova/bge-small-en-v1.5",
  dimensions: 384,
  passagePrefix: "",
}

/** The search_settings row that records the settings the stored vectors were made with. */
const VECTOR_SETTINGS_KEY = "vector_settings"

/** Names each key because the result is compared as text: adding, renaming or reordering one makes
 *  every install embed its vault again. */
const serializeVectorSettings = (vectorSettings: VectorSettings): string => {
  const { model, dimensions, passagePrefix } = vectorSettings
  return JSON.stringify({ model, dimensions, passagePrefix })
}

/** Creates the tables that hold embedded text and its vectors, for notes always and for memory
 *  entries and files while their feature is on, and returns the names of the vector tables.
 *  - When the stored vectors were made with other settings, it drops the tables first, and the
 *    embedding pass then embeds the whole vault again. Deleting the rows would not do, because a
 *    vector column's width is fixed when its table is created.
 *  - One transaction covers it all, so a crash can't leave recorded settings that don't match the
 *    stored vectors. */
const createVectorTables = (
  db: Database.Database,
  params: { vectorSettings: VectorSettings; memoryEnabled: boolean; fileToolsEnabled: boolean },
): VectorTableName[] => {
  const { vectorSettings, memoryEnabled, fileToolsEnabled } = params
  const vectorColumn = `embedding float[${String(vectorSettings.dimensions)}]`
  const currentSettings = serializeVectorSettings(vectorSettings)

  const createTables = db.transaction(() => {
    db.exec(`
      CREATE TABLE IF NOT EXISTS search_settings (
        key   TEXT PRIMARY KEY,
        value TEXT NOT NULL
      );
    `)
    const settingsRow = db
      .prepare<[string], { value: string }>("SELECT value FROM search_settings WHERE key = ?")
      .get(VECTOR_SETTINGS_KEY)
    const recordedSettings =
      settingsRow?.value ?? serializeVectorSettings(UNRECORDED_VECTOR_SETTINGS)

    // - The chunk tables go with the vectors, because embedding skips a chunk whose stored hash
    //   matches its text. A task's or tag's text stays and loses only its vector, because a text
    //   with no vector is always embedded.
    // - The tables of a feature that is off are dropped too. Otherwise its old vectors would be
    //   searched again when the feature comes back on.
    if (recordedSettings !== currentSettings) {
      db.exec(`
        DROP TABLE IF EXISTS note_vectors;
        DROP TABLE IF EXISTS note_chunks;
        DROP TABLE IF EXISTS memory_entry_vectors;
        DROP TABLE IF EXISTS file_content_vectors;
        DROP TABLE IF EXISTS file_content_chunks;
        UPDATE task_tag_texts SET embedding = NULL;
      `)
    }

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
        ${vectorColumn}
      );
    `)

    if (memoryEnabled) {
      // distance_metric=cosine (unlike note_vectors' L2 default): ordering is
      // identical on L2-normalized vectors, but memoryRecall's fallback
      // cut is a distance margin, which needs the interpretable cosine scale.
      db.exec(`
        CREATE VIRTUAL TABLE IF NOT EXISTS memory_entry_vectors USING vec0(
          entry_id  INTEGER PRIMARY KEY,
          ${vectorColumn} distance_metric=cosine
        );
      `)
    }

    if (fileToolsEnabled) {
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
          ${vectorColumn}
        );
      `)
    }

    db.prepare("INSERT OR REPLACE INTO search_settings (key, value) VALUES (?, ?)").run(
      VECTOR_SETTINGS_KEY,
      currentSettings,
    )
  })

  // Immediate because the transaction can read before its first write; see the busy_timeout comment
  // where the database opens.
  createTables.immediate()

  const memoryTables: VectorTableName[] = memoryEnabled ? ["memory_entry_vectors"] : []
  const fileTables: VectorTableName[] = fileToolsEnabled ? ["file_content_vectors"] : []
  return ["note_vectors", ...memoryTables, ...fileTables]
}

// ── Startup reads ───────────────────────────────────────────────

/** The most file bytes, and the most files, a start reads and writes as one group. It holds one
 *  group's text at a time. 32 MiB is twice the largest HTML page or script the index reads, and the
 *  file count keeps a group of files with little or no text from growing without end. */
const MAX_STARTUP_GROUP_BYTES = 32 * 1024 * 1024
const MAX_STARTUP_GROUP_FILES = 256

/** What a start or the re-read pass found in a file. */
type FileReading =
  | { status: "note"; content: string }
  | { status: "text"; text: string }
  // Search keeps none of the file's text, so its row holds the name only
  | { status: "name-only" }
  // The PDF pass reads the text once the server listens
  | { status: "pdf-awaiting-text" }
  // File tools are off, so the file gets no search row
  | { status: "no-search-row" }
  // The read failed, which is already logged. `accessDenied` tells a file the server may not read
  // from a read that can succeed next time.
  | { status: "unreadable"; accessDenied: boolean }

const isAccessDenied = (error: unknown): boolean => {
  return isErrnoException(error, "EACCES") || isErrnoException(error, "EPERM")
}

// ── Search reads ────────────────────────────────────────────────

/** Runs a search's reads on the index's own connection, so they hold the calling thread until they
 *  are done. */
const createOwnConnectionRetrieve = (
  db: Database.Database,
  settings: SearchRetrievalSettings,
): RetrieveSearchCandidates => {
  const retrievalContext = {
    db,
    statements: prepareSearchStatements(db, settings),
    ranking: settings.ranking,
  }

  return async (params) => {
    return { ...retrieveSearchCandidates(retrievalContext, params), queueMs: 0 }
  }
}

// ── Factory ─────────────────────────────────────────────────────

/** Indexing the index or its journals writes another change for the watcher to index. */
const createDatabaseFileMatcher = (databasePath: string): ((path: string) => boolean) => {
  if (!databasePath || databasePath === ":memory:") return () => false

  const configuredDatabasePath = join(
    realpathSync(dirname(resolve(databasePath))),
    basename(databasePath),
  )

  // SQLite puts its journals beside the resolved file when its configured name is a link.
  const resolvedDatabasePath = realpathSync(databasePath)
  const databasePaths = new Set([
    configuredDatabasePath,
    resolvedDatabasePath,
    `${resolvedDatabasePath}-wal`,
    `${resolvedDatabasePath}-shm`,
    `${resolvedDatabasePath}-journal`,
  ])
  const databaseNames = new Set([...databasePaths].map((path) => basename(path)))

  return (path) => {
    if (!databaseNames.has(basename(path))) return false

    try {
      const storedPath = join(realpathSync(dirname(resolve(path))), basename(path))
      return databasePaths.has(storedPath)
    } catch (error) {
      if (isMissingPathError(error)) return false
      throw error
    }
  }
}

/** All of the search index's tables live in one SQLite database file.
 *  - Opening the database creates the schema, or migrates an older one.
 *  - The returned write methods keep the rows for notes, files, deep parts and vectors
 *    current, and updateFromVault brings them up to date at startup.
 *  - The returned read methods bind the queries in search-queries.ts, task-queries.ts,
 *    tag-queries.ts, hybrid-search.ts and memory-recall.ts to this database. */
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
     *  `statusRegistry`, so task writes classify with the map the index uses.
     *  A status-type change in the plugin needs a server restart, and an
     *  unchanged note's tasks take it once the re-read pass reaches the note. */
    statusRegistry?: ReadonlyMap<string, StatusClassification> | undefined
    /** Query-time overrides for hybridSearch (file-leg RRF weight, reranker
     *  kind prefix — defaults in search-retrieval.ts) plus the index-time
     *  enrichChunkMetadata, which changes stored chunk text and re-embeds
     *  every note when flipped. Omitted in production; the search-eval
     *  harness sets these to measure candidate values. */
    ranking?: queries.RankingTuning | undefined
    /** Gives hybridSearch another way to read this same database, with this
     *  index's settings: a server passes one that reads in a worker
     *  (search-retrieval-host.ts). When omitted, a search reads on this
     *  index's own connection, on the calling thread. */
    createRetrieve?: ((settings: SearchRetrievalSettings) => RetrieveSearchCandidates) | undefined
  },
  // Most of the factory's complexity comes from its feature-gated
  // `condition ? db.prepare(…) : null` statements, not from branching logic.
  // eslint-disable-next-line complexity -- this function is over the limit; split it before adding a branch
) => {
  const memoryDir = options?.memoryDir
  const fileToolsEnabled = options?.fileToolsEnabled ?? false
  const statusRegistry = options?.statusRegistry ?? DEFAULT_STATUS_REGISTRY
  const db = new Database(dbPath)
  const isDatabaseFile = createDatabaseFileMatcher(dbPath)

  registerSearchExtensions(db)

  // Lets the property-value counts in search-queries.ts group by JavaScript's client spelling:
  // String(1e-7) is "1e-7", while SQLite's CAST to TEXT produces "1.0e-07"
  db.function("property_value_text", { deterministic: true }, (value: unknown): string => {
    return String(value)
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

  // FTS5 doesn't support ALTER TABLE ADD COLUMN. When opening a warm database
  // that lacks the names column, which every older schema lacks, drop the table
  // so the CREATE below rebuilds it with the new schema. This start then reads
  // every file before the server listens.
  // - Some of those releases gave a file's row in file_content_fts another rowid
  //   than its file_content row, so no write would ever find the old row. That
  //   table is dropped too.
  // - The rows are marked before the drop, and notes_fts goes last, so a start
  //   that stops in between runs this again.
  const ftsColumns = db.prepare<unknown[], { name: string }>("PRAGMA table_info(notes_fts)").all()

  if (ftsColumns.length > 0 && !ftsColumns.some((column) => column.name === "names")) {
    markEveryFileUnread(db)
    db.exec("DROP TABLE IF EXISTS file_content_fts")
    db.exec("DROP TABLE notes_fts")
  }

  // The links primary key gained columns, which ALTER TABLE cannot add to a key.
  // A warm database whose links table lacks link_kind drops it, and the CREATE
  // below rebuilds it with idx_links_target and idx_links_name. This start
  // then reads every file before the server listens.
  const linkColumns = db.prepare<unknown[], { name: string }>("PRAGMA table_info(links)").all()

  if (linkColumns.length > 0 && !linkColumns.some((column) => column.name === "link_kind")) {
    markEveryFileUnread(db)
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
    -- - link_text is the target as the link extractors store it (links.extractAll
    --   for notes, extractCanvasLinks for Canvases), without heading or alias:
    --   a wikilink's as written, a markdown link's decoded as Obsidian stores it
    --   ([x](My%20Note.md) gives 'My Note.md'), and an exact path as it is.
    -- - link_kind is 'link' for a link typed in a note or a Canvas text card,
    --   and 'exact-path' for a Canvas file card or group background.
    -- - link_name is links.pathToLinkName(link_text) ('Folder/Real' gives
    --   'real'), the key an added file's names are looked up by.
    -- The defaults let an earlier release's (source, target) inserts succeed
    -- after a downgrade, each row keeping a distinct key. The re-read pass
    -- replaces those rows once this release starts again.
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

    -- basename holds the file name without its extension, which backlinks
    -- show as a file's title. No query reads base_path; it stays because an
    -- earlier release reads and writes it, so dropping it would break a
    -- downgrade onto this database.
    CREATE TABLE IF NOT EXISTS non_md_files (
      path      TEXT PRIMARY KEY,
      base_path TEXT NOT NULL,
      basename  TEXT NOT NULL,
      bytes     INTEGER
    );

    -- File links resolve in memory through links.resolveAsset, so no query reads
    -- these indexes; dropping them where an index database already holds them
    -- saves a write on every file insert.
    DROP INDEX IF EXISTS idx_non_md_base_path;
    DROP INDEX IF EXISTS idx_non_md_basename;
    DROP INDEX IF EXISTS idx_non_md_path_nocase;
    DROP INDEX IF EXISTS idx_non_md_base_path_nocase;
    DROP INDEX IF EXISTS idx_non_md_basename_nocase;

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

  // Before createVectorTables, which clears the texts' vectors when the settings changed
  createTaskTagTextTables(db)

  // Without an embedder, the search index operates in FTS5-only mode with no
  // model download or vector storage.
  const vectorTableNames = embedder
    ? createVectorTables(db, {
        vectorSettings: embedder.vectorSettings,
        memoryEnabled: memoryDir !== undefined,
        fileToolsEnabled,
      })
    : []

  // ── Memory-entry tables (vault_memory_recall) ──────────────────
  // Created whenever a memory dir is configured: the entry rows and their FTS
  // index power the lexical leg, which must work even with embeddings off.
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

      -- A file's text past its search row, in parts (splitDeepTextParts). A separate table, so
      -- its rows never change the row counts and lengths file_content_fts ranks by. It holds no
      -- title: a deep match's terms must be near each other in one column, and a match in the
      -- title alone is a search-row match.
      CREATE VIRTUAL TABLE IF NOT EXISTS file_content_deep_fts USING fts5(
        path UNINDEXED, content, tokenize='porter unicode61'
      );
    `)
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
  // "not yet statted", which no file's size matches, so this start reads the
  // file and fills it.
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

  createStoredFileIndexes(db, { fileToolsEnabled })

  // Prepared statements are compiled once here and reused across all calls.
  // Each returned statement retains its compiled SQL; preparing inside an
  // operation would compile it again on every invocation.

  // Each notes_fts row has its notes row's rowid, so a write finds the FTS row
  // by rowid. The file_content tables below are paired the same way.
  // - FTS5 cannot index path. Finding the row by path scans the whole table, so
  //   indexing thousands of notes or files would take time quadratic in
  //   their count.
  // - Ordinary writes keep both sides of a pair. A migration that drops a keyword table
  //   calls markEveryFileUnread first, so startup restores the pairing.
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
  const selectLinkSourcesStmt = db.prepare<[], { source: string }>(
    `SELECT DISTINCT source FROM links`,
  )
  // Check target absence against the vault listing, which includes files whose index rows are not written yet.
  const selectLinksWithUnlistedTargetsStmt = db.prepare<[string], StoredLink>(`
    SELECT source, target, link_text AS linkText FROM links
    WHERE link_kind = 'link' AND link_text <> ''
      AND target NOT IN (SELECT value FROM json_each(?))
  `)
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
  /** What the passes after a note's write need of its text: the title, the parsed properties and the
   *  text below the properties block. */
  const selectNoteTextStmt = db.prepare<
    [string],
    { title: string; properties: string; content: string }
  >(`SELECT title, properties, content FROM notes WHERE path = ?`)
  const updateBodyTagsStmt = db.prepare(`UPDATE notes SET body_tags = ? WHERE path = ?`)
  const selectBodyTagsStmt = db.prepare<[string], { body_tags: string }>(
    `SELECT body_tags FROM notes WHERE path = ?`,
  )

  /** The note paths every link resolves against, read from the notes table on first use.
   *  - links.resolve caches its lookups by array, so they last until a cleared list is read
   *    again as a new array.
   *  - A write that adds or removes a note clears the list inside its transaction, before
   *    anything resolves against it; an edit of an existing note keeps it.
   *  - A failed write that could have changed either list clears both (runListChangingWrite). */
  let cachedNotePaths: readonly string[] | undefined

  /** While a start writes files, the vault's listing, which every link resolves against in place of
   *  the rows written so far; undefined at any other time. */
  let startupLinkPaths:
    { notePaths: readonly string[]; nonMarkdownPaths: readonly string[] } | undefined

  const getNotePaths = (): readonly string[] => {
    if (startupLinkPaths) return startupLinkPaths.notePaths
    cachedNotePaths ??= selectAllNotePathsStmt.all().map((note) => note.path)
    return cachedNotePaths
  }

  // ── Non-markdown file awareness ────────────────────────────────
  //
  // Extensionless wikilinks (e.g. [[Trip Route]]) resolve against ALL vault
  // files, not just .md, although Obsidian leaves one that names no note
  // broken. The non_md_files table tracks non-markdown
  // file paths so unresolved link targets can be checked against it before
  // being counted as broken. Populated by updateFromVault, maintained
  // incrementally by the file watcher.

  const upsertNonMdFileStmt = db.prepare(
    `INSERT OR REPLACE INTO non_md_files (path, base_path, basename, bytes) VALUES (?, ?, ?, ?)`,
  )
  const selectNonMdPathStmt = db.prepare<[string], { path: string }>(
    `SELECT path FROM non_md_files WHERE path = ?`,
  )
  const deleteNonMdFileStmt = db.prepare(`DELETE FROM non_md_files WHERE path = ?`)
  const selectAllNonMdPathsStmt = db.prepare<unknown[], { path: string }>(
    `SELECT path FROM non_md_files`,
  )

  /** The non-markdown paths every file link resolves against, cached and cleared as
   *  getNotePaths' list is, by the writes that add or remove a file. */
  let cachedNonMarkdownPaths: readonly string[] | undefined
  const getNonMarkdownPaths = (): readonly string[] => {
    if (startupLinkPaths) return startupLinkPaths.nonMarkdownPaths
    cachedNonMarkdownPaths ??= selectAllNonMdPathsStmt.all().map((file) => file.path)
    return cachedNonMarkdownPaths
  }

  /** Clears both path lists, for a start and for a write that failed. */
  const clearPathListCaches = (): void => {
    cachedNotePaths = undefined
    cachedNonMarkdownPaths = undefined
  }

  /** Runs a transaction that can add or remove a note or file.
   *  - When it throws, both path lists are cleared, since it may have read a list holding a
   *    change the rollback undid.
   *  - The catch encloses the transaction call, so a failed COMMIT clears the lists too. */
  const runListChangingWrite = (write: () => void): void => {
    try {
      write()
    } catch (error) {
      clearPathListCaches()
      throw error
    }
  }

  // ── File content prepared statements (conditional on fileToolsEnabled) ──
  const fileContentStatements = fileToolsEnabled ? prepareFileContentStatements(db) : null

  /** Pending embeddings retain their source write's symbol because content and mtime can repeat.
   *  - upsertNote and upsertFileContent replace the path's symbol after successful writes.
   *  - removeNote and removeFileContent remove it after successful deletes.
   *  - updateFromVault clears every symbol, then gives each path it keeps a new one. */
  const sourceVersions = new Map<string, symbol>()

  /** Whether a path still holds the version a background pass scheduled it with.
   *  A later write or removal of the path replaces its version, so that change wins over the pass. */
  const isScheduledVersionCurrent = (params: {
    sourcePath: string
    scheduledVersion: symbol
  }): boolean => {
    const { sourcePath, scheduledVersion } = params
    return sourceVersions.get(sourcePath) === scheduledVersion
  }

  /** isScheduledVersionCurrent for an embedding job, which logs the job it skips. */
  const isCurrentSourceVersion = (
    params: { sourcePath: string; sourceVersion: symbol },
    logger: Logger,
  ): boolean => {
    const { sourcePath, sourceVersion } = params

    if (isScheduledVersionCurrent({ sourcePath, scheduledVersion: sourceVersion })) return true

    logger.debug("skipped obsolete embedding", { path: sourcePath })
    return false
  }

  // ── Vector prepared statements (conditional on embedder) ──────
  // A changed chunk keeps its row's id, so its new vector can overwrite the old one (storeVector)
  const upsertChunkStmt = embedder
    ? db.prepare<unknown[], { id: number }>(
        `INSERT INTO note_chunks (note_path, chunk_index, chunk_text, content_hash)
         VALUES (@note_path, @chunk_index, @chunk_text, @content_hash)
         ON CONFLICT(note_path, chunk_index) DO UPDATE SET
           chunk_text = excluded.chunk_text, content_hash = excluded.content_hash
         RETURNING id`,
      )
    : null
  const selectChunkHashesStmt = embedder
    ? db.prepare<unknown[], { chunk_index: number; content_hash: string }>(
        `SELECT chunk_index, content_hash FROM note_chunks WHERE note_path = ?`,
      )
    : null
  const deleteStaleChunksStmt = embedder
    ? db.prepare(`DELETE FROM note_chunks WHERE note_path = ? AND chunk_index >= ?`)
    : null
  /** All vec0 primary-key binds use BigInt to retain INTEGER type;
   * better-sqlite3 binds numbers as REAL, which vec0 rejects on insert. */
  const insertVectorStmt = embedder
    ? db.prepare<[bigint, Buffer]>(`INSERT INTO note_vectors (chunk_id, embedding) VALUES (?, ?)`)
    : null
  const updateVectorStmt = embedder
    ? db.prepare<[Buffer, bigint]>(`UPDATE note_vectors SET embedding = ? WHERE chunk_id = ?`)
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
    ? db.prepare<unknown[], { id: number }>(
        `INSERT INTO file_content_chunks (file_path, chunk_index, chunk_text, content_hash)
         VALUES (@file_path, @chunk_index, @chunk_text, @content_hash)
         ON CONFLICT(file_path, chunk_index) DO UPDATE SET
           chunk_text = excluded.chunk_text, content_hash = excluded.content_hash
         RETURNING id`,
      )
    : null
  const selectFileChunkHashesStmt = fileContentVectorEnabled
    ? db.prepare<unknown[], { chunk_index: number; content_hash: string }>(
        `SELECT chunk_index, content_hash FROM file_content_chunks WHERE file_path = ?`,
      )
    : null
  const deleteStaleFileChunksStmt = fileContentVectorEnabled
    ? db.prepare(`DELETE FROM file_content_chunks WHERE file_path = ? AND chunk_index >= ?`)
    : null
  const insertFileVectorStmt = fileContentVectorEnabled
    ? db.prepare<[bigint, Buffer]>(
        `INSERT INTO file_content_vectors (chunk_id, embedding) VALUES (?, ?)`,
      )
    : null
  const updateFileVectorStmt = fileContentVectorEnabled
    ? db.prepare<[Buffer, bigint]>(
        `UPDATE file_content_vectors SET embedding = ? WHERE chunk_id = ?`,
      )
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
      ? db.prepare<[bigint, Buffer]>(
          `INSERT INTO memory_entry_vectors (entry_id, embedding) VALUES (?, ?)`,
        )
      : null
  const deleteMemoryVectorByEntryIdStmt =
    memoryDir && embedder
      ? db.prepare<[bigint]>(`DELETE FROM memory_entry_vectors WHERE entry_id = ?`)
      : null
  const deleteMemoryVectorsForFileStmt =
    memoryDir && embedder
      ? db.prepare(
          `DELETE FROM memory_entry_vectors WHERE entry_id IN (SELECT id FROM memory_entries WHERE file = ?)`,
        )
      : null
  // The _rowids tables are sqlite-vec's own lists of its row numbers. Reading a vector table for them
  // reads every vector, which takes seconds when the index file is not in the disk cache.
  const deleteOrphanNoteVectorsStmt = embedder
    ? db.prepare(
        `DELETE FROM note_vectors WHERE chunk_id IN (
           SELECT rowid FROM note_vectors_rowids EXCEPT SELECT id FROM note_chunks)`,
      )
    : null
  const deleteOrphanFileVectorsStmt = fileContentVectorEnabled
    ? db.prepare(
        `DELETE FROM file_content_vectors WHERE chunk_id IN (
           SELECT rowid FROM file_content_vectors_rowids EXCEPT SELECT id FROM file_content_chunks)`,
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
      ? db.prepare<[Buffer, number], queries.MemoryEntryVectorHitRow>(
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
      ? db.prepare<[Buffer, number, string], queries.MemoryEntryVectorHitRow>(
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

  /** An unresolved link keeps its text as the target. */
  const resolveLinkTarget = (params: { linkText: string; sourcePath: string }): string => {
    const { linkText, sourcePath } = params
    const resolvedTarget = links.resolveNoteOrAsset({
      target: linkText,
      allPaths: getNotePaths(),
      allAssetPaths: getNonMarkdownPaths(),
      sourcePath,
    })

    return resolvedTarget?.path ?? linkText
  }

  const insertLink = (params: {
    source: string
    target: string
    linkText: string
    linkKind: LinkKind
  }): void => {
    insertLinkStmt.run({ ...params, linkName: links.pathToLinkName(params.linkText) })
  }

  /** Stores the links typed in one note, or in one canvas's text cards, as "link" rows. */
  const insertTypedLinks = (params: { source: string; linkTexts: readonly string[] }): void => {
    const { source, linkTexts } = params

    for (const linkText of linkTexts) {
      insertLink({
        source,
        target: resolveLinkTarget({ linkText, sourcePath: source }),
        linkText,
        linkKind: "link",
      })
    }
  }

  /** Re-resolves "link" rows from their text and updates each row whose target
   *  changes. Call it inside the write that added or removed a file, after that
   *  write's own changes and after it cleared the path list it changed. */
  const reResolveLinks = (storedLinks: readonly StoredLink[]): void => {
    if (storedLinks.length === 0) return

    // The resolver reads only the folder of a link's source, so one
    // answer serves every link with the same text from the same folder.
    const resolvedTargets = new Map<string, string>()
    for (const { source, target, linkText } of storedLinks) {
      // The key joins the folder and the link text with a NUL:
      // - A vault path holds no NUL, so the first NUL ends the folder and two
      //   pairs never share a key.
      // - The folder is a vault path and the link text passed
      //   links.isWithinLinkTargetLimit, so the key stays under 16,384
      //   characters, since a string has no more UTF-16 units than UTF-8
      //   bytes. V8 hashes a longer string by its length alone, and a Map of
      //   such keys compares each new key with every key of that length.
      // - The parts go in unescaped: JSON quoting grows a control character
      //   to six, which could pass that bound.
      const memoKey = `${posix.dirname(source)}\u0000${linkText}`
      const resolvedTarget =
        resolvedTargets.get(memoKey) ?? resolveLinkTarget({ linkText, sourcePath: source })
      resolvedTargets.set(memoKey, resolvedTarget)

      if (resolvedTarget === target) continue
      updateLinkTargetStmt.run({ resolvedTarget, source, target, linkText })
    }
  }

  /** The "link" rows whose text names one of the files, by its full name ([[photo.png]])
   *  or without its extension ([[Trip Route]] for Trip Route.canvas). A note's
   *  two keys differ only when its name ends in ".md" twice, such as `x.MD.md`,
   *  which [[x.MD]] reaches. */
  const selectLinksNaming = (paths: readonly string[]): StoredLink[] => {
    const linkNames = paths
      .flatMap((path) => [path, links.stripExtension(path)])
      .map(links.pathToLinkName)
    // The statement reads the names as one JSON array, through json_each.
    return selectLinksByNameStmt.all(JSON.stringify(linkNames))
  }

  /** Re-resolves the links that name files new to the index: those can newly
   *  resolve to one, or move to it from another file with the same name. */
  const reResolveLinksNaming = (newPaths: readonly string[]): void => {
    reResolveLinks(selectLinksNaming(newPaths))
  }

  /** The links typed in notes and canvases that write a path's file name,
   *  whichever file they reach. A move asks for the ones that write the
   *  destination's name, because it can take them from another file. */
  const getLinksNaming = (
    params: { path: string },
    logger: Logger,
  ): { source: string; rawTarget: string }[] => {
    const linksNamingPath = selectLinksNaming([params.path]).map(({ source, linkText }) => {
      return { source, rawTarget: linkText }
    })
    logger.info("read links by file name", { path: params.path, count: linksNamingPath.length })
    return linksNamingPath
  }

  /** Re-resolves the "link" rows that pointed at a removed file. No other row
   *  can change: the remaining files rank against each link as they did. */
  const reResolveLinksTo = (removedPath: string): void => {
    reResolveLinks(selectLinksToTargetStmt.all(removedPath))
  }

  /** Writes a non-markdown file's row in the asset table. */
  const writeNonMdFileRow = (filePath: string, bytes: number): void => {
    const basePath = links.stripExtension(filePath)
    const baseFilename = links.stripExtension(basename(filePath))
    upsertNonMdFileStmt.run(filePath, basePath, baseFilename, bytes)
  }

  /** Adds or updates one non-markdown file. Called by the file watcher on add
   *  and change. A path new to the index re-resolves the links that name it. */
  const upsertNonMdFile = (filePath: string, bytes: number): void => {
    // The wrap is immediate because it reads whether the path is new before
    // its first write (see the busy_timeout comment where the database opens).
    const upsertNonMdFileRow = db.transaction(() => {
      const isNewFile = !selectNonMdPathStmt.get(filePath)
      writeNonMdFileRow(filePath, bytes)

      if (!isNewFile) return

      cachedNonMarkdownPaths = undefined
      reResolveLinksNaming([filePath])
    }).immediate

    runListChangingWrite(upsertNonMdFileRow)
  }

  /** Removes a non-markdown file. Called by the file watcher on unlink. The
   *  links that resolved to it re-resolve, to another file or to their text. */
  const removeNonMdFile = (filePath: string): void => {
    runListChangingWrite(
      db.transaction(() => {
        const { changes } = deleteNonMdFileStmt.run(filePath)

        if (changes > 0) cachedNonMarkdownPaths = undefined
        reResolveLinksTo(filePath)
      }),
    )
  }

  // ── File content indexing ─────────────────────────────────────

  /** Which reader fills a non-markdown file's search row, or null when the file gets no row. The
   *  startup code and the file watcher both route each file by it, and the switch names every
   *  kind, so a new kind does not compile until this decides how it is read.
   *  - A canvas is read for its links whether or not file content indexing is on.
   *  - Every other kind gets a row only while file content indexing is on.
   *  - An image or a file of an unmapped extension is never read; its row holds its name only. */
  const getSearchRowReader = (filePath: string): SearchRowReader | null => {
    const fileKind = getFileKind(filePath)

    if (fileKind === "canvas") return "canvas"
    if (!fileToolsEnabled) return null

    switch (fileKind) {
      case "text":
        return "text"
      case "svg":
        return "svg"
      case "html":
      case "script":
        return "htmlOrScript"
      case "pdf":
        return "pdf"
      case "image":
      case "other":
        return "nameOnly"
    }
  }

  /** Replaces a file's parts in file_content_deep_fts with the parts of its indexed text past
   *  its search row, and returns how many it stored. Runs inside the caller's transaction, so
   *  the old parts and the new commit or roll back together. */
  const replaceDeepParts = (params: {
    fileRowid: number
    filePath: string
    indexedText: string
  }): number => {
    if (!fileContentStatements) return 0

    const { first, last } = getDeepPartRowidRange(params.fileRowid)
    fileContentStatements.deleteDeepParts.run(first, last)

    const deepParts = splitDeepTextParts(params.indexedText)
    for (const [partOffset, deepPart] of deepParts.entries()) {
      fileContentStatements.insertDeepPart.run(
        first + BigInt(partOffset),
        params.filePath,
        deepPart,
      )
    }
    return deepParts.length
  }

  /** Indexes a file and returns its source version, a token embedFileContent checks so that an
   *  embed of this content is dropped once a later write replaces it.
   *  - Canvas JSON is linearized for FTS, and its graph links are parsed regardless of
   *    fileToolsEnabled.
   *  - An HTML page arrives as its source and is indexed as its visible text.
   *  - Other files arrive as the text to index, an SVG's already extracted and a PDF's as its
   *    first read, which can fill a deep part too.
   *  - FTS storage requires fileToolsEnabled. The search row keeps the text's first
   *    MAX_SEARCH_ROW_TEXT_BYTES, the text embeddings come from; file_content_deep_fts keeps
   *    the rest, up to MAX_KEYWORD_INDEXED_FILE_TEXT_BYTES, in parts. */
  const upsertFileContent = (
    params: {
      filePath: string
      /** The file's own text, or a PDF's or an SVG's extracted text. */
      rawContent: string
      fileStat: { mtimeMs: number; size: number }
    },
    logger: Logger,
  ): symbol => {
    const isCanvas = isCanvasPath(params.filePath)
    // A canvas is parsed for links only when it has text and is within the index limit.
    // upsertFileNameOnly passes an empty text, which extractCanvasLinks would refuse, and its size
    // is within the limit when the canvas grew past it after its caller statted it.
    const needsCanvasLinkExtraction =
      isCanvas && Boolean(params.rawContent) && !isCanvasTooLargeToIndex(params.fileStat.size)
    const canvasLinks = needsCanvasLinkExtraction
      ? extractCanvasLinks(params.rawContent)
      : { exactPaths: [], textCardLinks: [] }

    db.transaction(() => {
      // The FTS statements exist only when fileToolsEnabled is on.
      if (fileContentStatements) {
        const contentToIndex = fileTextToIndexedText({
          filePath: params.filePath,
          fileText: params.rawContent,
          fileBytes: params.fileStat.size,
        })

        const contentBytes = Buffer.byteLength(contentToIndex, "utf8")
        const exceedsSearchRow = contentBytes > MAX_SEARCH_ROW_TEXT_BYTES
        const searchRowContent = exceedsSearchRow
          ? getUtf8BytePrefix(contentToIndex, MAX_SEARCH_ROW_TEXT_BYTES)
          : contentToIndex

        // The FTS row indexes the title too, so a row with no content is still
        // found by the words of the file's name.
        const title = basename(params.filePath, posix.extname(params.filePath))
        const upsertedRow = fileContentStatements.upsertRow.get({
          path: params.filePath,
          title,
          content: searchRowContent,
          folder: getParentFolder(params.filePath),
          mtime: Math.round(params.fileStat.mtimeMs),
          bytes: params.fileStat.size,
        })

        // RETURNING yields the inserted or updated row on every upsert.
        if (!upsertedRow) throw new Error(`file content upsert returned no row: ${params.filePath}`)
        fileContentStatements.deleteFtsRow.run(upsertedRow.rowid)
        fileContentStatements.insertFtsRow.run(
          upsertedRow.rowid,
          params.filePath,
          title,
          searchRowContent,
        )

        // Runs for every file, so a file that shrank below its earlier size loses its old parts
        const deepPartCount = replaceDeepParts({
          fileRowid: upsertedRow.rowid,
          filePath: params.filePath,
          indexedText: contentToIndex,
        })

        if (exceedsSearchRow) {
          logger.debug("split file content into its search row and deep parts", {
            path: params.filePath,
            originalBytes: contentBytes,
            searchRowBytes: MAX_SEARCH_ROW_TEXT_BYTES,
            deepParts: deepPartCount,
          })
        }
      }

      // A canvas's links feed backlinks and the graph, which do not depend on fileToolsEnabled.
      if (isCanvas) {
        deleteLinksStmt.run(params.filePath)

        // A file card opens the exact vault path it names, and a group shows its
        // background from one, so both are stored as written. Resolving them
        // like links would send a Plan.pdf card to a Plan.pdf.md note.
        for (const exactPath of canvasLinks.exactPaths) {
          insertLink({
            source: params.filePath,
            target: exactPath,
            linkText: exactPath,
            linkKind: "exact-path",
          })
        }

        // A link typed in a text card resolves as the same link in a note.
        insertTypedLinks({ source: params.filePath, linkTexts: canvasLinks.textCardLinks })
      }
    })()

    const sourceVersion = Symbol()
    sourceVersions.set(params.filePath, sourceVersion)

    logger.debug("indexed file content", {
      path: params.filePath,
      links: canvasLinks.exactPaths.length + canvasLinks.textCardLinks.length,
      fts: Boolean(fileContentStatements),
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

  /** Indexes a file by its name only: an empty-content row with the file's size and modified
   *  time, and no chunks or vectors. upsertFileContent gives the row a new source version, so an
   *  embed queued or running for earlier content writes nothing. Not for a PDF whose text the PDF
   *  pass will read: its empty-text row keeps its chunks until the pass publishes the text. */
  const upsertFileNameOnly = (
    params: { filePath: string; fileStat: { mtimeMs: number; size: number } },
    logger: Logger,
  ): void => {
    // One transaction, so a failed upsert leaves the earlier content's chunks and vectors in place
    db.transaction(() => {
      removeFileChunksAndVectors(params.filePath)
      upsertFileContent(
        { filePath: params.filePath, rawContent: "", fileStat: params.fileStat },
        logger,
      )
    })()
  }

  /** Removes a file's FTS content and deep parts, graph links, chunks and vectors, invalidating
   *  pending embeds. */
  const removeFileContent = (params: { filePath: string }, logger: Logger): void => {
    db.transaction(() => {
      const deletedRow = fileContentStatements?.deleteRow.get(params.filePath)

      if (fileContentStatements && deletedRow) {
        const deepPartRowids = getDeepPartRowidRange(deletedRow.rowid)

        fileContentStatements.deleteFtsRow.run(deletedRow.rowid)
        fileContentStatements.deleteDeepParts.run(deepPartRowids.first, deepPartRowids.last)
      }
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
   *  of this content is dropped once a later write replaces it.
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
    },
    logger: Logger,
  ): symbol => {
    const { filePath, rawContent, fileStat, bodyTags } = params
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
      type: resolveNoteType(frontmatter),
      created: resolveCreatedDate(frontmatter),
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
    // must not leave notes/FTS/tasks mutually inconsistent. The wrap is
    // immediate because it reads whether the note is new before its first write.
    const upsertNoteRows = db.transaction(() => {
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

      // A new note changes the set of notes, so this write's links read the list again.
      if (isNewNote) cachedNotePaths = undefined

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

      // Reads the note and task rows written above
      taskTagTexts.saveNoteTexts(note.path)

      // Memory files additionally maintain their entry-granular index
      if (memoryFile) {
        upsertMemoryEntries({ memoryFile, noteBody }, logger)
      }

      deleteLinksStmt.run(note.path)
      insertTypedLinks({
        source: note.path,
        linkTexts: links.extractAll(noteBody, frontmatter),
      })

      // An edit leaves the set of paths, and so every other link's answer,
      // unchanged; a new path can claim the links that name it. While a start
      // writes files, the startup lists hold every path already.
      if (isNewNote && !startupLinkPaths) reResolveLinksNaming([note.path])
    }).immediate

    runListChangingWrite(upsertNoteRows)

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

  /** Replaces a note's stored body tags without indexing the note again, and stores the new tags'
   *  texts for tag search. The caller starts their embedding. */
  const updateBodyTags = db.transaction((params: { notePath: string; bodyTagsJson: string }) => {
    updateBodyTagsStmt.run(params.bodyTagsJson, params.notePath)
    taskTagTexts.saveNoteTexts(params.notePath)
  })

  // ── Embedding pipeline ─────────────────────────────────────────

  /** Tool calls and prompts in flight. Background model calls wait on it. The MCP
   *  layer runs each tool call (`createGatedRegisterTool` in tool-definitions.ts)
   *  and each prompt (`trackedPromptHandler` in prompt-helpers.ts) through
   *  trackForegroundWork. */
  const foregroundWork = createActivityTracker()
  const waitForForegroundWork = (): Promise<void> => {
    return foregroundWork.waitUntilIdle({ maxWaitMs: BACKGROUND_EMBED_MAX_WAIT_MS })
  }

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

    await waitForForegroundWork()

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
      { sourcePath, sourceVersion, callModel: () => embedder.embedPassage(text) },
      logger,
    )

    if (!embedding) return null
    return Buffer.from(embedding.buffer, embedding.byteOffset, embedding.byteLength)
  }

  // The embedding job queued last. Reassigned as each job joins,
  // so `let`.
  let lastEmbeddingJob: Promise<unknown> = Promise.resolve()

  /** Runs a note, file, task or tag embedding job after the previous one settles, whatever
   *  its outcome, and returns the job's own result or rejection.
   *  - Jobs for different paths take turns, so the server holds one note's or
   *    file's chunks at a time.
   *  - Only the running job waits on a tool call, so when the foreground wait
   *    times out, one of these jobs' model calls runs, not one per waiting job.
   *  - embedMemoryEntriesForFile and the vector table compaction run outside
   *    this queue, so a batch of entries or the move of a block can follow the
   *    model call of a job here. */
  const runEmbeddingJob = <JobResult>(job: () => Promise<JobResult>): Promise<JobResult> => {
    // A promise chain is the queue: each job starts from the one before it.
    // allSettled lets a rejected job release the next one, while the rejection
    // still reaches that job's own caller.
    const currentJob = Promise.allSettled([lastEmbeddingJob]).then(() => job())
    lastEmbeddingJob = currentJob
    return currentJob
  }

  const taskTagTexts = createTaskTagTexts({
    db,
    embedder,
    runEmbeddingJob,
    waitForForegroundWork,
  })

  const { compactVectorTables } = createVectorTableCompaction({
    db,
    tableNames: vectorTableNames,
    waitForForegroundWork,
  })

  /** Cuts a note's chunks from its stored row, and none when the note has no row. */
  const buildStoredNoteChunks = (notePath: string): ReturnType<typeof chunkContent> => {
    const noteRow = selectNoteTextStmt.get(notePath)

    if (!noteRow) return []

    const frontmatter = parseRecord(noteRow.properties)
    // Metadata enrichment changes chunk text, so every note re-embeds once
    // (content-hash gated) after the option flips — kept off until the
    // search-eval measurements justify it.
    const metadataPrefix = options?.ranking?.enrichChunkMetadata
      ? buildChunkMetadataPrefix({
          type: resolveNoteType(frontmatter),
          tags: parseFrontmatterTags(frontmatter),
        })
      : null
    return chunkContent({
      noteTitle: buildChunkTitleLine({
        title: noteRow.title,
        aliases: parseFrontmatterAliases(frontmatter),
      }),
      bodyContent: noteRow.content,
      metadataPrefix,
      sourcePath: notePath,
    })
  }

  /** Embeds a note's chunks.
   *  - It reads the text from the note's row, which holds what upsertNote indexed while
   *    `sourceVersion` is current.
   *  - The return counts changed chunks committed before completion or obsolescence.
   *    Zero covers disabled, cached and obsolete calls.
   *  - It runs in its turn through runEmbeddingJob (embedAndStoreChunks). */
  const embedAndStoreChunksNow = async (
    params: { notePath: string; sourceVersion: symbol },
    logger: Logger,
  ): Promise<number> => {
    const { notePath, sourceVersion } = params

    if (
      !embedder ||
      !upsertChunkStmt ||
      !selectChunkHashesStmt ||
      !deleteStaleChunksStmt ||
      !insertVectorStmt ||
      !updateVectorStmt ||
      !selectNoteVectorsStmt
    ) {
      return 0
    }

    if (!isCurrentSourceVersion({ sourcePath: notePath, sourceVersion }, logger)) return 0

    const chunks = buildStoredNoteChunks(notePath)

    // Load existing hashes for content-hash gating
    const existingHashes = new Map(
      selectChunkHashesStmt.all(notePath).map((chunk) => [chunk.chunk_index, chunk.content_hash]),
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

      // The hash covers the text only, because createVectorTables already emptied these rows if the
      // embedding settings changed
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
        const chunkRow = upsertChunkStmt.get({
          note_path: notePath,
          chunk_index: chunk.index,
          chunk_text: chunk.text,
          content_hash: hash,
        })
        storeVector({ updateVectorStmt, insertVectorStmt, chunkRow, vectorBytes })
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

  /** embedAndStoreChunksNow in its turn among the embedding jobs. */
  const embedAndStoreChunks = (
    params: { notePath: string; sourceVersion: symbol },
    logger: Logger,
  ): Promise<number> => {
    return runEmbeddingJob(() => embedAndStoreChunksNow(params, logger))
  }

  /** How many memory entries go to the embedder per embedPassages call. Entries
   *  are uniformly short (~20–80 tokens), so padding waste inside a batch is
   *  negligible while the initial whole-corpus backfill collapses from one
   *  model call per entry to one per 16. */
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
        {
          sourcePath: notePath,
          sourceVersion,
          callModel: () => embedder.embedPassages(batchTexts),
        },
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
              `embedPassages returned ${String(embeddings.length)} vectors for ${String(batchRows.length)} entries`,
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
   *  It then starts the background embedding of every task and tag in the
   *  vault that still has no vector, and the compaction of a vector table
   *  that holds too many deleted vectors.
   *  No-op when the embedding pipeline is disabled (no embedder provided).
   *  Safe to call unconditionally. */
  const embedNote = async (
    params: { notePath: string; sourceVersion: symbol },
    logger: Logger,
  ): Promise<void> => {
    const { notePath, sourceVersion } = params

    if (!embedder) return
    await embedAndStoreChunks(params, logger)
    const memoryFile = memoryFileNameFromPath(notePath)

    if (memoryFile && isCurrentSourceVersion({ sourcePath: notePath, sourceVersion }, logger)) {
      await embedMemoryEntriesForFile({ memoryFile, notePath, sourceVersion }, logger)
    }

    // Not awaited: embedding every task and tag after an upgrade, or compacting a table that has
    // grown for months, takes minutes, and the file watcher embeds a path's next write only once
    // embedNote returns
    void taskTagTexts.embedMissingTexts(logger)
    void compactVectorTables(logger)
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
      !deleteStaleFileChunksStmt ||
      !insertFileVectorStmt ||
      !updateFileVectorStmt ||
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
        const chunkRow = upsertFileChunkStmt.get({
          file_path: filePath,
          chunk_index: chunk.index,
          chunk_text: chunk.text,
          content_hash: hash,
        })
        storeVector({
          updateVectorStmt: updateFileVectorStmt,
          insertVectorStmt: insertFileVectorStmt,
          chunkRow,
          vectorBytes,
        })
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

  /** embedAndStoreFileChunksNow in its turn among the embedding jobs. */
  const embedAndStoreFileChunks = (
    params: { filePath: string; sourceVersion: symbol },
    logger: Logger,
  ): Promise<number> => {
    return runEmbeddingJob(() => embedAndStoreFileChunksNow(params, logger))
  }

  /** The watcher's entry point for embedding a file. It drops
   *  embedAndStoreFileChunks' chunk count, so file-watcher's pendingEmbeds map
   *  holds one promise type for notes and files. It then starts the compaction
   *  of a vector table that holds too many deleted vectors. Safe to call for
   *  any file: it embeds nothing when embedding or file tools are off, for a
   *  kind search does not embed, or for a file not in the index. */
  const embedFileContent = async (
    params: { filePath: string; sourceVersion: symbol },
    logger: Logger,
  ): Promise<void> => {
    await embedAndStoreFileChunks(params, logger)
    void compactVectorTables(logger)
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

  /** Removes a note's row, keyword row, links and tasks. Links that resolved to the note re-resolve,
   *  to another file or to their text. Its vectors and memory entries stay. */
  const removeNoteRows = (filePath: string): void => {
    // All deletes commit or roll back together — a mid-sequence throw must
    // not leave the note half-removed across notes/FTS/tasks/links.
    runListChangingWrite(
      db.transaction(() => {
        const removedNoteRow = removeNotesStmt.get(filePath)

        if (removedNoteRow) {
          deleteFtsStmt.run(removedNoteRow.rowid)
          cachedNotePaths = undefined
        }
        deleteLinksStmt.run(filePath)
        reResolveLinksTo(filePath)
        deleteTasksStmt.run(filePath)
      }),
    )
    sourceVersions.delete(filePath)
  }

  /** Removes everything stored for a note: its rows, its vectors and, for a memory file, its
   *  entries. A watcher rename arrives as unlink+add, so a renamed memory file behaves as
   *  delete+create: its entries re-enter as new rows and re-embed once in the background. */
  const removeNote = (filePath: string): void => {
    const memoryFile = memoryFileNameFromPath(filePath)

    runListChangingWrite(
      db.transaction(() => {
        removeNoteRows(filePath)
        removeNoteChunksAndVectors(filePath)
        if (memoryFile) {
          removeMemoryEntriesForFile(memoryFile)
        }
      }),
    )
  }

  /** Appends text to a file's deep parts, after the parts already stored, in one transaction. The
   *  search row, its version and its vectors stay as they are.
   *  - Throws when the file has no search row, which means the index is inconsistent: the caller
   *    checks the row's source version first, and every removal of a search row also removes its
   *    version. */
  const appendDeepParts = (params: { filePath: string; text: string }): void => {
    db.transaction(() => {
      const searchRow = fileContentStatements?.selectRowid.get(params.filePath)

      if (!fileContentStatements || !searchRow) {
        throw new Error("the file has no search row to append deep parts to")
      }

      const { first, last } = getDeepPartRowidRange(searchRow.rowid)
      const lastPart = fileContentStatements.selectLastDeepPart.get(first, last)
      const nextPartRowid = lastPart ? BigInt(lastPart.rowid + 1) : first

      for (const [partOffset, deepPart] of splitFollowingTextParts(params.text).entries()) {
        fileContentStatements.insertDeepPart.run(
          nextPartRowid + BigInt(partOffset),
          params.filePath,
          deepPart,
        )
      }
    })()
  }

  const readPdfLaterPages = createPdfLaterPagesReader({
    isScheduledVersionCurrent,
    appendDeepText: ({ path, text }) => appendDeepParts({ filePath: path, text }),
  })

  /** Publishes each PDF's first read in turn, then embeds the published PDFs while the later pages
   *  of the long ones are read. The first extraction waits inside the extractor until the server has
   *  listened, so the pass never delays startup. */
  const runPdfPass = async (
    params: {
      pdfExtractor: PdfExtractor
      /** Each PDF to read, in order, with the version of its stored row. */
      pdfVersions: ReadonlyMap<VaultFile, symbol>
    },
    logger: Logger,
  ): Promise<void> => {
    /** The extractor's outcome, or "failed" when extraction threw, which is logged. */
    const extractPdfTextForIndex = async (
      file: VaultFile,
    ): Promise<PdfIndexExtraction | { status: "failed"; accessDenied: boolean }> => {
      try {
        return await params.pdfExtractor.extractForIndex(
          { path: file.relativePath, firstPage: 1 },
          logger,
        )
      } catch (error) {
        // describeErrorForLog keeps the cause, which carries the child's own reason.
        logger.warn("PDF content pass could not index file", {
          path: file.relativePath,
          ...describeErrorForLog(error),
        })
        return { status: "failed", accessDenied: isAccessDenied(error) }
      }
    }

    /** The published row's version, or undefined when the write failed; the failure is logged. */
    const publishPdfText = (file: VaultFile, text: string): symbol | undefined => {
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

    /** Removes what search must not keep of a PDF the pass did not publish. A PDF whose row still
     *  holds the text of an earlier read keeps it, with the chunks and vectors made from it, unless
     *  the server may no longer read the file. A failure is logged like a failed publish, so one
     *  PDF's failed delete never stops the pass. */
    const removeUnpublishedPdfText = (params: { file: VaultFile; accessDenied: boolean }): void => {
      const { file, accessDenied } = params

      try {
        if (accessDenied) {
          const fileStat = { mtimeMs: file.modifiedAtMs, size: file.sizeBytes }
          upsertFileNameOnly({ filePath: file.relativePath, fileStat }, logger)
          return
        }
        const storedText = selectFileContentForEmbeddingStmt?.get(file.relativePath)?.content

        if (storedText) return
        removeFileChunksAndVectors(file.relativePath)
      } catch (error) {
        logger.warn("PDF content pass could not remove old chunks and vectors", {
          path: file.relativePath,
          ...describeErrorForLog(error),
        })
      }
    }

    /** Extracts and publishes the first read of each PDF. An extraction or publish failure is the
     *  PDF's own, logged per file, and the loop goes on. */
    const publishFirstReads = async (): Promise<PublishedPdf[]> => {
      const publishedPdfs: PublishedPdf[] = []

      for (const [file, scheduledVersion] of params.pdfVersions) {
        const scheduledPdfRow = { sourcePath: file.relativePath, scheduledVersion }

        if (!isScheduledVersionCurrent(scheduledPdfRow)) continue

        const extraction = await extractPdfTextForIndex(file)

        // No await separates this check from the removals below, so a newer watcher write
        // keeps its own chunks and vectors.
        if (!isScheduledVersionCurrent(scheduledPdfRow)) continue

        switch (extraction.status) {
          // Only shutdown's cancellation gets past the check above, because the watcher's
          // indexChangedPdf replaces the PDF's row before it supersedes a request. The next boot
          // reuses the kept vectors.
          case "cancelled":
            continue
          // A PDF with no earlier text stays name-only, so its kept chunks and vectors would answer
          // for text that search no longer has.
          case "failed":
            removeUnpublishedPdfText({ file, accessDenied: extraction.accessDenied })
            continue
          case "extracted": {
            const { text, nextPage } = extraction.result
            const publishedVersion = publishPdfText(file, text)

            // A failed write leaves the row as it was, so a PDF with no earlier text loses its kept
            // chunks, as after a failed extraction.
            if (!publishedVersion) {
              removeUnpublishedPdfText({ file, accessDenied: false })
              continue
            }

            publishedPdfs.push({
              path: file.relativePath,
              sourceVersion: publishedVersion,
              nextPage,
              firstReadBytes: Buffer.byteLength(text, "utf8"),
              pdfExtractor: params.pdfExtractor,
            })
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
      return publishedPdfs
    }

    const passStart = performance.now()

    // Every PDF's first read is published before any PDF is embedded. Each
    // embedding waits while a tool call or prompt runs, so embedding PDF by PDF
    // would also hold back the next one's keyword text.
    const publishedPdfs = await publishFirstReads()

    // Not requested inside that loop: it asks for one first read at a time, so a later page could
    // be served before the next PDF's first read
    const laterPageReads = publishedPdfs.map((pdf) => readPdfLaterPages(pdf, logger))

    // An embedding failure is the server's, so the pass finishes the other files and then
    // rejects, and a caller awaiting completion sees it.
    const embeddingFailures: unknown[] = []
    for (const { path, sourceVersion } of publishedPdfs) {
      try {
        await embedAndStoreFileChunks({ filePath: path, sourceVersion }, logger)
      } catch (error) {
        embeddingFailures.push(error)
        logger.error("PDF embedding failed", {
          path,
          ...describeErrorForLog(error),
        })
      }
    }

    await Promise.all(laterPageReads)

    // With no PDF to read, the pass ends before the server listens, and a compaction would delay that
    if (params.pdfVersions.size > 0) void compactVectorTables(logger)

    logger.info("PDF content pass complete", {
      scheduledFiles: params.pdfVersions.size,
      // Files whose text reached the index, so the summary reports coverage
      // rather than the schedule
      publishedFiles: publishedPdfs.length,
      durationMs: Math.round(performance.now() - passStart),
    })

    if (embeddingFailures.length > 0) {
      throw new AggregateError(embeddingFailures, "PDF embedding pass failed")
    }
  }

  // ── Startup update ─────────────────────────────────────────────
  //
  // What a start does, in order (updateFromVault does 1 to 4):
  //   1. Compares the vault's files with the stored times and sizes.
  //   2. Removes what is stored for files that are gone.
  //   3. Reads and indexes the new and changed files, and every memory file.
  //   4. Starts the background passes: embeddings and body tags for the files it read, and the text
  //      of every PDF, kept ones included.
  //   5. watchVaultAndUpdateIndex (file-watcher.ts) applies the changes the watcher held meanwhile.
  //   6. server.ts listens, then lets PDF extraction begin and calls `rereadStoredFiles`, which
  //      reads the whole of each large text file, then the kept files again.

  /** Whether a start reads only the beginning of the file: plain text longer than its search row. */
  const isPartlyReadAtStartup = (file: VaultFile): boolean => {
    const isTextFile = getSearchRowReader(file.relativePath) === "text"
    return isTextFile && file.sizeBytes > MAX_SEARCH_ROW_TEXT_BYTES
  }

  /** Whether the PDF pass extracts the file's text: every PDF up to the byte cap. */
  const isReadByPdfPass = (params: { file: VaultFile; maxFileBytes: number }): boolean => {
    const { file, maxFileBytes } = params
    return getSearchRowReader(file.relativePath) === "pdf" && file.sizeBytes <= maxFileBytes
  }

  /** Reads one file for a start or the re-read pass. `maxTextFileBytes` limits a text file only: a
   *  start reads its search row, and the re-read pass all the text search keeps. A refused link and
   *  a failed read are logged. */
  const readVaultFile = async (
    params: {
      file: VaultFile
      maxFileBytes: number
      maxTextFileBytes: number
      refusesLink: RefusesLink
    },
    logger: Logger,
  ): Promise<FileReading> => {
    const { file, maxFileBytes, maxTextFileBytes, refusesLink } = params

    // The link is judged again, because a file can be read long after its stat. A path that cannot be
    // checked is not read either.
    try {
      if (refusesLink(file.absolutePath)) {
        logger.warn("skipped a link to the server's own files", { path: file.relativePath })
        return { status: "unreadable", accessDenied: true }
      }
    } catch (error) {
      logger.warn("skipped unreadable file", {
        path: file.relativePath,
        error: describeError(error),
      })
      return { status: "unreadable", accessDenied: isAccessDenied(error) }
    }

    if (file.relativePath.endsWith(".md")) {
      try {
        return { status: "note", content: await readFile(file.absolutePath, "utf8") }
      } catch (error) {
        logger.warn("skipped unreadable note", {
          path: file.relativePath,
          error: describeError(error),
        })
        return { status: "unreadable", accessDenied: isAccessDenied(error) }
      }
    }

    const searchRowReader = getSearchRowReader(file.relativePath)

    switch (searchRowReader) {
      case null:
        return { status: "no-search-row" }
      case "nameOnly":
        return { status: "name-only" }
      case "pdf":
        return {
          status: isReadByPdfPass({ file, maxFileBytes }) ? "pdf-awaiting-text" : "name-only",
        }
      case "canvas":
      case "text":
      case "svg":
      case "htmlOrScript": {
        // Decoding throws on text longer than V8's string limit, so it shares the read's try, and
        // one such file is skipped rather than failing the start
        try {
          // A queued read can reach a file long after listing. Check its current size before
          // allocating whole-file text, while keeping the listing's conservative metadata.
          const readsWholeFile = searchRowReader === "canvas" || searchRowReader === "htmlOrScript"
          const fileBytes = readsWholeFile
            ? Math.max(file.sizeBytes, (await stat(file.absolutePath)).size)
            : file.sizeBytes
          const searchText = await readFileSearchText({
            absolutePath: file.absolutePath,
            fileBytes,
            searchRowReader,
            maxTextFileBytes,
          })

          if (searchText.status === "text") return { status: "text", text: searchText.text }
          logger.debug("indexed a file by its name only", {
            path: file.relativePath,
            reason: searchText.reason,
          })
          return { status: "name-only" }
        } catch (error) {
          logger.warn("skipped unreadable file", {
            path: file.relativePath,
            error: describeError(error),
          })
          return { status: "unreadable", accessDenied: isAccessDenied(error) }
        }
      }
    }
  }

  /** How many bytes of a file a start holds as text, for grouping the reads. */
  const countBytesToHold = (file: VaultFile): number => {
    if (file.relativePath.endsWith(".md")) return file.sizeBytes

    switch (getSearchRowReader(file.relativePath)) {
      case "text":
        return Math.min(file.sizeBytes, MAX_SEARCH_ROW_TEXT_BYTES)
      case "canvas":
      case "svg":
      case "htmlOrScript":
        return file.sizeBytes
      case "pdf":
      case "nameOnly":
      case null:
        return 0
    }
  }

  /** Whether the re-read pass's one write of the file can fill deep parts, as a large script, HTML
   *  page, SVG or canvas can too. */
  const canFillDeepParts = (file: VaultFile): boolean => {
    const isNote = file.relativePath.endsWith(".md")
    return (
      isPartlyReadAtStartup(file) || (!isNote && countBytesToHold(file) > MAX_SEARCH_ROW_TEXT_BYTES)
    )
  }

  /** Removes everything stored for a path the vault no longer holds. */
  const removeStoredPath = (path: string, logger: Logger): void => {
    if (path.endsWith(".md")) {
      removeNote(path)
      return
    }
    removeNonMdFile(path)
    removeFileContent({ filePath: path }, logger)
  }

  /** The paths that a stored link or chunk has as its source and the vault no longer holds. It finds
   *  what outlived its row, such as the chunks of a note deleted while embeddings were off. */
  const listLeftoverPaths = (vaultPaths: ReadonlySet<string>): string[] => {
    const storedSources = [
      ...selectLinkSourcesStmt.all().map((link) => link.source),
      ...(selectAllNoteChunkPathsStmt?.all() ?? []).map((chunk) => chunk.note_path),
      ...(selectAllFileChunkPathsStmt?.all() ?? []).map((chunk) => chunk.file_path),
    ]
    return storedSources.filter((path) => !vaultPaths.has(path))
  }

  /** The memory files with stored entries that the vault no longer holds in the memory folder. The
   *  vault's listing decides, so a memory file that fails to index, or to read for any reason but
   *  denied access, keeps its entries: they are stored apart from its note row and would have to be
   *  embedded again. */
  const listGoneMemoryFiles = (vaultPaths: ReadonlySet<string>): string[] => {
    const memoryFilesInVault = new Set([...vaultPaths].map(memoryFileNameFromPath))
    return (selectDistinctMemoryFilesStmt?.all() ?? [])
      .map((memoryFile) => memoryFile.file)
      .filter((fileName) => !memoryFilesInVault.has(fileName))
  }

  /** Removes what is stored for files the vault no longer holds. The three lists read different
   *  tables, because any of them can hold a path after the others lost it: `removedPaths` the notes,
   *  the asset rows and the search rows, listLeftoverPaths the links and chunks, and
   *  listGoneMemoryFiles the memory entries. */
  const removeGoneFiles = (
    params: { removedPaths: readonly string[]; vaultPaths: ReadonlySet<string> },
    logger: Logger,
  ): void => {
    const { removedPaths, vaultPaths } = params

    for (const path of new Set([...removedPaths, ...listLeftoverPaths(vaultPaths)])) {
      removeStoredPath(path, logger)
    }
    for (const fileName of listGoneMemoryFiles(vaultPaths)) {
      removeMemoryEntriesForFile(fileName)
    }
  }

  /** A note this process wrote to the index, for the passes that follow the write. */
  type IndexedNote = { file: VaultFile; sourceVersion: symbol }

  /** What a start wrote before the server listens, for its background passes. */
  type FilesIndexedAtStartup = {
    notes: IndexedNote[]
    failedNotePaths: Set<string>
    /** The version of each file row that holds text. */
    textFileVersions: Map<VaultFile, symbol>
    /** The version of each PDF's file-name row. */
    awaitingPdfVersions: Map<VaultFile, symbol>
  }

  /** Writes one note a start read and returns its version, or undefined when the write failed. A
   *  failure is logged and leaves no row, so one note never keeps the server from starting; its
   *  vectors and memory entries stay, because they are stored by content and the next successful
   *  write reuses them. */
  const indexNoteAtStartup = (
    params: { file: VaultFile; content: string },
    logger: Logger,
  ): symbol | undefined => {
    const { file, content } = params

    try {
      return upsertNote(
        {
          filePath: file.relativePath,
          rawContent: content,
          fileStat: { mtimeMs: file.modifiedAtMs, size: file.sizeBytes },
          bodyTags: "keep-stored",
        },
        logger,
      )
    } catch (error) {
      logger.warn("skipped note that failed to index during startup indexing", {
        path: file.relativePath,
        error: describeError(error),
      })
      removeNoteRows(file.relativePath)
      return undefined
    }
  }

  /** What a start stored for one non-markdown file. */
  type StartupFileResult =
    | { status: "text-written"; sourceVersion: symbol }
    | { status: "awaiting-pdf-text"; sourceVersion: symbol }
    | { status: "nothing-to-embed" }

  /** Writes one non-markdown file a start read. A failure is logged and leaves the file's asset row,
   *  so links to it still resolve. */
  const indexFileAtStartup = (
    params: { file: VaultFile; reading: Exclude<FileReading, { status: "note" }> },
    logger: Logger,
  ): StartupFileResult => {
    const { file, reading } = params
    const filePath = file.relativePath
    const fileStat = { mtimeMs: file.modifiedAtMs, size: file.sizeBytes }
    writeNonMdFileRow(filePath, file.sizeBytes)

    try {
      switch (reading.status) {
        case "text":
          return {
            status: "text-written",
            sourceVersion: upsertFileContent(
              { filePath, rawContent: reading.text, fileStat },
              logger,
            ),
          }
        // Search finds the PDF by its name from here on. Its chunks and vectors stay until the PDF
        // pass publishes its text, so semantic search answers from them meanwhile.
        case "pdf-awaiting-text":
          return {
            status: "awaiting-pdf-text",
            sourceVersion: upsertFileContent({ filePath, rawContent: "", fileStat }, logger),
          }
        case "name-only":
          upsertFileNameOnly({ filePath, fileStat }, logger)
          return { status: "nothing-to-embed" }
        case "no-search-row":
          return { status: "nothing-to-embed" }
        // The rows of the file's earlier version would answer for text it no longer has
        case "unreadable":
          removeFileContent({ filePath }, logger)
          return { status: "nothing-to-embed" }
      }
    } catch (error) {
      logger.warn("skipped file that failed to index during startup indexing", {
        path: filePath,
        error: describeError(error),
      })
      removeFileContent({ filePath }, logger)
      return { status: "nothing-to-embed" }
    }
  }

  /** Reads the given files and writes their rows, one group after the other. No file is read inside
   *  a transaction. Call it while startupLinkPaths is set, so a link to a file of a later group
   *  resolves too. */
  const readAndIndexFiles = async (
    params: { files: readonly VaultFile[]; maxFileBytes: number; refusesLink: RefusesLink },
    logger: Logger,
  ): Promise<FilesIndexedAtStartup> => {
    const writes: FilesIndexedAtStartup = {
      notes: [],
      failedNotePaths: new Set(),
      textFileVersions: new Map(),
      awaitingPdfVersions: new Map(),
    }
    const fileGroups = groupBySize({
      items: params.files,
      measureItem: countBytesToHold,
      maxGroupSize: MAX_STARTUP_GROUP_BYTES,
      maxGroupItems: MAX_STARTUP_GROUP_FILES,
    })

    for (const fileGroup of fileGroups) {
      const readings = await mapWithConcurrency({
        items: fileGroup,
        concurrency: INDEXING_FILE_READ_CONCURRENCY,
        mapper: async (file) => {
          const reading = await readVaultFile(
            {
              file,
              maxFileBytes: params.maxFileBytes,
              // The re-read pass reads the rest once the server listens
              maxTextFileBytes: MAX_SEARCH_ROW_TEXT_BYTES,
              refusesLink: params.refusesLink,
            },
            logger,
          )
          return { file, reading }
        },
      })

      db.transaction(() => {
        for (const { file, reading } of readings) {
          if (reading.status === "note") {
            const sourceVersion = indexNoteAtStartup({ file, content: reading.content }, logger)

            if (sourceVersion) writes.notes.push({ file, sourceVersion })
            else writes.failedNotePaths.add(file.relativePath)
            continue
          }

          // The note is new or changed, or a memory file, which is always read. What is stored for it
          // may answer for text it no longer has. The re-read pass keeps such a note's rows, because
          // its file did not change.
          if (file.relativePath.endsWith(".md")) {
            // A memory file's entries stay after any other failed read, which can pass
            if (reading.status === "unreadable" && reading.accessDenied) {
              removeNote(file.relativePath)
            } else {
              removeNoteRows(file.relativePath)
              removeNoteChunksAndVectors(file.relativePath)
            }
            writes.failedNotePaths.add(file.relativePath)
            continue
          }

          const result = indexFileAtStartup({ file, reading }, logger)

          switch (result.status) {
            case "text-written":
              writes.textFileVersions.set(file, result.sourceVersion)
              break
            case "awaiting-pdf-text":
              writes.awaitingPdfVersions.set(file, result.sourceVersion)
              break
            case "nothing-to-embed":
              break
          }
        }
      })()
    }
    return writes
  }

  /** Embeds notes in turn, and the entries of those that are memory files. A note's failure is
   *  logged. */
  const embedIndexedNotes = async (
    notes: readonly IndexedNote[],
    logger: Logger,
  ): Promise<EmbeddingTotals> => {
    // Running totals accumulated across the sequential embedding loop
    let chunksEmbedded = 0
    let entriesEmbedded = 0
    let embedErrors = 0

    for (const { file, sourceVersion } of notes) {
      const notePath = file.relativePath

      if (!isCurrentSourceVersion({ sourcePath: notePath, sourceVersion }, logger)) continue

      try {
        chunksEmbedded += await embedAndStoreChunks({ notePath, sourceVersion }, logger)
        const memoryFile = memoryFileNameFromPath(notePath)

        // Checked again after the await above: a newer write to the note during the chunk
        // embedding makes this entry pass obsolete.
        if (memoryFile && isCurrentSourceVersion({ sourcePath: notePath, sourceVersion }, logger)) {
          entriesEmbedded += await embedMemoryEntriesForFile(
            { memoryFile, notePath, sourceVersion },
            logger,
          )
        }
      } catch (error) {
        embedErrors++
        logger.warn("failed to embed note", { path: notePath, error: describeError(error) })
      }

      // Yield to the event loop between notes so pending I/O callbacks (Express healthz, MCP tool
      // handlers) can drain. The foreground wait before each model call does not replace this: a
      // run of unchanged notes makes no model call, and a request's handler has to start before
      // the wait can see it.
      await setImmediateAsync()
    }
    return { notes: notes.length, chunksEmbedded, entriesEmbedded, embedErrors }
  }

  /** Embeds the indexed text of each given file whose kind is embedded. A file's failure is logged. */
  const embedIndexedFiles = async (
    fileVersions: ReadonlyMap<VaultFile, symbol>,
    logger: Logger,
  ): Promise<void> => {
    const filesToEmbed = fileContentVectorEnabled
      ? [...fileVersions].filter(([file]) =>
          EMBEDDED_FILE_KINDS.has(getFileKind(file.relativePath)),
        )
      : []

    if (filesToEmbed.length === 0) return

    // Running totals accumulated across the sequential file embedding loop
    let fileChunksEmbedded = 0
    let fileEmbedErrors = 0

    for (const [file, sourceVersion] of filesToEmbed) {
      const filePath = file.relativePath

      if (!isCurrentSourceVersion({ sourcePath: filePath, sourceVersion }, logger)) continue

      try {
        fileChunksEmbedded += await embedAndStoreFileChunks({ filePath, sourceVersion }, logger)
      } catch (error) {
        fileEmbedErrors++
        logger.warn("failed to embed file content", { path: filePath, error: describeError(error) })
      }
      await setImmediateAsync()
    }
    logger.info("file content embedding pass complete", {
      files: filesToEmbed.length,
      fileChunksEmbedded,
      ...(fileEmbedErrors > 0 ? { fileEmbedErrors } : {}),
    })
  }

  /** Parses the body tags of notes whose rows are written and stores those that changed. It awaits
   *  each note's parse before queuing the next, and the parser takes queued notes in order, so a
   *  note the file watcher parses waits behind at most one note of this pass. */
  const runBodyTagPass = async (
    params: { notes: readonly IndexedNote[]; bodyTagParser: BodyTagParser },
    logger: Logger,
  ): Promise<void> => {
    const { notes, bodyTagParser } = params
    const passStart = performance.now()
    // Each note's parse outcome, or "superseded" when a later write replaced the version it was
    // queued with
    const noteResults: Array<BodyTagParseResult["outcome"] | "superseded"> = []
    const updatedPaths: string[] = []

    for (const { file, sourceVersion } of notes) {
      const notePath = file.relativePath
      const scheduledNoteRow = { sourcePath: notePath, scheduledVersion: sourceVersion }
      const noteRow = isScheduledVersionCurrent(scheduledNoteRow)
        ? selectNoteTextStmt.get(notePath)
        : undefined

      if (!noteRow) {
        noteResults.push("superseded")
        continue
      }

      const parseResult = await bodyTagParser.parse({ notePath, body: noteRow.content }, logger)

      // The server's shutdown handler closes the parser, and the pass stops with it
      if (parseResult.outcome === "closed") {
        logger.info("body-tag pass stopped because the parser closed", {
          notes: notes.length,
          notesReached: noteResults.length,
        })
        return
      }

      // A worker that cannot start says nothing about the notes, so the pass stops, and every note
      // it has not reached keeps the tags stored before the restart. The parser has already logged
      // why.
      if (parseResult.outcome === "unavailable") {
        logger.warn("body-tag pass stopped because the body-tag worker could not start", {
          notes: notes.length,
          notesReached: noteResults.length,
        })
        return
      }

      // Checked again after the parse, with no await before the write, so a write or removal during
      // the parse wins
      if (!isScheduledVersionCurrent(scheduledNoteRow)) {
        noteResults.push("superseded")
        continue
      }

      noteResults.push(parseResult.outcome)
      const bodyTagsJson = JSON.stringify(bodyTagNamesFromParseResult(parseResult))

      // The note's row still holds the tags stored before this start, so only a change needs a write
      if (bodyTagsJson !== selectBodyTagsStmt.get(notePath)?.body_tags) {
        updateBodyTags({ notePath, bodyTagsJson })
        updatedPaths.push(notePath)
      }
      await setImmediateAsync()
    }

    const countNoteResults = (result: (typeof noteResults)[number]): number => {
      return noteResults.filter((noteResult) => noteResult === result).length
    }
    logger.info("body-tag pass complete", {
      notes: notes.length,
      parsed: countNoteResults("parsed"),
      withoutCandidate: countNoteResults("no-candidate"),
      overLimit: countNoteResults("over-limit"),
      failed: countNoteResults("failed"),
      superseded: countNoteResults("superseded"),
      updated: updatedPaths.length,
      durationMs: Math.round(performance.now() - passStart),
    })
  }

  /** What the re-read pass did with one file. */
  type RereadResult =
    | { status: "note-written"; sourceVersion: symbol }
    | { status: "text-written"; sourceVersion: symbol }
    | { status: "nothing-to-embed" }
    // The file changed or went, or a later write or removal replaced its version: the watcher's
    // event for it decides what the index holds. The rows of a file that became a refused link can
    // stay until the next start, because the watcher skips such a link.
    | { status: "left-to-watcher" }
    // Already logged; the stored rows stay, unless the server may no longer read the file
    | { status: "failed" }

  /** Reads one stored file again and rewrites its rows from what the current code makes of it.
   *  - A file whose size or modified time is no longer the compared one is left to the watcher.
   *    Without the check, the pass could store newer text that a watcher read already under way then
   *    replaces with older text. A write that lands after the check sends an event of its own, and
   *    the watcher indexes the file again.
   *  - `storedVersion` is the version the path had when the start ended. No await separates its last
   *    check from the write, so a later write or a removal always wins. */
  const rereadStoredFile = async (
    params: {
      file: VaultFile
      storedVersion: symbol
      maxFileBytes: number
      refusesLink: RefusesLink
    },
    logger: Logger,
  ): Promise<RereadResult> => {
    const { file, storedVersion, maxFileBytes, refusesLink } = params
    const filePath = file.relativePath
    const hasStoredVersion = (): boolean => {
      return isScheduledVersionCurrent({ sourcePath: filePath, scheduledVersion: storedVersion })
    }

    if (!hasStoredVersion()) return { status: "left-to-watcher" }

    const currentStat = await statVaultFile({ file, refusesLink }, logger)
    const isUnchanged =
      currentStat?.modifiedAtMs === file.modifiedAtMs && currentStat.sizeBytes === file.sizeBytes

    if (!isUnchanged) return { status: "left-to-watcher" }

    const reading = await readVaultFile(
      { file, maxFileBytes, maxTextFileBytes: MAX_KEYWORD_INDEXED_FILE_TEXT_BYTES, refusesLink },
      logger,
    )
    const fileStat = { mtimeMs: file.modifiedAtMs, size: file.sizeBytes }

    if (!hasStoredVersion()) return { status: "left-to-watcher" }

    try {
      switch (reading.status) {
        // The body-tag pass follows once every row is written, because parsing takes longer than
        // writing and would leave the other rows of later notes as an earlier release made them
        case "note": {
          const { content: rawContent } = reading
          const sourceVersion = upsertNote(
            { filePath, rawContent, fileStat, bodyTags: "keep-stored" },
            logger,
          )
          return { status: "note-written", sourceVersion }
        }
        case "text": {
          const { text: rawContent } = reading
          const sourceVersion = upsertFileContent({ filePath, rawContent, fileStat }, logger)
          return { status: "text-written", sourceVersion }
        }
        case "name-only":
          upsertFileNameOnly({ filePath, fileStat }, logger)
          return { status: "nothing-to-embed" }
        // Search must not go on showing the text of a file the server may no longer read. Any other
        // failure can pass, and dropping the rows would embed the file again after it.
        case "unreadable":
          if (reading.accessDenied) {
            if (filePath.endsWith(".md")) removeNote(filePath)
            else removeFileContent({ filePath }, logger)
          }
          return { status: "failed" }
        // The PDF pass reads kept PDFs, and a file with no search row has no text to read again
        case "pdf-awaiting-text":
        case "no-search-row":
          return { status: "nothing-to-embed" }
      }
    } catch (error) {
      logger.warn("vault re-read pass could not index a file", {
        path: filePath,
        error: describeError(error),
      })
      return { status: "failed" }
    }
  }

  /** What the re-read pass wrote, for the body tags and embeddings that follow. */
  type RereadFiles = { notes: IndexedNote[]; textFileVersions: Map<VaultFile, symbol> }

  /** Reads the given files again, in order, and rewrites their rows.
   *  - It yields after each file. After REREAD_WORK_BETWEEN_WAITS_MS of its own work, and before a
   *    file with deep parts, whose one write is long, it waits while a tool call or prompt runs.
   *    Waiting before every file would let a busy server stretch the pass to hours. */
  const rereadFiles = async (
    params: {
      fileVersions: ReadonlyMap<VaultFile, symbol>
      maxFileBytes: number
      refusesLink: RefusesLink
    },
    logger: Logger,
  ): Promise<RereadFiles> => {
    const { fileVersions, maxFileBytes, refusesLink } = params
    const passStart = performance.now()
    const reread: RereadFiles = { notes: [], textFileVersions: new Map() }
    // Counted across the loop for the summary line
    let leftToWatcher = 0
    let failed = 0
    // When the pass last let a running tool call finish; moves on with each wait
    let workStart = performance.now()

    for (const [file, storedVersion] of fileVersions) {
      const hasWorkedLongEnough = performance.now() - workStart >= REREAD_WORK_BETWEEN_WAITS_MS

      if (hasWorkedLongEnough || canFillDeepParts(file)) {
        await waitForForegroundWork()
        workStart = performance.now()
      }
      const result = await rereadStoredFile(
        { file, storedVersion, maxFileBytes, refusesLink },
        logger,
      )

      switch (result.status) {
        case "note-written":
          reread.notes.push({ file, sourceVersion: result.sourceVersion })
          break
        case "text-written":
          reread.textFileVersions.set(file, result.sourceVersion)
          break
        case "nothing-to-embed":
          break
        case "left-to-watcher":
          leftToWatcher++
          break
        case "failed":
          failed++
          break
      }
      await setImmediateAsync()
    }

    // Finding the unused texts reads every note's and task's row, which the pass has just brought
    // into the disk cache
    taskTagTexts.deleteUnusedTexts()
    logger.info("vault re-read pass complete", {
      files: fileVersions.size,
      leftToWatcher,
      failed,
      durationMs: Math.round(performance.now() - passStart),
    })
    return reread
  }

  /** Reads the given files again after the server listens, then parses the notes' body tags and embeds
   *  the files. A large text file gets the text its start did not read. For a kept file, a change to
   *  the parsers or to a setting they read takes effect, and a row that drifted is right again. A
   *  chunk whose text did not change makes no model call. */
  const runRereadPass = async (
    params: {
      fileVersions: ReadonlyMap<VaultFile, symbol>
      startupEmbedding: Promise<EmbeddingTotals>
      bodyTagParser: BodyTagParser
      maxFileBytes: number
      refusesLink: RefusesLink
    },
    logger: Logger,
  ): Promise<void> => {
    const { fileVersions, startupEmbedding, bodyTagParser, maxFileBytes, refusesLink } = params
    const reread = await rereadFiles({ fileVersions, maxFileBytes, refusesLink }, logger)

    const embedRereadFiles = async (): Promise<void> => {
      if (!embedder) return
      const rereadTotals = await embedIndexedNotes(reread.notes, logger)
      await embedIndexedFiles(reread.textFileVersions, logger)

      // The line below says that search by meaning covers every file but the PDFs, so it waits for the
      // files read before the server listened. A failure of theirs is logged where they are embedded.
      const [startupOutcome] = await Promise.allSettled([startupEmbedding])

      if (startupOutcome.status === "rejected") return
      const startupTotals = startupOutcome.value
      const entriesEmbedded = startupTotals.entriesEmbedded + rereadTotals.entriesEmbedded
      const embedErrors = startupTotals.embedErrors + rereadTotals.embedErrors
      logger.info("embedding pass complete", {
        notes: startupTotals.notes + rereadTotals.notes,
        chunksEmbedded: startupTotals.chunksEmbedded + rereadTotals.chunksEmbedded,
        ...(entriesEmbedded > 0 ? { entriesEmbedded } : {}),
        ...(embedErrors > 0 ? { embedErrors } : {}),
      })
    }

    const passOutcomes = await Promise.allSettled([
      runBodyTagPass({ notes: reread.notes, bodyTagParser }, logger),
      embedRereadFiles(),
    ])
    // Also after a failed pass: the other pass can have stored new tags or deleted vectors
    void taskTagTexts.embedMissingTexts(logger)
    void compactVectorTables(logger)
    const failure = passOutcomes.find((outcome) => outcome.status === "rejected")

    if (failure) throw failure.reason
  }

  /** Starts the passes over the files a start read, which run at once and log their own failures. It
   *  also prepares the re-read pass over the large text files among them and the kept files, which
   *  the caller starts once the server listens. */
  const startBackgroundPasses = (
    params: {
      writes: FilesIndexedAtStartup
      keptVersions: ReadonlyMap<VaultFile, symbol>
      bodyTagParser: BodyTagParser
      pdfExtractor: PdfExtractor
      maxFileBytes: number
      refusesLink: RefusesLink
    },
    logger: Logger,
  ): UpdateResult => {
    const { writes, keptVersions, bodyTagParser, pdfExtractor, maxFileBytes, refusesLink } = params
    // The start read only the search row of a large text file, so the re-read pass takes these first
    const largeTextFileVersions = [...writes.textFileVersions].filter(([file]) =>
      isPartlyReadAtStartup(file),
    )
    const embedFilesReadAtStart = async (): Promise<EmbeddingTotals> => {
      if (!embedder) return { notes: 0, chunksEmbedded: 0, entriesEmbedded: 0, embedErrors: 0 }
      const totals = await embedIndexedNotes(writes.notes, logger)
      await embedIndexedFiles(writes.textFileVersions, logger)
      return totals
    }
    const embeddingPromise = embedFilesReadAtStart()

    // Log but don't crash on unhandled embedding errors
    embeddingPromise.catch((error: unknown) => {
      logger.error("embedding pass failed", { error: describeError(error) })
    })

    const bodyTagPromise = runBodyTagPass({ notes: writes.notes, bodyTagParser }, logger)

    bodyTagPromise.catch((error: unknown) => {
      logger.error("body-tag pass failed", { error: describeError(error) })
    })

    // After both passes, so notes are embedded first and the body-tag pass has stored its new tags.
    // allSettled, because either pass can fail.
    void Promise.allSettled([embeddingPromise, bodyTagPromise]).then(() => {
      return taskTagTexts.embedMissingTexts(logger)
    })

    const keptPdfVersions = [...keptVersions].filter(([file]) => {
      return isReadByPdfPass({ file, maxFileBytes })
    })
    const keptVersionsToReread = [...keptVersions].filter(([file]) => {
      return !isReadByPdfPass({ file, maxFileBytes })
    })
    // It waits in the extractor until server.ts calls `pdfExtractor.startIndexing()`
    const pdfPass = runPdfPass(
      {
        pdfExtractor,
        // New and changed PDFs first, since search finds those by name only until they are read
        pdfVersions: new Map([...writes.awaitingPdfVersions, ...keptPdfVersions]),
      },
      logger,
    )
    // Logged here like the sibling passes, so a caller may leave the pass unawaited.
    pdfPass.catch((error: unknown) => {
      logger.error("PDF content pass failed", { error: describeError(error) })
    })

    return {
      count: writes.notes.length,
      embedding: embeddingPromise,
      bodyTags: bodyTagPromise,
      pdfPass,
      rereadStoredFiles: () => {
        const rereadPass = runRereadPass(
          {
            // listVaultFiles puts the notes first, so the kept notes come before the other kept files
            fileVersions: new Map([...largeTextFileVersions, ...keptVersionsToReread]),
            startupEmbedding: embeddingPromise,
            bodyTagParser,
            maxFileBytes,
            refusesLink,
          },
          logger,
        )
        rereadPass.catch((error: unknown) => {
          logger.error("vault re-read pass failed", { error: describeError(error) })
        })
        return rereadPass
      },
    }
  }

  /** Brings the index up to date with the vault, and returns once every file that is new, changed or
   *  gone is handled.
   *  - Rows of files with the stored size and modified time are kept. The caller starts
   *    `rereadStoredFiles` once the server listens, which reads those files again.
   *  - No source write may run while it does. A source write is an upsert or remove call that
   *    changes the tables this writes; one that lands during its reads is replaced by the older
   *    content it read.
   *  - The file watcher is the only other caller that makes source writes at runtime, and
   *    watchVaultAndUpdateIndex holds it until this returns; a new runtime caller must go through
   *    that hold.
   *  - Each returned pass promise rejects if its pass fails. The failure is already logged, so a
   *    caller may leave the promises unawaited. */
  const updateFromVault = async (
    params: {
      vaultPath: string
      bodyTagParser: BodyTagParser
      pdfExtractor: PdfExtractor
      maxFileBytes: number
      leadsToServerFolder: RefusesLink
    },
    logger: Logger,
  ): Promise<UpdateResult> => {
    const { vaultPath, bodyTagParser, pdfExtractor, maxFileBytes } = params
    const { leadsToServerFolder: refusesLink } = params

    if (typeof refusesLink !== "function") {
      throw new TypeError("leadsToServerFolder must be a function")
    }

    // A failed listing throws here, before anything stored changes
    const vaultFiles = await listVaultFiles({ vaultPath, refusesLink, isDatabaseFile }, logger)

    // Embedding work that outlived its source can leave vectors whose chunk or
    // memory entry is gone. They would take nearest-neighbour slots from live
    // vectors, so they are dropped before indexing.
    const orphanNoteVectorsRemoved = deleteOrphanNoteVectorsStmt?.run().changes ?? 0
    const orphanFileVectorsRemoved = deleteOrphanFileVectorsStmt?.run().changes ?? 0
    const orphanMemoryVectorsRemoved = deleteOrphanMemoryVectorsStmt?.run().changes ?? 0

    const vaultPaths = new Set(vaultFiles.map((file) => file.relativePath))
    const { keptFiles, filesToRead, addedPaths, removedPaths } = compareVaultWithIndex({
      vaultFiles,
      stored: readStoredTimesAndSizes(db, { fileToolsEnabled }),
      fileToolsEnabled,
      // Memory entries are stored under the file's bare name, so after MEMORY_DIR changes, the entries
      // of a file with the same name in the old folder would pass for this file's
      isAlwaysRead: (path) => memoryFileNameFromPath(path) !== null,
    })

    sourceVersions.clear()
    clearPathListCaches()

    // Every kept path gets a version, so the re-read pass can tell a path removed meanwhile from
    // one nothing has written
    const keptVersions = new Map<VaultFile, symbol>()
    for (const file of keptFiles) {
      const keptVersion = Symbol()
      sourceVersions.set(file.relativePath, keptVersion)
      keptVersions.set(file, keptVersion)
    }

    const bringRowsUpToDate = async (): Promise<FilesIndexedAtStartup> => {
      try {
        // Until the finally below, getNotePaths and getNonMarkdownPaths answer from the vault's
        // listing instead of the rows written so far, so each link resolves once whatever order the
        // files are written in
        startupLinkPaths = {
          notePaths: [...vaultPaths].filter((path) => path.endsWith(".md")),
          nonMarkdownPaths: [...vaultPaths].filter((path) => !path.endsWith(".md")),
        }
        db.transaction(() => {
          removeGoneFiles({ removedPaths, vaultPaths }, logger)
          // An asset row holds only what the file's path and size say, and the background passes do
          // not write it, so a kept file's row is written here without reading the file
          for (const { relativePath, sizeBytes } of keptFiles) {
            if (!relativePath.endsWith(".md")) writeNonMdFileRow(relativePath, sizeBytes)
          }
          reResolveLinksNaming(addedPaths)
          const linksWithUnlistedTargets = selectLinksWithUnlistedTargetsStmt.all(
            JSON.stringify([...vaultPaths]),
          )
          reResolveLinks(linksWithUnlistedTargets)
        })()
        return await readAndIndexFiles({ files: filesToRead, maxFileBytes, refusesLink }, logger)
      } finally {
        startupLinkPaths = undefined
        clearPathListCaches()
      }
    }
    const writes = await bringRowsUpToDate()

    // A note that could not be indexed was in the listing the links resolved against, so its links
    // resolve again, now against the paths the index holds
    db.transaction(() => {
      for (const path of writes.failedNotePaths) reResolveLinksTo(path)
    })()

    logger.info("updated index", {
      notesRead: writes.notes.length,
      filesRead: filesToRead.length,
      filesKept: keptFiles.length,
      pathsRemoved: removedPaths.length,
      orphanNoteVectorsRemoved,
      orphanFileVectorsRemoved,
      orphanMemoryVectorsRemoved,
      ...(writes.failedNotePaths.size > 0 ? { skipped: writes.failedNotePaths.size } : {}),
    })

    return startBackgroundPasses(
      { writes, keptVersions, bodyTagParser, pdfExtractor, maxFileBytes, refusesLink },
      logger,
    )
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

  const retrievalSettings: SearchRetrievalSettings = {
    fileToolsEnabled,
    embeddingEnabled: Boolean(embedder),
    ranking: options?.ranking,
  }
  const queryContext: queries.SearchQueryContext = {
    db,
    selectNoteText: prepareNoteTextStatement(db),
    retrieveSearchCandidates:
      options?.createRetrieve?.(retrievalSettings) ??
      createOwnConnectionRetrieve(db, retrievalSettings),
    embedder,
    reranker,
    // Null when no memory dir is configured — memoryRecall rejects with a
    // remediation message. KNN statements are additionally null without an embedder
    // (lexical-only recall).
    memory: memoryFtsSearchStmt
      ? {
          ftsSearchStmt: memoryFtsSearchStmt,
          knnStmt: memoryKnnStmt,
          knnInFileStmt: memoryKnnInFileStmt,
        }
      : null,
  }

  /** Binds the query context as the first argument of a query function,
   *  producing the two-arg (params, logger) signature the factory exposes. */
  const bindQueryContext = <P, R>(
    fn: (context: queries.SearchQueryContext, params: P, logger: Logger) => R,
  ): ((params: P, logger: Logger) => R) => {
    return (params, logger) => fn(queryContext, params, logger)
  }

  return {
    isDatabaseFile,
    upsertNote,
    embedNote,
    removeNote,
    updateFromVault,
    upsertNonMdFile,
    removeNonMdFile,
    upsertFileContent,
    upsertFileNameOnly,
    readPdfLaterPages,
    removeFileContent,
    embedFileContent,
    recordTrashEntry,
    getTrashEntry,
    listAllTrashEntries,
    listExpiredTrashEntries,
    deleteTrashEntry,
    fullTextSearch: bindQueryContext(queries.fullTextSearch),
    hybridSearch: bindQueryContext(hybridSearch),
    memoryRecall: bindQueryContext(memoryRecall),
    searchByTag: bindQueryContext(queries.searchByTag),
    searchByFolder: bindQueryContext(queries.searchByFolder),
    listTasks: bindQueryContext(listTasks),
    searchTasks: bindQueryContext(searchTasks),
    listAllTags: bindQueryContext(queries.listAllTags),
    searchTags: bindQueryContext(searchTags),
    recentNotes: bindQueryContext(queries.recentNotes),
    listPropertyKeys: bindQueryContext(queries.listPropertyKeys),
    listPropertyValues: bindQueryContext(queries.listPropertyValues),
    searchByProperty: bindQueryContext(queries.searchByProperty),
    getBacklinks: bindQueryContext(queries.getBacklinks),
    getLinksNaming,
    getOutgoingLinks: bindQueryContext(queries.getOutgoingLinks),
    findOrphans: bindQueryContext(queries.findOrphans),
    brokenLinkCount: bindQueryContext(queries.brokenLinkCount),
    modifiedOnDate: bindQueryContext(queries.modifiedOnDate),
    vaultStats: bindQueryContext(queries.vaultStats),
    getSearchRowReader,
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
