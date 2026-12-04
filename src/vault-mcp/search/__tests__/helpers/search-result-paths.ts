import type Database from "better-sqlite3"
import type { SearchIndex } from "../../search-index.js"
import { logger } from "../../../../logger.js"

/** The paths of a hybrid search's results for the query, in rank order. */
export const hybridSearchPaths = async (search: SearchIndex, query: string): Promise<string[]> => {
  const { results } = await search.hybridSearch({ query }, logger)

  return results.map((result) => result.path)
}

/** The paths whose file_content_fts row matches the phrase, sorted by path. Reads the database
 *  directly, so it checks the keyword index without the hybrid search's ranking or filters. */
export const fileKeywordPaths = (database: Database.Database, phrase: string): string[] => {
  return database
    .prepare<[string], { path: string }>(
      "SELECT path FROM file_content_fts WHERE file_content_fts MATCH ? ORDER BY path",
    )
    .all(`"${phrase}"`)
    .map((row) => row.path)
}
