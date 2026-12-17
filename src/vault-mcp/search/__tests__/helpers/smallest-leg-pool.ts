import { MIN_RANKING_LIMIT } from "../../hybrid-search.js"

/** How many candidates each search leg keeps at any limit up to MIN_RANKING_LIMIT: three for each
 *  result the search ranks. A vector leg reads twice as many rows before it keeps these. A test
 *  of what a full pool leaves out seeds more than this, so it still fills the pool when the
 *  minimum changes. */
export const SMALLEST_LEG_POOL = MIN_RANKING_LIMIT * 3
