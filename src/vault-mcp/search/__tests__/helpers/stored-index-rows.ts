/** Reads what an index database holds, without the row numbers and vector bytes' storage order that
 *  differ between two indexes of the same files. */

import Database from "better-sqlite3"
import * as sqliteVec from "sqlite-vec"

/** The rows a start brings up to date before the server listens. Body tags are left out, because the
 *  background pass parses them. */
const FOREGROUND_QUERIES = {
  notes: `SELECT path, title, content, tags, related, folder, type, created, mtime, properties,
                 leading_callout, bytes, kanban_done_lanes
          FROM notes ORDER BY path`,
  noteKeywords: `SELECT notes.path AS notePath, notes_fts.path, notes_fts.title, notes_fts.content,
                        metadata, names
                 FROM notes_fts LEFT JOIN notes ON notes.rowid = notes_fts.rowid
                 ORDER BY notes_fts.path`,
  links: "SELECT * FROM links ORDER BY source, link_kind, link_text, target",
  tasks: "SELECT * FROM tasks ORDER BY note_path, line",
  assets: "SELECT * FROM non_md_files ORDER BY path",
  files: "SELECT * FROM file_content ORDER BY path",
  fileKeywords: `SELECT file_content.path AS filePath, file_content_fts.path, file_content_fts.title,
                        file_content_fts.content
                 FROM file_content_fts
                 LEFT JOIN file_content ON file_content.rowid = file_content_fts.rowid
                 ORDER BY file_content_fts.path`,
  memoryEntries: `SELECT file, section, entry_date, entry_text, entry_index, content_hash
                  FROM memory_entries ORDER BY file, entry_index`,
  memoryKeywords: `SELECT memory_entries.file AS entryFile, memory_entries_fts.file,
                          memory_entries_fts.section, memory_entries_fts.entry_text
                   FROM memory_entries_fts
                   LEFT JOIN memory_entries ON memory_entries.id = memory_entries_fts.entry_id
                   ORDER BY memory_entries_fts.file, memory_entries_fts.entry_text`,
}

/** The rows the background passes complete. */
const BACKGROUND_QUERIES = {
  bodyTags: "SELECT path, body_tags FROM notes ORDER BY path",
  deepParts: "SELECT path, content FROM file_content_deep_fts ORDER BY path, content",
  noteChunks: `SELECT note_path, chunk_index, chunk_text, content_hash, hex(embedding) AS embedding
               FROM note_chunks LEFT JOIN note_vectors ON chunk_id = id
               ORDER BY note_path, chunk_index`,
  fileChunks: `SELECT file_path, chunk_index, chunk_text, content_hash, hex(embedding) AS embedding
               FROM file_content_chunks LEFT JOIN file_content_vectors ON chunk_id = id
               ORDER BY file_path, chunk_index`,
  memoryVectors: `SELECT file, entry_text, hex(embedding) AS embedding
                  FROM memory_entries LEFT JOIN memory_entry_vectors ON entry_id = id
                  ORDER BY file, entry_index`,
  vectorCounts: `SELECT (SELECT COUNT(*) FROM note_vectors) AS notes,
                        (SELECT COUNT(*) FROM file_content_vectors) AS files,
                        (SELECT COUNT(*) FROM memory_entry_vectors) AS entries`,
  taskAndTagTexts: "SELECT text FROM task_tag_texts ORDER BY text",
}

const readRows = (
  dbPath: string,
  namedQueries: Record<string, string>,
): Record<string, unknown> => {
  const database = new Database(dbPath, { readonly: true })
  sqliteVec.load(database)
  try {
    return Object.fromEntries(
      Object.entries(namedQueries).map(([name, sql]) => [name, database.prepare(sql).all()]),
    )
  } finally {
    database.close()
  }
}

export const readForegroundRows = (dbPath: string): Record<string, unknown> => {
  return readRows(dbPath, FOREGROUND_QUERIES)
}

export const readAllRows = (dbPath: string): Record<string, unknown> => {
  return readRows(dbPath, { ...FOREGROUND_QUERIES, ...BACKGROUND_QUERIES })
}
