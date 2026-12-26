import { MIN_RANKING_LIMIT } from "../../hybrid-search.js"
import { LEG_ROWS_PER_RANKED_RESULT } from "../../search-retrieval.js"

/** How many rows each search leg keeps at any limit up to MIN_RANKING_LIMIT. A vector leg reads
 *  twice as many before it keeps these. A test of what a full leg leaves out seeds more than this,
 *  so it still fills the leg when either constant changes. */
export const SMALLEST_LEG_POOL = MIN_RANKING_LIMIT * LEG_ROWS_PER_RANKED_RESULT
