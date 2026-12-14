import { describe, expect, it } from "vitest"
import { describeMcpRequest } from "../describe-mcp-request.js"

const NOTHING_KNOWN = {
  rpcMethod: undefined,
  protocolVersion: undefined,
  clientName: undefined,
  clientVersion: undefined,
}

describe("describeMcpRequest", () => {
  it("reads a 2026-07-28 request's version and client from its _meta", () => {
    const description = describeMcpRequest({
      body: {
        jsonrpc: "2.0",
        id: 1,
        method: "tools/call",
        params: {
          name: "vault_read_note",
          arguments: { path: "Private.md" },
          _meta: {
            "io.modelcontextprotocol/protocolVersion": "2026-07-28",
            "io.modelcontextprotocol/clientInfo": { name: "claude-code", version: "2.1.347" },
          },
        },
      },
      protocolVersionHeader: "2026-07-28",
    })

    // Compared whole, so the call's arguments can never reach the log.
    expect(description).toEqual({
      rpcMethod: "tools/call",
      protocolVersion: "2026-07-28",
      clientName: "claude-code",
      clientVersion: "2.1.347",
    })
  })

  it("reads an initialize's version and client from its params", () => {
    const description = describeMcpRequest({
      body: {
        jsonrpc: "2.0",
        id: 1,
        method: "initialize",
        params: {
          protocolVersion: "2025-11-25",
          capabilities: {},
          clientInfo: { name: "codex-mcp-client", version: "0.177.4" },
        },
      },
      protocolVersionHeader: undefined,
    })

    expect(description).toEqual({
      rpcMethod: "initialize",
      protocolVersion: "2025-11-25",
      clientName: "codex-mcp-client",
      clientVersion: "0.177.4",
    })
  })

  it("takes the version from the header when the body names none", () => {
    const description = describeMcpRequest({
      body: { jsonrpc: "2.0", id: 2, method: "tools/list" },
      protocolVersionHeader: "2025-11-25",
    })

    expect(description).toEqual({
      ...NOTHING_KNOWN,
      rpcMethod: "tools/list",
      protocolVersion: "2025-11-25",
    })
  })

  it("keeps the version the body names when the header disagrees", () => {
    const description = describeMcpRequest({
      body: {
        method: "tools/list",
        params: { _meta: { "io.modelcontextprotocol/protocolVersion": "2026-07-28" } },
      },
      protocolVersionHeader: "2025-11-25",
    })

    expect(description).toEqual({
      ...NOTHING_KNOWN,
      rpcMethod: "tools/list",
      protocolVersion: "2026-07-28",
    })
  })

  it("leaves out only the malformed field", () => {
    const description = describeMcpRequest({
      body: {
        method: "tools/list",
        params: {
          _meta: {
            "io.modelcontextprotocol/protocolVersion": 20260728,
            "io.modelcontextprotocol/clientInfo": { name: "opencode", version: { major: 2 } },
          },
        },
      },
      protocolVersionHeader: undefined,
    })

    expect(description).toEqual({
      ...NOTHING_KNOWN,
      rpcMethod: "tools/list",
      clientName: "opencode",
    })
  })

  it.each([
    {
      label: "client info that is text",
      params: {
        _meta: {
          "io.modelcontextprotocol/protocolVersion": "2026-07-28",
          "io.modelcontextprotocol/clientInfo": "opencode",
        },
      },
      protocolVersion: "2026-07-28",
    },
    {
      label: "a _meta that is text",
      params: { protocolVersion: "2025-11-25", _meta: "2026-07-28" },
      protocolVersion: "2025-11-25",
    },
    { label: "params that are a list", params: ["2026-07-28"], protocolVersion: undefined },
  ])("reads the fields beside $label", ({ params, protocolVersion }) => {
    const description = describeMcpRequest({
      body: { method: "tools/list", params },
      protocolVersionHeader: undefined,
    })

    expect(description).toEqual({ ...NOTHING_KNOWN, rpcMethod: "tools/list", protocolVersion })
  })

  it.each([
    { label: "a batch", body: [{ jsonrpc: "2.0", id: 1, method: "tools/list" }] },
    { label: "an empty object", body: {} },
    { label: "a method that is not text", body: { method: ["tools/list"] } },
    { label: "params that are a list", body: { params: ["2026-07-28"] } },
    { label: "a _meta that is text", body: { params: { _meta: "2026-07-28" } } },
    { label: "null", body: null },
    { label: "no body", body: undefined },
  ])("describes $label with nothing known", ({ body }) => {
    expect(describeMcpRequest({ body, protocolVersionHeader: undefined })).toEqual(NOTHING_KNOWN)
  })
})
