import { describe, expect, it } from "vitest"
import { unusedPdfExtractor } from "../../../__tests__/helpers/pdf-extractor.js"
import { loadConfig } from "../../config.js"
import { createMcpServerFactory } from "../mcp-server-factory.js"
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
})
