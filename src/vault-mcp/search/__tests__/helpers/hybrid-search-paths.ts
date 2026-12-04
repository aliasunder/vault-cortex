import type { SearchIndex } from "../../search-index.js"
import { logger } from "../../../../logger.js"

/** The paths of a hybrid search's results for the query, in rank order. */
export const hybridSearchPaths = async (search: SearchIndex, query: string): Promise<string[]> => {
  const { results } = await search.hybridSearch({ query }, logger)

  return results.map((result) => result.path)
}
