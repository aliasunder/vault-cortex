// Keeps the text of every task and tag once, with its keyword row and its vector, and ranks tasks
// or tags against a query by those texts. Rows are keyed by the text itself, so saving a board of a
// thousand tasks writes and embeds only the descriptions that changed.

import type Database from "better-sqlite3"
import type { Logger } from "../../logger.js"
import { compareByUtf8Bytes } from "../../utils/compare-utf8-bytes.js"
import { describeError } from "../../utils/describe-error.js"
import { stripMarkdownSyntax } from "../obsidian-markdown/plaintext.js"
import { truncateModelInput } from "./chunker.js"
import type { Embedder } from "./embedder.js"
import { sanitizeFtsQueryAnyTerm } from "./fts-query.js"
import { computeRrfScores } from "./rrf.js"

// ── Storage ────────────────────────────────────────────────────

/** The description of every task `tasksWhere` keeps, and every tag in the tags property or the body
 *  of the notes `notesWhere` keeps. */
const taskAndTagTextsSql = (params: { tasksWhere: string; notesWhere: string }): string => `
  SELECT description AS text FROM tasks WHERE ${params.tasksWhere}
  UNION
  SELECT value FROM notes, json_each(notes.tags) WHERE ${params.notesWhere}
  UNION
  SELECT value FROM notes, json_each(notes.body_tags) WHERE ${params.notesWhere}
`

/** Matches the underscores inside a word, such as those of the tag to_read_later.
 *  stripMarkdownSyntax would take two of them for italic markers and join the words. */
const UNDERSCORES_INSIDE_WORD = /(?<=[\p{L}\p{N}])_+(?=[\p{L}\p{N}])/gu

/** Creates the tables that hold the stored texts. `embedding` is null until the background loop
 *  reaches the text, and again once createVectorTables in search-index.ts sees changed embedding
 *  settings, so this runs before that function. */
export const createTaskTagTextTables = (db: Database.Database): void => {
  db.exec(`
    CREATE TABLE IF NOT EXISTS task_tag_texts (
      id        INTEGER PRIMARY KEY AUTOINCREMENT,
      text      TEXT NOT NULL UNIQUE,
      embedding BLOB
    );
    -- Each note save looks for a text with no vector, which would otherwise scan every text
    CREATE INDEX IF NOT EXISTS idx_task_tag_texts_unembedded
      ON task_tag_texts(id) WHERE embedding IS NULL;
    CREATE VIRTUAL TABLE IF NOT EXISTS task_tag_texts_fts USING fts5(
      text, tokenize='porter unicode61'
    );
  `)
}

/** Returns the operations that keep the stored texts current. */
export const createTaskTagTexts = (params: {
  db: Database.Database
  embedder: Embedder | undefined
  /** Runs one embedding job in its turn among the note and file jobs. */
  runEmbeddingJob: (job: () => Promise<void>) => Promise<void>
  /** Resolves once no tool call or prompt runs, or after a time limit. */
  waitForForegroundWork: () => Promise<void>
}) => {
  const { db, embedder, runEmbeddingJob, waitForForegroundWork } = params

  const noteTextsSql = taskAndTagTextsSql({
    tasksWhere: "tasks.note_path = @notePath",
    notesWhere: "notes.path = @notePath",
  })
  const insertNoteTextsStmt = db.prepare<{ notePath: string }, { id: number; text: string }>(`
    INSERT OR IGNORE INTO task_tag_texts (text)
    SELECT text FROM (${noteTextsSql})
    WHERE text <> ''
    RETURNING id, text
  `)
  const insertFtsStmt = db.prepare<[number, string]>(
    "INSERT INTO task_tag_texts_fts (rowid, text) VALUES (?, ?)",
  )
  const deleteUnusedTextsStmt = db.prepare<[], { id: number }>(`
    DELETE FROM task_tag_texts
    WHERE text NOT IN (${taskAndTagTextsSql({ tasksWhere: "TRUE", notesWhere: "TRUE" })})
    RETURNING id
  `)
  const deleteFtsStmt = db.prepare<[number]>("DELETE FROM task_tag_texts_fts WHERE rowid = ?")
  // Newest first, so a task just written is found by meaning before an older backlog is done
  const selectNextUnembeddedStmt = db.prepare<[], { id: number; text: string }>(
    "SELECT id, text FROM task_tag_texts WHERE embedding IS NULL ORDER BY id DESC LIMIT 1",
  )
  // By id, not text: a tag with half an emoji does not read back as the text SQLite stored, and an
  // update that misses its row would make the loop embed that text forever. AUTOINCREMENT never
  // gives a deleted text's id to a new one while the model runs.
  const updateEmbeddingStmt = db.prepare<{ id: number; embedding: Buffer }>(
    "UPDATE task_tag_texts SET embedding = @embedding WHERE id = @id",
  )

  /** Stores the texts of a note's tasks and tags that are not stored yet. It reads them from the
   *  note's index rows, so it runs after those are written, in the same transaction. */
  const saveNoteTexts = (notePath: string): void => {
    // RETURNING yields only the rows inserted, and all() finishes the insert before the next write
    for (const { id, text } of insertNoteTextsStmt.all({ notePath })) {
      insertFtsStmt.run(id, text)
    }
  }

  /** Deletes the texts no task or tag has any more. It scans every note's tags, so only the startup
   *  rebuild runs it, once it has written every note's rows again. A text that falls out of use in
   *  between is never returned, because a query starts from the current tasks or tags. */
  const deleteUnusedTexts = (): void => {
    db.transaction(() => {
      for (const { id } of deleteUnusedTextsStmt.all()) deleteFtsStmt.run(id)
    })()
  }

  // True while the loop below runs; reassigned as it starts and ends, so `let`
  let isEmbedding = false

  /** Embeds the stored texts that have no vector, in the background. Safe to call after any write:
   *  - A call while the loop runs does nothing, because the loop reads the next text from the table
   *    each time and so reaches the new ones.
   *  - Each text is a job of its own, so a changed note waits for one text and not for the backlog
   *    an upgrade leaves.
   *  - The first failure ends the loop until the next call. Going on would repeat a failure that
   *    concerns the model, not the text, for every text in the vault. */
  const embedMissingTexts = async (logger: Logger): Promise<void> => {
    if (!embedder || isEmbedding) return

    const embedText = async (params: { id: number; text: string }): Promise<void> => {
      const { id, text } = params

      // Waits once its turn has come, so when the wait times out one model call runs, not one per
      // queued job
      await waitForForegroundWork()
      const plainText = stripMarkdownSyntax(text.replace(UNDERSCORES_INSIDE_WORD, " "))
      const vector = await embedder.embedPassage(truncateModelInput(plainText))
      const embedding = Buffer.from(vector.buffer, vector.byteOffset, vector.byteLength)
      updateEmbeddingStmt.run({ id, embedding })
    }

    // Counted across the loop for the log line, so `let`
    let embeddedCount = 0
    isEmbedding = true

    // No await separates the last read, which finds no text, from the reset in `finally`, so a text
    // stored after that read finds the flag cleared
    try {
      let nextRow = selectNextUnembeddedStmt.get()
      while (nextRow) {
        const { id, text } = nextRow
        await runEmbeddingJob(() => embedText({ id, text }))
        embeddedCount++
        nextRow = selectNextUnembeddedStmt.get()
      }
    } catch (error) {
      logger.warn("failed to embed a task or tag", { error: describeError(error) })
    } finally {
      isEmbedding = false
    }

    if (embeddedCount > 0) logger.debug("embedded tasks and tags", { embeddedCount })
  }

  return { saveNoteTexts, deleteUnusedTexts, embedMissingTexts }
}

// ── Ranking ────────────────────────────────────────────────────

/** `hybrid` when at least one candidate had a vector to compare with the query's, `fts` when only
 *  words were matched. */
type TextSearchMode = "hybrid" | "fts"

/** Ranks candidates by how well their stored text matches a query, best first.
 *  - `candidatesSql` selects the candidates as (identifier, text) rows. The identifier names a
 *    candidate, not its text, so two tasks with one description both rank. Candidates that match
 *    equally well rank in the identifiers' byte order.
 *  - A candidate is ranked when its text holds any of the query's words, or has a vector and the
 *    query was embedded. Once every text has its vector, that is every candidate with a non-empty
 *    text, however far its meaning is from the query, so the caller cuts the list.
 *  - The caller embeds the query first. This function awaits nothing, so what it ranks is still
 *    current when the caller reads the ranked rows right after. */
export const rankByText = (
  db: Database.Database,
  params: {
    query: string
    queryEmbedding: Buffer | null
    candidatesSql: string
    candidatesBoundValues: readonly unknown[]
  },
): { identifiers: string[]; searchMode: TextSearchMode } => {
  const { query, queryEmbedding, candidatesSql, candidatesBoundValues } = params

  // One row per candidate, with its text's bm25 score (lower is better) when a query word is in it,
  // and its distance when both it and the query have a vector. MATERIALIZED, because FTS5 computes
  // bm25 only in the query that runs the MATCH.
  const scoredCandidates = db
    .prepare<
      unknown[],
      { identifier: string; keyword_score: number | null; distance: number | null }
    >(
      `
      WITH candidate AS (${candidatesSql}),
      keyword_hit AS MATERIALIZED (
        SELECT rowid AS text_id, bm25(task_tag_texts_fts) AS score
        FROM task_tag_texts_fts WHERE task_tag_texts_fts MATCH @keywordQuery
      )
      SELECT candidate.identifier, keyword_hit.score AS keyword_score,
             CASE WHEN stored.embedding IS NULL OR @queryEmbedding IS NULL THEN NULL
                  ELSE vec_distance_cosine(stored.embedding, @queryEmbedding) END AS distance
      FROM candidate
      JOIN task_tag_texts stored ON stored.text = candidate.text
      LEFT JOIN keyword_hit ON keyword_hit.text_id = stored.id
    `,
    )
    .all(...candidatesBoundValues, {
      keywordQuery: sanitizeFtsQueryAnyTerm(query),
      queryEmbedding,
    })

  const orderByScore = (
    candidates: ReadonlyArray<{ identifier: string; score: number | null }>,
  ): { identifier: string }[] => {
    return candidates
      .flatMap(({ identifier, score }) => (score === null ? [] : [{ identifier, score }]))
      .toSorted((a, b) => a.score - b.score || compareByUtf8Bytes(a.identifier, b.identifier))
  }

  const keywordRanking = orderByScore(
    scoredCandidates.map(({ identifier, keyword_score }) => ({ identifier, score: keyword_score })),
  )
  const meaningRanking = orderByScore(
    scoredCandidates.map(({ identifier, distance }) => ({ identifier, score: distance })),
  )
  const fusedScores = computeRrfScores({
    rankedLists: [{ items: keywordRanking }, { items: meaningRanking }],
  })

  return {
    identifiers: fusedScores.map(({ identifier }) => identifier),
    searchMode: meaningRanking.length > 0 ? "hybrid" : "fts",
  }
}
