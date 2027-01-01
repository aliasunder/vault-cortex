/** The largest text a client can send, in one tool call or through an upload link.
 *  POST /mcp parses no larger body (mcp-routes.ts).
 *  - A template, a note made from one, and a text file whose versions are kept have
 *    the same limit.
 *  - So has a canvas that search indexes, but search/ cannot import this constant:
 *    change MAX_INDEXED_CANVAS_BYTES (search/search-row-text.ts) with it. */
export const MAX_CLIENT_TEXT_BYTES = 5 * 1024 * 1024
