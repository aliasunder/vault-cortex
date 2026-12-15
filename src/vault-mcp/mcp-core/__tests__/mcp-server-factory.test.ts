import { Client, InMemoryTransport } from "@modelcontextprotocol/client"
import { describe, expect, it, onTestFinished } from "vitest"
import { unusedPdfExtractor } from "../../../__tests__/helpers/pdf-extractor.js"
import { loadConfig } from "../../config.js"
import { createMcpServerFactory } from "../mcp-server-factory.js"
import { TOOL_NAMES } from "../tool-registry.js"
import { recordingLogger } from "../prompts/__tests__/prompt-test-harness.js"
import type { LogCall } from "../prompts/__tests__/prompt-test-harness.js"
import { stubSearchIndex } from "./helpers/stub-search-index.js"

describe("createMcpServerFactory", () => {
  // A server is built for every request without a session, so a line at the
  // default level would repeat on each of them.
  it("logs the tools and prompts it registers below the default log level", () => {
    const createMcpServer = createMcpServerFactory({
      vaultPath: "/test-vault",
      search: stubSearchIndex(),
      pdfExtractor: unusedPdfExtractor,
      config: loadConfig({}),
    })
    const logCalls: LogCall[] = []

    createMcpServer({ logger: recordingLogger(logCalls), approvedBy: undefined })

    expect(logCalls).toEqual([
      { level: "debug", message: "registered tools", data: { count: 36 } },
      { level: "debug", message: "registered prompts", data: { count: 3 } },
    ])
  })

  // The SDK answers tools/list only once a tool is registered, so a server
  // that advertised tools here would point clients at a method it lacks.
  it("leaves out the tools capability when every tool is disabled", async () => {
    const createMcpServer = createMcpServerFactory({
      vaultPath: "/test-vault",
      search: stubSearchIndex(),
      pdfExtractor: unusedPdfExtractor,
      config: loadConfig({ DISABLED_TOOLS: Object.values(TOOL_NAMES).join(",") }),
    })
    const server = createMcpServer({ logger: recordingLogger([]), approvedBy: undefined })
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair()
    const client = new Client({ name: "factory-test", version: "0.0.0" })
    onTestFinished(() => client.close())

    await Promise.all([server.connect(serverTransport), client.connect(clientTransport)])

    expect(client.getServerCapabilities()).toEqual({ prompts: { listChanged: false } })
  })
})
