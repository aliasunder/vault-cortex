/** MCP opening requests shared by transport and upgrade tests. */

type McpOpening = { headers: Record<string, string>; body: Record<string, unknown> }

/** The first request of a client on the 2025 protocol. */
export const INITIALIZE_OPENING: McpOpening = {
  headers: {},
  body: {
    jsonrpc: "2.0",
    method: "initialize",
    id: 1,
    params: {
      protocolVersion: "2025-03-26",
      capabilities: {},
      clientInfo: { name: "test", version: "1.0.0" },
    },
  },
}

/** The first request of a client on protocol 2026-07-28. */
export const DISCOVER_OPENING: McpOpening = {
  headers: { "mcp-protocol-version": "2026-07-28", "mcp-method": "server/discover" },
  body: {
    jsonrpc: "2.0",
    method: "server/discover",
    id: 1,
    params: {
      _meta: {
        "io.modelcontextprotocol/protocolVersion": "2026-07-28",
        "io.modelcontextprotocol/clientCapabilities": {},
      },
    },
  },
}

export const sendMcpOpening = ({
  port,
  bearer,
  opening,
}: {
  port: number
  bearer: string
  opening: McpOpening
}): Promise<Response> => {
  return fetch(`http://127.0.0.1:${port}/mcp`, {
    method: "POST",
    headers: {
      "content-type": "application/json",
      accept: "application/json, text/event-stream",
      authorization: `Bearer ${bearer}`,
      ...opening.headers,
    },
    body: JSON.stringify(opening.body),
  })
}

/** Initialize over /mcp with the transport's required Accept header, so
 *  a valid bearer is distinguishable (200) from a rejected one (401). */
export const mcpResponseWithBearer = (port: number, bearer: string): Promise<Response> => {
  return sendMcpOpening({ port, bearer, opening: INITIALIZE_OPENING })
}

export const mcpStatusWithBearer = async (port: number, bearer: string): Promise<number> => {
  const response = await mcpResponseWithBearer(port, bearer)
  return response.status
}
