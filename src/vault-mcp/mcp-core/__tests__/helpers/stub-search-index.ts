import type { SearchIndex } from "../../../search/search-index.js"

/** Runs the work at once, as an idle search index does */
const runForegroundWorkNow: SearchIndex["trackForegroundWork"] = (work) => work()

/** A search index for handler tests that stub only the methods they call.
 *  Every tool and prompt handler runs inside trackForegroundWork, so the stub
 *  always carries it. */
export const stubSearchIndex = (methods: Partial<SearchIndex> = {}): SearchIndex => {
  // eslint-disable-next-line @typescript-eslint/consistent-type-assertions -- SearchIndex requires every method, and leaving the unstubbed ones out makes a handler that calls one fail.
  return { trackForegroundWork: runForegroundWorkNow, ...methods } as SearchIndex
}
