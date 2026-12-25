// Finds tags by their words and meaning, behind vault_list_tags' query.

import type { Logger } from "../../logger.js"
import { embedQueryForKnn } from "./embedder.js"
import type { TagCount } from "./search-index.js"
import { listAllTags, type SearchQueryContext } from "./search-queries.js"
import { rankByText } from "./task-tag-texts.js"

/** The most tags a query returns. The right tag is nearly always among the first few, and a tag
 *  costs a caller about 40 characters. The vault_list_tags description quotes it. */
export const TAG_SEARCH_LIMIT = 20

/** Finds the tags nearest a query, best first, as listAllTags spells and counts them. Tags that
 *  match equally well keep listAllTags' order, most-used first. */
export const searchTags = async (
  context: SearchQueryContext,
  params: { query: string },
  logger: Logger,
): Promise<TagCount[]> => {
  const queryEmbedding = await embedQueryForKnn(context.vector.embedder, params.query, logger)
  // Read after the await above, so the tags and counts are current when they are ranked
  const allTags = listAllTags(context, {}, logger)

  // The identifier is the tag's place in allTags, padded so that byte order is list order
  const { identifiers, searchMode } = rankByText(context.db, {
    query: params.query,
    queryEmbedding,
    candidatesSql: "SELECT printf('%09d', key) AS identifier, value AS text FROM json_each(?)",
    candidatesBoundValues: [JSON.stringify(allTags.map(({ tag }) => tag))],
  })
  const nearestTags = identifiers.slice(0, TAG_SEARCH_LIMIT).flatMap((identifier) => {
    return allTags[Number(identifier)] ?? []
  })

  logger.info("search tags", { query: params.query, searchMode, resultCount: nearestTags.length })
  return nearestTags
}
