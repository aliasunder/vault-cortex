import { mkdtemp, rm } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { onTestFinished } from "vitest"
import { logger } from "../../../../logger.js"
import { createSearchIndex } from "../../search-index.js"
import type { SearchIndex } from "../../search-index.js"
import type { Reranker } from "../../reranker.js"
import type { SearchRetrievalSettings } from "../../search-statements.js"
import { withBodyTags } from "../body-tag-test-helpers.js"
import { WORD_EMBEDDER } from "./word-embedder.js"

/** The settings createFileBackedIndex's index runs with. */
export const FILE_BACKED_INDEX_SETTINGS: SearchRetrievalSettings = {
  fileToolsEnabled: true,
  embeddingEnabled: true,
}

/** An empty search index in a database file of its own, which another connection can open. */
export const createFileBackedIndex = async (
  params: { reranker?: Reranker } = {},
): Promise<{ index: SearchIndex; indexDbPath: string }> => {
  const folder = await mkdtemp(join(tmpdir(), "vc-search-retrieval-"))
  onTestFinished(() => rm(folder, { recursive: true, force: true }))
  const indexDbPath = join(folder, "search.db")
  const index = createSearchIndex(indexDbPath, WORD_EMBEDDER, params.reranker, {
    fileToolsEnabled: FILE_BACKED_INDEX_SETTINGS.fileToolsEnabled,
  })
  return { index, indexDbPath }
}

/** Indexes a note and embeds it. */
export const indexNote = async (
  index: SearchIndex,
  note: { path: string; content: string },
): Promise<void> => {
  const { path, content } = note
  const sourceVersion = index.upsertNote(
    withBodyTags({
      filePath: path,
      rawContent: content,
      fileStat: { mtimeMs: 1_000, size: content.length },
    }),
    logger,
  )
  await index.embedNote({ notePath: path, rawContent: content, sourceVersion }, logger)
}

/** Indexes a non-markdown file and embeds it. */
export const indexFile = async (
  index: SearchIndex,
  file: { path: string; content: string },
): Promise<void> => {
  const { path, content } = file
  index.upsertNonMdFile(path, content.length)
  const sourceVersion = index.upsertFileContent(
    { filePath: path, rawContent: content, fileStat: { mtimeMs: 1_000, size: content.length } },
    logger,
  )
  await index.embedFileContent({ filePath: path, sourceVersion }, logger)
}
