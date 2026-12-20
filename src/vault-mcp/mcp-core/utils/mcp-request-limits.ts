/** The largest JSON body POST /mcp parses, in bytes. Large note writes need
 *  room, and the parser runs only after a valid token. An upload link holds a
 *  text file to the same size, so a link writes no larger text file than a
 *  client could already send. */
export const MCP_JSON_BODY_LIMIT_BYTES = 5 * 1024 * 1024
