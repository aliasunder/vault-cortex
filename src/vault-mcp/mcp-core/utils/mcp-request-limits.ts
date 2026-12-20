/** The largest JSON body POST /mcp parses, in bytes. Large note writes need
 *  room, and the parser runs only after a valid token. Two other limits equal it:
 *  - an upload link holds a text file to this size, or to MAX_FILE_BYTES when
 *    that is lower, so a link writes no larger text file than a client could
 *    already send;
 *  - search indexes a canvas up to this size (MAX_INDEXED_CANVAS_BYTES in
 *    search/search-row-text.ts, which cannot import this file), so change the
 *    two together. */
export const MCP_JSON_BODY_LIMIT_BYTES = 5 * 1024 * 1024
