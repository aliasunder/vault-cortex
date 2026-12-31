import { Client, InMemoryTransport } from "@modelcontextprotocol/client"
import { describe, expect, it, onTestFinished } from "vitest"
import { unusedPdfExtractor } from "../../../__tests__/helpers/pdf-extractor.js"
import { loadConfig } from "../../config.js"
import type { MemberAccessByName } from "../../config.js"
import { createMcpServerFactory } from "../mcp-server-factory.js"
import type { CreateMcpServer } from "../mcp-server-factory.js"
import { TOOL_NAMES } from "../tool-registry.js"
import { recordingLogger } from "../prompts/__tests__/prompt-test-harness.js"
import type { LogCall } from "../prompts/__tests__/prompt-test-harness.js"
import { stubSearchIndex } from "./helpers/stub-search-index.js"
import { createUploadLinks } from "../../uploads/upload-links.js"
import { inProcessBodyTagParser } from "../../search/__tests__/body-tag-test-helpers.js"

const createTestFactory = ({
  env = {},
  memberAccessByName = new Map(),
}: {
  env?: Record<string, string>
  memberAccessByName?: MemberAccessByName
} = {}): CreateMcpServer => {
  return createMcpServerFactory({
    vaultPath: "/test-vault",
    search: stubSearchIndex(),
    pdfExtractor: unusedPdfExtractor,
    bodyTagParser: inProcessBodyTagParser,
    uploadLinks: createUploadLinks({
      vaultPath: "/test-vault",
      uploadUrl: "http://localhost:8000/upload",
      maxFileBytes: 52_428_800,
      proxyMaxBodyBytes: undefined,
      mcpJsonBodyLimitBytes: 5_242_880,
    }),
    config: loadConfig(env),
    memberAccessByName,
  })
}

/** A client of the server that the factory builds for a member's sign-in, or for one
 *  that MCP_AUTH_TOKEN approved when approvedBy is undefined. */
const connectClient = async ({
  createMcpServer,
  approvedBy,
}: {
  createMcpServer: CreateMcpServer
  approvedBy: string | undefined
}): Promise<Client> => {
  const server = createMcpServer({ logger: recordingLogger([]), approvedBy })
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair()
  const client = new Client({ name: "factory-test", version: "0.0.0" })
  onTestFinished(() => client.close())

  await Promise.all([server.connect(serverTransport), client.connect(clientTransport)])
  return client
}

/** Everything a client is told about what it can do. */
const readSurface = async (client: Client) => {
  const { tools } = await client.listTools()
  const { prompts } = await client.listPrompts()
  return {
    tools,
    prompts,
    instructions: client.getInstructions(),
    description: client.getServerVersion()?.description,
  }
}

describe("createMcpServerFactory", () => {
  // A server is built for every request without a session, so a line at the
  // default level would repeat on each of them.
  it("logs the tools and prompts it registers below the default log level", () => {
    const createMcpServer = createTestFactory()
    const logCalls: LogCall[] = []

    createMcpServer({ logger: recordingLogger(logCalls), approvedBy: undefined })

    expect(logCalls).toEqual([
      { level: "debug", message: "registered tools", data: { count: 37 } },
      { level: "debug", message: "registered prompts", data: { count: 3 } },
    ])
  })

  // The server always advertises tools, so tools/list must answer even when no
  // tool registers. client.listTools() returns an empty list either way, so the
  // test sends the request itself.
  it("answers tools/list with an empty list when every tool is disabled", async () => {
    const createMcpServer = createTestFactory({
      env: { DISABLED_TOOLS: Object.values(TOOL_NAMES).join(",") },
    })
    const client = await connectClient({ createMcpServer, approvedBy: undefined })

    await expect(client.request({ method: "tools/list", params: {} })).resolves.toEqual({
      tools: [],
    })
  })

  describe("with members that MEMBER_ACCESS limits", () => {
    const LIMITS: MemberAccessByName = new Map([
      ["reader", "read-only"],
      ["adder", "create-only"],
    ])

    /** The surface of a server whose own settings hold for every client. */
    const readServerWideSurface = async (env: Record<string, string>) => {
      const createMcpServer = createTestFactory({ env })
      return readSurface(await connectClient({ createMcpServer, approvedBy: undefined }))
    }

    it.each([
      { member: "reader", mode: { READONLY_MODE: "true" } },
      { member: "adder", mode: { CREATE_ONLY_MODE: "true" } },
    ])("gives $member what a server in that mode gives everybody", async ({ member, mode }) => {
      // With upload links on, all three tools that create are served to the adder.
      const uploadEnv = { UPLOAD_LINKS_ENABLED: "true" }
      const createMcpServer = createTestFactory({ env: uploadEnv, memberAccessByName: LIMITS })

      const memberSurface = await readSurface(
        await connectClient({ createMcpServer, approvedBy: member }),
      )

      const modeSurface = await readServerWideSurface({ ...uploadEnv, ...mode })
      const unlimitedSurface = await readServerWideSurface(uploadEnv)
      expect(memberSurface).toEqual(modeSurface)
      // Without this, a mode that changed nothing would pass
      expect(memberSurface).not.toEqual(unlimitedSurface)
    })

    it.each([
      { label: "a member it does not name", approvedBy: "writer" },
      { label: "MCP_AUTH_TOKEN", approvedBy: undefined },
    ])("limits nothing for a sign-in approved by $label", async ({ approvedBy }) => {
      const createMcpServer = createTestFactory({ memberAccessByName: LIMITS })

      const surface = await readSurface(await connectClient({ createMcpServer, approvedBy }))

      expect(surface).toEqual(await readServerWideSurface({}))
    })

    it("keeps one member's limit from the next member's server", async () => {
      const createMcpServer = createTestFactory({ memberAccessByName: LIMITS })
      await connectClient({ createMcpServer, approvedBy: "reader" })

      const writerSurface = await readSurface(
        await connectClient({ createMcpServer, approvedBy: "writer" }),
      )

      expect(writerSurface).toEqual(await readServerWideSurface({}))
    })

    it("never gives back what the server's own mode takes away", async () => {
      const createMcpServer = createTestFactory({
        env: { READONLY_MODE: "true" },
        memberAccessByName: LIMITS,
      })

      const surface = await readSurface(
        await connectClient({ createMcpServer, approvedBy: "adder" }),
      )

      expect(surface).toEqual(await readServerWideSurface({ READONLY_MODE: "true" }))
    })
  })
})
