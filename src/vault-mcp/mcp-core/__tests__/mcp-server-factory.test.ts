import { Client, InMemoryTransport } from "@modelcontextprotocol/client"
import { describe, expect, it, onTestFinished } from "vitest"
import { unusedPdfExtractor } from "../../../__tests__/helpers/pdf-extractor.js"
import { unusedVersionHistory } from "../../../__tests__/helpers/version-history.js"
import { loadConfig } from "../../config.js"
import { createMcpServerFactory } from "../mcp-server-factory.js"
import { TOOL_NAMES } from "../tool-registry.js"
import { recordingLogger } from "../prompts/__tests__/prompt-test-harness.js"
import type { LogCall } from "../prompts/__tests__/prompt-test-harness.js"
import { stubSearchIndex } from "./helpers/stub-search-index.js"
import { createUploadLinks } from "../../uploads/upload-links.js"
import { inProcessBodyTagParser } from "../../search/__tests__/body-tag-test-helpers.js"

const TEST_UPLOAD_URL = "http://localhost:8000/upload"

describe("createMcpServerFactory", () => {
  // A server is built for every request without a session, so a line at the
  // default level would repeat on each of them.
  it("logs the tools and prompts it registers below the default log level", () => {
    const createMcpServer = createMcpServerFactory({
      vaultPath: "/test-vault",
      search: stubSearchIndex(),
      pdfExtractor: unusedPdfExtractor,
      bodyTagParser: inProcessBodyTagParser,
      uploadLinks: createUploadLinks({
        vaultPath: "/test-vault",
        uploadUrl: TEST_UPLOAD_URL,
        maxFileBytes: 52_428_800,
        proxyMaxBodyBytes: undefined,
        mcpJsonBodyLimitBytes: 5_242_880,
      }),
      versionHistory: unusedVersionHistory,
      config: loadConfig({}),
    })
    const logCalls: LogCall[] = []

    createMcpServer({
      logger: recordingLogger(logCalls),
      approvedBy: undefined,
      clientName: undefined,
    })

    expect(logCalls).toEqual([
      { level: "debug", message: "registered tools", data: { count: 41 } },
      { level: "debug", message: "registered prompts", data: { count: 3 } },
    ])
  })

  // The server always advertises tools, so tools/list must answer even when no
  // tool registers. client.listTools() returns an empty list either way, so the
  // test sends the request itself.
  it("answers tools/list with an empty list when every tool is disabled", async () => {
    const createMcpServer = createMcpServerFactory({
      vaultPath: "/test-vault",
      search: stubSearchIndex(),
      pdfExtractor: unusedPdfExtractor,
      bodyTagParser: inProcessBodyTagParser,
      uploadLinks: createUploadLinks({
        vaultPath: "/test-vault",
        uploadUrl: TEST_UPLOAD_URL,
        maxFileBytes: 52_428_800,
        proxyMaxBodyBytes: undefined,
        mcpJsonBodyLimitBytes: 5_242_880,
      }),
      versionHistory: unusedVersionHistory,
      config: loadConfig({ DISABLED_TOOLS: Object.values(TOOL_NAMES).join(",") }),
    })
    const server = createMcpServer({
      logger: recordingLogger([]),
      approvedBy: undefined,
      clientName: undefined,
    })
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair()
    const client = new Client({ name: "factory-test", version: "0.0.0" })
    onTestFinished(() => client.close())

    await Promise.all([server.connect(serverTransport), client.connect(clientTransport)])

    await expect(client.request({ method: "tools/list", params: {} })).resolves.toEqual({
      tools: [],
    })
  })
})
