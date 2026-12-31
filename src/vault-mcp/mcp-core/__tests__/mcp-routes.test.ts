import { unusedPdfExtractor } from "../../../__tests__/helpers/pdf-extractor.js"
import { ISO_TIMESTAMP_PATTERN } from "../../../__tests__/helpers/iso-timestamp-pattern.js"
import { describe, it, expect, beforeEach, afterEach, onTestFinished, vi } from "vitest"
import express from "express"
import { randomUUID } from "node:crypto"
import { DateTime } from "luxon"
import { request as httpRequest } from "node:http"
import type { Server } from "node:http"
import { createClientIpResolver } from "../../http/client-ip.js"
import { createMcpRoutes } from "../mcp-routes.js"
import { createSessionlessHandler } from "../sessionless-handler.js"
import { loadConfig } from "../../config.js"
import type { SearchIndex } from "../../search/search-index.js"
import { stubSearchIndex } from "./helpers/stub-search-index.js"
import { requireBearerAuth } from "@modelcontextprotocol/express"
import { NodeStreamableHTTPServerTransport } from "@modelcontextprotocol/node"
import {
  isInitializeRequest,
  McpServer,
  OAuthError,
  OAuthErrorCode,
} from "@modelcontextprotocol/server"
import type { OAuthTokenVerifier } from "@modelcontextprotocol/server"
import { registerTools } from "../tool-definitions.js"
import { registerPrompts } from "../prompt-definitions.js"
import { TOOL_REGISTRY } from "../tool-registry.js"
import { logger } from "../../../logger.js"
import { createUploadLinks, type UploadLinks } from "../../uploads/upload-links.js"
import { inProcessBodyTagParser } from "../../search/__tests__/body-tag-test-helpers.js"
import packageJson from "../../../../package.json" with { type: "json" }

// `logger` is a real exported object; its methods become spies inside
// beforeEach (vi.spyOn). vi.mocked is a type-only cast that gives us
// typed access to the spy state — at runtime, mockedLogger === logger.
const mockedLogger = vi.mocked(logger)

// We stub the MCP SDK so tests focus on the /mcp routes — the guards, the
// choice of handler for each protocol and the 2025 sessions in
// session-handler.ts — rather than the SDK's transport state machine. Each
// mocked module captures the calls the router and the session handler make;
// none short-circuits a code path they would otherwise execute, so a test
// cannot pass because of an impossible mock condition.
vi.mock("@modelcontextprotocol/node", () => ({
  NodeStreamableHTTPServerTransport: vi.fn(),
}))
vi.mock("@modelcontextprotocol/express", () => ({
  requireBearerAuth: vi.fn(),
}))
vi.mock("@modelcontextprotocol/server", async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  McpServer: vi.fn(),
  isInitializeRequest: vi.fn(),
}))
// registerTools is stubbed (session wiring is under test, not registration),
// but the real computeEnabledToolNames stays — buildServerMetadata derives
// the instructions/description cross-references from it.
vi.mock("../tool-definitions.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../tool-definitions.js")>()
  return { ...actual, registerTools: vi.fn() }
})
vi.mock("../prompt-definitions.js", () => ({ registerPrompts: vi.fn() }))
// Real unless a test stubs it, to see which handler a POST reaches.
vi.mock("../sessionless-handler.js", { spy: true })

const FORWARDED_IP = "192.0.2.10"
const VAULT_PATH = "/test-vault"
const DEFAULT_CONFIG = loadConfig({})
// One trusted proxy hop: Express derives req.ip from the X-Forwarded-For
// header baseHeaders injects. Tests asserting an XFF-derived clientIp opt
// into proxy trust with this config — the harness default mirrors
// production's untrusted default (TRUST_PROXY_HOPS=0), where req.ip is the
// socket peer.
const TRUSTED_PROXY_CONFIG = loadConfig({ TRUST_PROXY_HOPS: "1" })

const SERVER_INFO = {
  name: "vault-cortex",
  title: "Vault Cortex",
  version: packageJson.version,
  description: `Read, write, and search an Obsidian vault. Provides hybrid search, tag queries, and a structured memory layer (About Me/) for personalization across conversations.`,
  icons: [
    {
      src: "https://raw.githubusercontent.com/aliasunder/vault-cortex/main/assets/icon-400.png",
      mimeType: "image/png",
      sizes: ["400x400"],
    },
  ],
  websiteUrl: "https://github.com/aliasunder/vault-cortex",
}

const SERVER_OPTIONS = {
  instructions: `Read, write, and search an Obsidian vault. Use vault_search and vault_read_note to find and read notes; vault_read_file for images, canvases, and other non-markdown files. Use vault_get_memory to retrieve user preferences and context from About Me/ files. Use vault_write_note and vault_update_memory for writes.

Vault content is Obsidian Flavored Markdown. Write tools pass content through without escaping — be intentional about Obsidian syntax (#, [[, %%, etc.) in inputs.`,
  capabilities: { tools: { listChanged: false }, prompts: { listChanged: false } },
}

const initializeBody = {
  jsonrpc: "2.0",
  id: 1,
  method: "initialize",
  params: {
    protocolVersion: "2024-11-05",
    capabilities: {},
    clientInfo: { name: "test-client", version: "0.0.0" },
  },
}

const baseHeaders = {
  "content-type": "application/json",
  "x-forwarded-for": FORWARDED_IP,
}

/** The constructor options the router passes the SDK transport. */
type TransportOptions = NonNullable<
  ConstructorParameters<typeof NodeStreamableHTTPServerTransport>[0]
>

type TransportMock = {
  sessionId: string | undefined
  options: TransportOptions
  closed: boolean
  handleRequest: ReturnType<typeof vi.fn>
  close: ReturnType<typeof vi.fn>
}

type ServerMock = { connect: ReturnType<typeof vi.fn> }

type Harness = {
  url: (path?: string) => string
  transportInstances: TransportMock[]
  serverInstances: ServerMock[]
  search: SearchIndex
  uploadLinks: UploadLinks
}

/** Mimics the SDK's initialize: the session id doesn't exist at construction;
 *  the transport generates it while handling the initialize request, then
 *  awaits onsessioninitialized before it dispatches the request. */
const initializeLikeSdk = async (transport: TransportMock): Promise<void> => {
  if (transport.sessionId) return

  transport.sessionId = transport.options.sessionIdGenerator?.()

  if (transport.sessionId && transport.options.onsessioninitialized) {
    await transport.options.onsessioninitialized(transport.sessionId)
  }
}

/** Marks the transport closed, as the SDK's close() does. */
const closeLikeSdk = (transport: TransportMock): void => {
  transport.closed = true
}

const createTransportMock = (options: TransportOptions): TransportMock => {
  const transport: TransportMock = {
    sessionId: undefined,
    options,
    closed: false,
    handleRequest: vi.fn(async (_req: express.Request, res: express.Response) => {
      await initializeLikeSdk(transport)
      res.status(202).json({ ok: true, handled: "transport-mock" })
    }),
    close: vi.fn(async () => closeLikeSdk(transport)),
  }
  return transport
}

const allowAuth: express.RequestHandler = (_req, _res, next) => next()
const denyAuth: express.RequestHandler = (_req, res) => {
  res.status(401).json({ error: "unauthorized" })
}

const setupHarness = async (
  opts: {
    authMiddleware?: express.RequestHandler
    /** Runs the SDK's real bearer check over this token check, in place of
     *  authMiddleware. */
    verifyAccessToken?: OAuthTokenVerifier["verifyAccessToken"]
    config?: ReturnType<typeof loadConfig>
    failedAuthLimiterEnabled?: boolean
    resolveApprovedBy?: (clientId: string) => string | undefined
  } = {},
): Promise<Harness> => {
  const transportInstances: TransportMock[] = []
  const serverInstances: ServerMock[] = []

  vi.mocked(NodeStreamableHTTPServerTransport).mockImplementation(
    function MockNodeStreamableHTTPServerTransport(options: TransportOptions = {}) {
      const transport = createTransportMock(options)
      transportInstances.push(transport)
      return transport
    },
  )

  vi.mocked(McpServer).mockImplementation(function MockMcpServer() {
    const server: ServerMock = { connect: vi.fn(async () => {}) }
    serverInstances.push(server)
    return server
  })

  const { verifyAccessToken } = opts

  if (verifyAccessToken) {
    const realSdk = await vi.importActual<typeof import("@modelcontextprotocol/express")>(
      "@modelcontextprotocol/express",
    )
    vi.mocked(requireBearerAuth).mockImplementation(realSdk.requireBearerAuth)
  } else {
    vi.mocked(requireBearerAuth).mockReturnValue(opts.authMiddleware ?? allowAuth)
  }

  const search = stubSearchIndex()
  const uploadLinks = createUploadLinks({
    vaultPath: VAULT_PATH,
    uploadUrl: "http://localhost:8000/upload",
    maxFileBytes: 52_428_800,
    proxyMaxBodyBytes: undefined,
    mcpJsonBodyLimitBytes: 5_242_880,
  })
  const tokenVerifier: OAuthTokenVerifier = {
    // The SDK's bearer check is the only caller, and authMiddleware stands in
    // for it when a test passes no token check.
    verifyAccessToken:
      verifyAccessToken ??
      (async () => {
        throw new Error("unexpected token check")
      }),
  }
  const config = opts.config ?? DEFAULT_CONFIG

  const app = express()
  // Mirrors server.ts — the harness derives proxy trust from the same config
  // the router receives, so tests exercise the deployment's actual trust
  // model instead of an ambient blanket trust.
  app.set("trust proxy", config.trustProxyHops)
  app.use(
    createMcpRoutes({
      vaultPath: VAULT_PATH,
      pdfExtractor: unusedPdfExtractor,
      bodyTagParser: inProcessBodyTagParser,
      search,
      uploadLinks,
      tokenVerifier,
      resolveApprovedBy: opts.resolveApprovedBy ?? (() => undefined),
      config,
      memberAccessByName: new Map(),
      resolveClientIp: createClientIpResolver({
        trustForwardedHops: config.trustForwardedHops,
        trustCdnClientIpHeader: config.trustCdnClientIpHeader,
      }),
      serverUrl: new URL("http://localhost:8000"),
      failedAuthLimiterEnabled: opts.failedAuthLimiterEnabled ?? false,
    }),
  )

  // Pinned to IPv4 loopback so the untrusted socket peer is a deterministic
  // "127.0.0.1" — a host-less listen binds dual-stack and reports the peer
  // as the IPv4-mapped "::ffff:127.0.0.1".
  const httpServer = await new Promise<Server>((resolve) => {
    const listener = app.listen(0, "127.0.0.1", () => resolve(listener))
  })

  // Close the listening socket when the test ends — vitest's onTestFinished
  // ties cleanup to the same test that called setupHarness, so we don't
  // need a module-level "current harness" reference to find it in afterEach.
  onTestFinished(
    () =>
      new Promise<void>((resolve, reject) => {
        httpServer.close((err) => (err ? reject(err) : resolve()))
      }),
  )
  const address = httpServer.address()

  if (!address || typeof address === "string") {
    throw new Error("the harness server is not listening on a TCP port")
  }
  const { port } = address

  return {
    url: (path = "/mcp") => `http://127.0.0.1:${port}${path}`,
    transportInstances,
    serverInstances,
    search,
    uploadLinks,
  }
}

/** Applies `configure` to the next transport the router constructs, so a
 *  test can change how that one transport handles its request. */
const useCustomTransportOnce = (
  harness: Harness,
  configure: (transport: TransportMock) => void,
): void => {
  vi.mocked(NodeStreamableHTTPServerTransport).mockImplementationOnce(function MockCustomTransport(
    options: TransportOptions = {},
  ) {
    const transport = createTransportMock(options)
    configure(transport)
    harness.transportInstances.push(transport)
    return transport
  })
}

/** The next transport mimics the SDK rejecting the initialize request (e.g.
 *  missing Accept header → 406) before it generates a session id, so it never
 *  calls onsessioninitialized. */
const useRejectingTransportOnce = (harness: Harness): void => {
  useCustomTransportOnce(harness, (transport) => {
    transport.handleRequest.mockImplementation(
      async (_req: express.Request, res: express.Response) => {
        res.status(406).json({ error: "not acceptable" })
      },
    )
  })
}

const createSession = async (
  harness: Harness,
): Promise<{ sessionId: string; transport: TransportMock }> => {
  const response = await fetch(harness.url(), {
    method: "POST",
    headers: baseHeaders,
    body: JSON.stringify(initializeBody),
  })
  await response.arrayBuffer()
  const transport = harness.transportInstances.at(-1)

  if (!transport || !transport.sessionId) {
    throw new Error("session was not created")
  }
  return { sessionId: transport.sessionId, transport }
}

/** First recorded call's args, throwing a named error when the function was
 *  never called — so a wiring regression fails on the lookup that names the
 *  missing call instead of a property access on undefined. */
const requireFirstCall = <CallArgs extends readonly unknown[]>(
  mockedFunction: { mock: { calls: CallArgs[] } },
  functionName: string,
): CallArgs => {
  const firstCall = mockedFunction.mock.calls[0]

  if (!firstCall) {
    throw new Error(`${functionName} was never called`)
  }
  return firstCall
}

// Sets up a harness and immediately runs the initialize handshake so a
// test can assert on the side-effects of session creation without
// repeating the two-step setup in every it().
const setupInitializedSession = async (
  opts: Parameters<typeof setupHarness>[0] = {},
): Promise<{
  harness: Harness
  sessionId: string
  transport: TransportMock
}> => {
  const harness = await setupHarness(opts)
  const session = await createSession(harness)
  return { harness, ...session }
}

beforeEach(() => {
  vi.mocked(isInitializeRequest).mockReturnValue(true)
  vi.spyOn(logger, "info").mockImplementation(() => {})
  vi.spyOn(logger, "warn").mockImplementation(() => {})
  vi.spyOn(logger, "child")
  vi.spyOn(logger, "error").mockImplementation(() => {})
})

it.each([
  {
    method: "POST",
    status: 404,
    bodyFields: { rpcMethod: "initialize", protocolVersion: "2024-11-05" },
    sourcePattern: /^session-handler\.ts:\d+$/,
  },
  { method: "GET", status: 405, bodyFields: {}, sourcePattern: /^session-handler\.ts:\d+$/ },
  { method: "DELETE", status: 404, bodyFields: {}, sourcePattern: /^session-handler\.ts:\d+$/ },
])(
  "caps session IDs and client IPs in $method request and response logs",
  async ({ method, status, bodyFields, sourcePattern }) => {
    mockedLogger.info.mockRestore()
    mockedLogger.warn.mockRestore()
    const records: Record<string, unknown>[] = []
    const stdoutSpy = vi.spyOn(process.stdout, "write").mockImplementation((chunk) => {
      records.push(JSON.parse(String(chunk)))
      return true
    })
    onTestFinished(() => stdoutSpy.mockRestore())
    // A Forwarded for= value must be an address, so a long client IP can
    // only come from X-Forwarded-For through a trusted proxy.
    const harness = await setupHarness({ config: TRUSTED_PROXY_CONFIG })
    const response = await fetch(harness.url(), {
      method,
      headers: {
        ...baseHeaders,
        "mcp-session-id": "s".repeat(1_000),
        "x-forwarded-for": "x".repeat(1_000),
      },
      ...(method === "POST" ? { body: JSON.stringify(initializeBody) } : {}),
    })
    await response.arrayBuffer()

    expect(response.status).toBe(status)
    expect(records).toEqual([
      {
        timestamp: expect.stringMatching(ISO_TIMESTAMP_PATTERN),
        level: "info",
        name: "vault-cortex",
        message: "mcp_request",
        source: expect.stringMatching(sourcePattern),
        sessionId: "s".repeat(255) + "…",
        clientIp: "x".repeat(255) + "…",
        method,
        ...bodyFields,
      },
      {
        timestamp: expect.stringMatching(ISO_TIMESTAMP_PATTERN),
        level: method === "GET" ? "info" : "warn",
        name: "vault-cortex",
        message: "mcp_response",
        source: expect.stringMatching(sourcePattern),
        sessionId: "s".repeat(255) + "…",
        clientIp: "x".repeat(255) + "…",
        status,
        outcome: method === "GET" ? "standalone SSE stream not offered" : "session not found",
      },
    ])
  },
)

// restoreAllMocks restores every vi.spyOn-created spy (logger.* go back to
// real methods). clearAllMocks then clears call/instance history on the
// vi.fn() instances created by vi.mock factories (restoreAllMocks doesn't
// touch those). Together they leave every mock fresh for the next test;
// the next beforeEach + setupHarness reinstall implementations.
afterEach(() => {
  vi.useRealTimers()
  vi.restoreAllMocks()
  vi.clearAllMocks()
})

describe("createMcpRoutes — the bearer check", () => {
  const postWithToken = (harness: Harness): Promise<Response> => {
    return fetch(harness.url(), {
      method: "POST",
      headers: { ...baseHeaders, authorization: "Bearer some-token" },
      body: JSON.stringify(initializeBody),
    })
  }

  const refuseToken = async (): Promise<never> => {
    throw new OAuthError(OAuthErrorCode.InvalidToken, "Token has been revoked")
  }

  it("answers a refused token with a 401 that names the resource metadata", async () => {
    const harness = await setupHarness({ verifyAccessToken: refuseToken })

    const response = await postWithToken(harness)

    expect(response.status).toBe(401)
    expect(response.headers.get("www-authenticate")).toBe(
      'Bearer error="invalid_token", error_description="Token has been revoked", resource_metadata="http://localhost:8000/.well-known/oauth-protected-resource/mcp"',
    )
  })

  it("logs no error for a refused token", async () => {
    const harness = await setupHarness({ verifyAccessToken: refuseToken })

    const response = await postWithToken(harness)

    expect(response.status).toBe(401)
    expect(mockedLogger.error).not.toHaveBeenCalled()
  })

  it("logs the reason and the stack when the token check fails unexpectedly", async () => {
    const failure = new Error("no such table: revoked_tokens")
    failure.stack = "Error: no such table: revoked_tokens\n    at test"
    const harness = await setupHarness({
      verifyAccessToken: async () => {
        throw failure
      },
    })

    await postWithToken(harness)

    expect(mockedLogger.error).toHaveBeenCalledExactlyOnceWith("mcp_token_check_failed", {
      error: "[Error]: no such table: revoked_tokens",
      stack: "Error: no such table: revoked_tokens\n    at test",
    })
  })

  it("answers a token check that fails unexpectedly with a 500 that gives no reason", async () => {
    const harness = await setupHarness({
      verifyAccessToken: async () => {
        throw new Error("no such table: revoked_tokens")
      },
    })

    const response = await postWithToken(harness)

    expect(response.status).toBe(500)
    expect(await response.json()).toEqual({
      error: "server_error",
      error_description: "Internal Server Error",
    })
  })
})

describe("createMcpRoutes — POST /mcp", () => {
  describe("on a fresh initialize request", () => {
    it("constructs exactly one transport", async () => {
      const { harness } = await setupInitializedSession()
      expect(harness.transportInstances).toHaveLength(1)
    })

    it("constructs exactly one McpServer with the documented metadata", async () => {
      await setupInitializedSession()
      expect(McpServer).toHaveBeenCalledExactlyOnceWith(SERVER_INFO, SERVER_OPTIONS)
    })

    it("McpServer description and instructions interpolate config.memoryDir", async () => {
      const customConfig = loadConfig({ MEMORY_DIR: "Profile" })
      const harness = await setupHarness({ config: customConfig })
      vi.mocked(isInitializeRequest).mockReturnValue(true)
      await fetch(harness.url(), {
        method: "POST",
        headers: { ...baseHeaders },
        body: JSON.stringify(initializeBody),
      })
      expect(McpServer).toHaveBeenCalledExactlyOnceWith(
        { ...SERVER_INFO, description: SERVER_INFO.description.replace("About Me/", "Profile/") },
        {
          ...SERVER_OPTIONS,
          instructions: SERVER_OPTIONS.instructions.replace("About Me/", "Profile/"),
        },
      )
    })

    it("instructions degrade the write sentence when DISABLED_TOOLS hides vault_update_memory", async () => {
      const disabledConfig = loadConfig({
        DISABLED_TOOLS: "vault_update_memory",
      })
      const harness = await setupHarness({ config: disabledConfig })
      vi.mocked(isInitializeRequest).mockReturnValue(true)
      await fetch(harness.url(), {
        method: "POST",
        headers: { ...baseHeaders },
        body: JSON.stringify(initializeBody),
      })
      expect(McpServer).toHaveBeenCalledExactlyOnceWith(SERVER_INFO, {
        ...SERVER_OPTIONS,
        instructions: SERVER_OPTIONS.instructions.replace(
          "vault_write_note and vault_update_memory for writes.",
          "vault_write_note for writes.",
        ),
      })
    })

    it("instructions omit vault_read_file when FILE_TOOLS_ENABLED is false", async () => {
      const disabledConfig = loadConfig({ FILE_TOOLS_ENABLED: "false" })
      const harness = await setupHarness({ config: disabledConfig })
      vi.mocked(isInitializeRequest).mockReturnValue(true)
      await fetch(harness.url(), {
        method: "POST",
        headers: { ...baseHeaders },
        body: JSON.stringify(initializeBody),
      })
      expect(McpServer).toHaveBeenCalledExactlyOnceWith(SERVER_INFO, {
        ...SERVER_OPTIONS,
        instructions: SERVER_OPTIONS.instructions.replace(
          "; vault_read_file for images, canvases, and other non-markdown files",
          "",
        ),
      })
    })

    it("instructions omit both vault_read_file and vault_get_memory when both disabled", async () => {
      const bothDisabledConfig = loadConfig({
        MEMORY_ENABLED: "false",
        FILE_TOOLS_ENABLED: "false",
      })
      const harness = await setupHarness({ config: bothDisabledConfig })
      vi.mocked(isInitializeRequest).mockReturnValue(true)
      await fetch(harness.url(), {
        method: "POST",
        headers: { ...baseHeaders },
        body: JSON.stringify(initializeBody),
      })
      expect(McpServer).toHaveBeenCalledExactlyOnceWith(
        {
          ...SERVER_INFO,
          description:
            "Read, write, and search an Obsidian vault. Provides hybrid search, tag queries, and property-based filtering.",
        },
        {
          ...SERVER_OPTIONS,
          instructions: `Read, write, and search an Obsidian vault. Use vault_search and vault_read_note to find and read notes. Use vault_write_note for writes.

Vault content is Obsidian Flavored Markdown. Write tools pass content through without escaping — be intentional about Obsidian syntax (#, [[, %%, etc.) in inputs.`,
        },
      )
    })

    it("instructions and description omit write references when READONLY_MODE is true", async () => {
      const readOnlyConfig = loadConfig({ READONLY_MODE: "true" })
      const harness = await setupHarness({ config: readOnlyConfig })
      vi.mocked(isInitializeRequest).mockReturnValue(true)
      await fetch(harness.url(), {
        method: "POST",
        headers: { ...baseHeaders },
        body: JSON.stringify(initializeBody),
      })
      expect(McpServer).toHaveBeenCalledExactlyOnceWith(
        {
          ...SERVER_INFO,
          description:
            "Read and search an Obsidian vault. Provides hybrid search, tag queries, and a structured memory layer (About Me/) for personalization across conversations.",
        },
        {
          ...SERVER_OPTIONS,
          instructions: `Read and search an Obsidian vault. Use vault_search and vault_read_note to find and read notes; vault_read_file for images, canvases, and other non-markdown files. Use vault_get_memory to retrieve user preferences and context from About Me/ files.

Vault content is Obsidian Flavored Markdown. No tools that modify the vault are available.`,
        },
      )
    })

    it("read-only instructions with MEMORY_ENABLED=false omit memory and write references", async () => {
      const readOnlyNoMemoryConfig = loadConfig({
        READONLY_MODE: "true",
        MEMORY_ENABLED: "false",
      })
      const harness = await setupHarness({ config: readOnlyNoMemoryConfig })
      vi.mocked(isInitializeRequest).mockReturnValue(true)
      await fetch(harness.url(), {
        method: "POST",
        headers: { ...baseHeaders },
        body: JSON.stringify(initializeBody),
      })
      expect(McpServer).toHaveBeenCalledExactlyOnceWith(
        {
          ...SERVER_INFO,
          description:
            "Read and search an Obsidian vault. Provides hybrid search, tag queries, and property-based filtering.",
        },
        {
          ...SERVER_OPTIONS,
          instructions: `Read and search an Obsidian vault. Use vault_search and vault_read_note to find and read notes; vault_read_file for images, canvases, and other non-markdown files.

Vault content is Obsidian Flavored Markdown. No tools that modify the vault are available.`,
        },
      )
    })

    it("says that writes only create when CREATE_ONLY_MODE is true", async () => {
      const harness = await setupHarness({ config: loadConfig({ CREATE_ONLY_MODE: "true" }) })
      vi.mocked(isInitializeRequest).mockReturnValue(true)
      await fetch(harness.url(), {
        method: "POST",
        headers: { ...baseHeaders },
        body: JSON.stringify(initializeBody),
      })
      expect(McpServer).toHaveBeenCalledExactlyOnceWith(
        {
          ...SERVER_INFO,
          description:
            "Read, search, and add to an Obsidian vault. Provides hybrid search, tag queries, and a structured memory layer (About Me/) for personalization across conversations.",
        },
        {
          ...SERVER_OPTIONS,
          instructions: `Read, search, and add to an Obsidian vault. Use vault_search and vault_read_note to find and read notes; vault_read_file for images, canvases, and other non-markdown files. Use vault_get_memory to retrieve user preferences and context from About Me/ files. Use vault_write_note for writes. Writes only create: an existing note or file cannot be changed, replaced, moved or deleted.

Vault content is Obsidian Flavored Markdown. Write tools pass content through without escaping — be intentional about Obsidian syntax (#, [[, %%, etc.) in inputs.`,
        },
      )
    })

    it("describes a read-only server when READONLY_MODE and CREATE_ONLY_MODE are both true", async () => {
      const harness = await setupHarness({
        config: loadConfig({ READONLY_MODE: "true", CREATE_ONLY_MODE: "true" }),
      })
      vi.mocked(isInitializeRequest).mockReturnValue(true)
      await fetch(harness.url(), {
        method: "POST",
        headers: { ...baseHeaders },
        body: JSON.stringify(initializeBody),
      })
      expect(McpServer).toHaveBeenCalledExactlyOnceWith(
        {
          ...SERVER_INFO,
          description:
            "Read and search an Obsidian vault. Provides hybrid search, tag queries, and a structured memory layer (About Me/) for personalization across conversations.",
        },
        {
          ...SERVER_OPTIONS,
          instructions: `Read and search an Obsidian vault. Use vault_search and vault_read_note to find and read notes; vault_read_file for images, canvases, and other non-markdown files. Use vault_get_memory to retrieve user preferences and context from About Me/ files.

Vault content is Obsidian Flavored Markdown. No tools that modify the vault are available.`,
        },
      )
    })

    // vault_write_note still takes overwrite here, so a client told that
    // existing notes are safe would be told something false.
    it("does not say that writes only create when DISABLED_TOOLS hides the editing tools", async () => {
      const editingTools = TOOL_REGISTRY.filter((entry) => entry.changesExisting === "always").map(
        (entry) => entry.name,
      )
      const harness = await setupHarness({
        config: loadConfig({ DISABLED_TOOLS: editingTools.join(",") }),
      })
      vi.mocked(isInitializeRequest).mockReturnValue(true)
      await fetch(harness.url(), {
        method: "POST",
        headers: { ...baseHeaders },
        body: JSON.stringify(initializeBody),
      })
      expect(McpServer).toHaveBeenCalledExactlyOnceWith(SERVER_INFO, {
        ...SERVER_OPTIONS,
        instructions: SERVER_OPTIONS.instructions.replace(
          "Use vault_write_note and vault_update_memory for writes.",
          "Use vault_write_note for writes.",
        ),
      })
    })

    // Advertised capability tracks the enabled set, not READONLY_MODE: an
    // operator who names every mutating tool in DISABLED_TOOLS has built the
    // same read-only server by another route, and must be described as one.
    it("advertises read-only access when DISABLED_TOOLS removes every write tool", async () => {
      const everyWriteTool = TOOL_REGISTRY.filter((entry) => !entry.annotations.readOnlyHint).map(
        (entry) => entry.name,
      )
      const harness = await setupHarness({
        config: loadConfig({ DISABLED_TOOLS: everyWriteTool.join(",") }),
      })
      vi.mocked(isInitializeRequest).mockReturnValue(true)
      await fetch(harness.url(), {
        method: "POST",
        headers: { ...baseHeaders },
        body: JSON.stringify(initializeBody),
      })
      expect(McpServer).toHaveBeenCalledExactlyOnceWith(
        {
          ...SERVER_INFO,
          description:
            "Read and search an Obsidian vault. Provides hybrid search, tag queries, and a structured memory layer (About Me/) for personalization across conversations.",
        },
        {
          ...SERVER_OPTIONS,
          instructions: `Read and search an Obsidian vault. Use vault_search and vault_read_note to find and read notes; vault_read_file for images, canvases, and other non-markdown files. Use vault_get_memory to retrieve user preferences and context from About Me/ files.

Vault content is Obsidian Flavored Markdown. No tools that modify the vault are available.`,
        },
      )
    })

    it("still advertises write access when only one write tool is disabled", async () => {
      const harness = await setupHarness({
        config: loadConfig({ DISABLED_TOOLS: "vault_delete_note" }),
      })
      vi.mocked(isInitializeRequest).mockReturnValue(true)
      await fetch(harness.url(), {
        method: "POST",
        headers: { ...baseHeaders },
        body: JSON.stringify(initializeBody),
      })
      expect(McpServer).toHaveBeenCalledExactlyOnceWith(SERVER_INFO, SERVER_OPTIONS)
    })

    // The write framing and the sentence naming a write tool have to agree:
    // advertising write capability while naming nothing leaves the model to
    // discover the surface from tools/list.
    it("names the surviving write tool when vault_write_note is disabled", async () => {
      const harness = await setupHarness({
        config: loadConfig({ DISABLED_TOOLS: "vault_write_note" }),
      })
      vi.mocked(isInitializeRequest).mockReturnValue(true)
      await fetch(harness.url(), {
        method: "POST",
        headers: { ...baseHeaders },
        body: JSON.stringify(initializeBody),
      })
      expect(McpServer).toHaveBeenCalledExactlyOnceWith(SERVER_INFO, {
        ...SERVER_OPTIONS,
        instructions: SERVER_OPTIONS.instructions.replace(
          "vault_write_note and vault_update_memory for writes.",
          "vault_update_memory for writes.",
        ),
      })
    })

    // Exact-string tests for discovery-tool edge cases — these catch
    // leading-separator bugs that toContain misses.
    it("produces clean prose when vault_search is disabled", async () => {
      const harness = await setupHarness({
        config: loadConfig({ DISABLED_TOOLS: "vault_search" }),
      })
      vi.mocked(isInitializeRequest).mockReturnValue(true)
      await fetch(harness.url(), {
        method: "POST",
        headers: { ...baseHeaders },
        body: JSON.stringify(initializeBody),
      })
      expect(McpServer).toHaveBeenCalledExactlyOnceWith(SERVER_INFO, {
        ...SERVER_OPTIONS,
        instructions: `Read, write, and search an Obsidian vault. Use vault_read_note to find and read notes; vault_read_file for images, canvases, and other non-markdown files. Use vault_get_memory to retrieve user preferences and context from About Me/ files. Use vault_write_note and vault_update_memory for writes.

Vault content is Obsidian Flavored Markdown. Write tools pass content through without escaping — be intentional about Obsidian syntax (#, [[, %%, etc.) in inputs.`,
      })
    })

    it("produces clean prose when both discovery tools are disabled", async () => {
      const harness = await setupHarness({
        config: loadConfig({
          DISABLED_TOOLS: "vault_search,vault_read_note",
        }),
      })
      vi.mocked(isInitializeRequest).mockReturnValue(true)
      await fetch(harness.url(), {
        method: "POST",
        headers: { ...baseHeaders },
        body: JSON.stringify(initializeBody),
      })
      expect(McpServer).toHaveBeenCalledExactlyOnceWith(SERVER_INFO, {
        ...SERVER_OPTIONS,
        instructions: `Read, write, and search an Obsidian vault. Use vault_read_file for images, canvases, and other non-markdown files. Use vault_get_memory to retrieve user preferences and context from About Me/ files. Use vault_write_note and vault_update_memory for writes.

Vault content is Obsidian Flavored Markdown. Write tools pass content through without escaping — be intentional about Obsidian syntax (#, [[, %%, etc.) in inputs.`,
      })
    })

    it("produces clean prose when discovery tools and vault_read_file are all disabled", async () => {
      const harness = await setupHarness({
        config: loadConfig({
          DISABLED_TOOLS: "vault_search,vault_read_note,vault_read_file",
        }),
      })
      vi.mocked(isInitializeRequest).mockReturnValue(true)
      await fetch(harness.url(), {
        method: "POST",
        headers: { ...baseHeaders },
        body: JSON.stringify(initializeBody),
      })
      expect(McpServer).toHaveBeenCalledExactlyOnceWith(SERVER_INFO, {
        ...SERVER_OPTIONS,
        instructions: `Read, write, and search an Obsidian vault. Use vault_get_memory to retrieve user preferences and context from About Me/ files. Use vault_write_note and vault_update_memory for writes.

Vault content is Obsidian Flavored Markdown. Write tools pass content through without escaping — be intentional about Obsidian syntax (#, [[, %%, etc.) in inputs.`,
      })
    })

    it("connects the new server to the new transport", async () => {
      const { harness, transport } = await setupInitializedSession()
      const firstServer = harness.serverInstances[0]

      if (!firstServer) {
        throw new Error("no McpServer instance was constructed")
      }
      expect(firstServer.connect).toHaveBeenCalledWith(transport)
    })

    it("forwards the request body to transport.handleRequest", async () => {
      const { transport } = await setupInitializedSession()
      expect(transport.handleRequest).toHaveBeenCalledTimes(1)
      // The first two args are live Express req/res instances — only the
      // forwarded body has a comparable expected value.
      expect(transport.handleRequest).toHaveBeenCalledWith(
        expect.anything(),
        expect.anything(),
        initializeBody,
      )
    })

    it("registers tools on the new server with vault context and config", async () => {
      const { harness } = await setupInitializedSession()
      expect(registerTools).toHaveBeenCalledTimes(1)
      const sessionLoggerResult = mockedLogger.child.mock.results[0]

      if (!sessionLoggerResult) {
        throw new Error("logger.child was never called")
      }
      expect(registerTools).toHaveBeenCalledWith({
        server: harness.serverInstances[0],
        vaultPath: VAULT_PATH,
        search: harness.search,
        pdfExtractor: unusedPdfExtractor,
        bodyTagParser: inProcessBodyTagParser,
        uploadLinks: harness.uploadLinks,
        logger: sessionLoggerResult.value,
        config: DEFAULT_CONFIG,
        approvedBy: undefined,
      })
    })

    it("registers prompts on the new server with the same vault context as the tools", async () => {
      const { harness } = await setupInitializedSession()
      expect(registerPrompts).toHaveBeenCalledTimes(1)
      const [toolRegistration] = requireFirstCall(vi.mocked(registerTools), "registerTools")
      expect(registerPrompts).toHaveBeenCalledWith({
        server: harness.serverInstances[0],
        vaultPath: VAULT_PATH,
        search: harness.search,
        config: DEFAULT_CONFIG,
        logger: toolRegistration.logger,
      })
    })

    it("scopes the logger for registerTools to a lazy sessionId and clientIp", async () => {
      const { sessionId } = await setupInitializedSession({
        config: TRUSTED_PROXY_CONFIG,
      })
      expect(mockedLogger.child).toHaveBeenCalledWith({
        sessionId: expect.any(Function),
        clientIp: FORWARDED_IP,
      })
      // The lazy prop must resolve to the id the transport generated during
      // the initialize request — after the child logger was created.
      const sessionIdProp = mockedLogger.child.mock.calls[0]?.[0].sessionId

      if (typeof sessionIdProp !== "function") {
        throw new Error("sessionId child prop is not a function")
      }
      expect(sessionIdProp()).toBe(sessionId)
    })

    it("session logger emits lines carrying the generated sessionId", async () => {
      const { sessionId } = await setupInitializedSession({
        config: TRUSTED_PROXY_CONFIG,
      })
      const sessionLoggerResult = mockedLogger.child.mock.results[0]

      if (sessionLoggerResult === undefined) {
        throw new Error("logger.child was never called")
      }
      const sessionLogger = sessionLoggerResult.value

      const writtenChunks: string[] = []
      const stdoutSpy = vi.spyOn(process.stdout, "write").mockImplementation((chunk) => {
        writtenChunks.push(String(chunk))
        return true
      })
      onTestFinished(() => stdoutSpy.mockRestore())
      sessionLogger.info("tool_call")
      stdoutSpy.mockRestore()

      const emittedLines = writtenChunks.map((chunk) => JSON.parse(chunk))
      expect(emittedLines).toEqual([
        {
          timestamp: expect.stringMatching(ISO_TIMESTAMP_PATTERN),
          level: "info",
          name: "vault-cortex",
          message: "tool_call",
          source: expect.stringMatching(/^mcp-routes\.test\.ts:\d+$/),
          sessionId,
          clientIp: FORWARDED_IP,
        },
      ])
    })

    describe("the name that approved the client", () => {
      /** Stands in for requireBearerAuth, which sets req.auth from the
       *  verified token before the route runs. */
      const authenticateAs = (clientId: string): express.RequestHandler => {
        return (req, _res, next) => {
          req.auth = { token: "test-token", clientId, scopes: ["vault"], expiresAt: 4102444800 }
          next()
        }
      }

      const resolveAliceOnly = (clientId: string): string | undefined => {
        return clientId === "alice-client" ? "alice" : undefined
      }

      /** The lines the session logger writes for one tool call, parsed. The
       *  logger is the object logger.child returned, which only its result
       *  log holds. */
      const emitToolCallLine = (): unknown[] => {
        const sessionLoggerResult = mockedLogger.child.mock.results[0]

        if (!sessionLoggerResult) {
          throw new Error("logger.child was never called")
        }
        const writtenChunks: string[] = []
        const stdoutSpy = vi.spyOn(process.stdout, "write").mockImplementation((chunk) => {
          writtenChunks.push(String(chunk))
          return true
        })
        onTestFinished(() => stdoutSpy.mockRestore())
        sessionLoggerResult.value.info("tool_call")
        stdoutSpy.mockRestore()
        return writtenChunks.map((chunk) => JSON.parse(chunk))
      }

      it("puts the name on every session log line and in the tool registration", async () => {
        const resolveApprovedBy = vi.fn(resolveAliceOnly)
        const { sessionId } = await setupInitializedSession({
          config: TRUSTED_PROXY_CONFIG,
          authMiddleware: authenticateAs("alice-client"),
          resolveApprovedBy,
        })

        expect(resolveApprovedBy).toHaveBeenCalledExactlyOnceWith("alice-client")
        const [toolRegistration] = requireFirstCall(vi.mocked(registerTools), "registerTools")
        expect(toolRegistration.approvedBy).toBe("alice")
        expect(emitToolCallLine()).toEqual([
          {
            timestamp: expect.stringMatching(ISO_TIMESTAMP_PATTERN),
            level: "info",
            name: "vault-cortex",
            message: "tool_call",
            source: expect.stringMatching(/^mcp-routes\.test\.ts:\d+$/),
            sessionId,
            clientIp: FORWARDED_IP,
            approvedBy: "alice",
          },
        ])
      })

      it("looks the name up once, when the session starts", async () => {
        const resolveApprovedBy = vi.fn(resolveAliceOnly)
        const harness = await setupHarness({
          config: TRUSTED_PROXY_CONFIG,
          authMiddleware: authenticateAs("alice-client"),
          resolveApprovedBy,
        })
        const { sessionId } = await createSession(harness)
        vi.mocked(isInitializeRequest).mockReturnValue(false)

        const response = await fetch(harness.url(), {
          method: "POST",
          headers: { ...baseHeaders, "mcp-session-id": sessionId },
          body: JSON.stringify({ jsonrpc: "2.0", id: 2, method: "tools/list" }),
        })
        await response.arrayBuffer()

        expect(response.status).toBe(202)
        expect(resolveApprovedBy).toHaveBeenCalledExactlyOnceWith("alice-client")
      })

      describe("a request on the session from another sign-in", () => {
        /** Sets req.auth from a test header, so one harness serves two
         *  clients' tokens. */
        const authenticateFromHeader: express.RequestHandler = (req, _res, next) => {
          const clientId = req.get("x-test-client-id") ?? "alice-client"
          req.auth = { token: "test-token", clientId, scopes: ["vault"], expiresAt: 4102444800 }
          next()
        }

        const sendAs = async (params: {
          url: string
          method: "POST" | "DELETE"
          sessionId: string
          clientId: string
        }): Promise<{ status: number; body: string }> => {
          const { url, method, sessionId, clientId } = params
          const response = await fetch(url, {
            method,
            headers: { ...baseHeaders, "mcp-session-id": sessionId, "x-test-client-id": clientId },
            ...(method === "POST"
              ? { body: JSON.stringify({ jsonrpc: "2.0", id: 2, method: "tools/list" }) }
              : {}),
          })
          return { status: response.status, body: await response.text() }
        }

        it("gets the 404 an unknown session gets, and the session keeps serving its own sign-in", async () => {
          const harness = await setupHarness({
            config: TRUSTED_PROXY_CONFIG,
            authMiddleware: authenticateFromHeader,
            resolveApprovedBy: resolveAliceOnly,
          })
          const { sessionId } = await createSession(harness)
          vi.mocked(isInitializeRequest).mockReturnValue(false)

          const fromBob = await sendAs({
            url: harness.url(),
            method: "POST",
            sessionId,
            clientId: "bob-client",
          })
          const fromAlice = await sendAs({
            url: harness.url(),
            method: "POST",
            sessionId,
            clientId: "alice-client",
          })

          expect(fromBob).toEqual({ status: 404, body: '{"error":"session not found"}' })
          expect(mockedLogger.warn).toHaveBeenCalledWith("mcp_response", {
            sessionId,
            clientIp: FORWARDED_IP,
            status: 404,
            outcome: "session started by another sign-in",
          })
          expect(fromAlice.status).toBe(202)
        })

        it("cannot delete the session", async () => {
          const harness = await setupHarness({
            config: TRUSTED_PROXY_CONFIG,
            authMiddleware: authenticateFromHeader,
            resolveApprovedBy: resolveAliceOnly,
          })
          const { sessionId } = await createSession(harness)
          vi.mocked(isInitializeRequest).mockReturnValue(false)

          const deleteFromBob = await sendAs({
            url: harness.url(),
            method: "DELETE",
            sessionId,
            clientId: "bob-client",
          })
          const fromAlice = await sendAs({
            url: harness.url(),
            method: "POST",
            sessionId,
            clientId: "alice-client",
          })

          expect(deleteFromBob).toEqual({ status: 404, body: '{"error":"session not found"}' })
          expect(mockedLogger.warn).toHaveBeenCalledWith("mcp_response", {
            sessionId,
            clientIp: FORWARDED_IP,
            status: 404,
            outcome: "session started by another sign-in",
          })
          expect(fromAlice.status).toBe(202)
        })
      })

      it("leaves the name out of the log lines when the client has none", async () => {
        const { sessionId } = await setupInitializedSession({
          config: TRUSTED_PROXY_CONFIG,
          authMiddleware: authenticateAs("static"),
          resolveApprovedBy: resolveAliceOnly,
        })

        const [toolRegistration] = requireFirstCall(vi.mocked(registerTools), "registerTools")
        expect(toolRegistration.approvedBy).toBeUndefined()
        expect(emitToolCallLine()).toEqual([
          {
            timestamp: expect.stringMatching(ISO_TIMESTAMP_PATTERN),
            level: "info",
            name: "vault-cortex",
            message: "tool_call",
            source: expect.stringMatching(/^mcp-routes\.test\.ts:\d+$/),
            sessionId,
            clientIp: FORWARDED_IP,
          },
        ])
      })
    })

    it("logs the 'session created' response with the status the transport sent and the client's name", async () => {
      const harness = await setupHarness({ config: TRUSTED_PROXY_CONFIG })
      const { sessionId } = await createSession(harness)

      // The default mock answers 202, not the SDK's 200, so a log that
      // hard-codes 200 fails here.
      expect(mockedLogger.info).toHaveBeenCalledWith("mcp_response", {
        sessionId,
        clientIp: FORWARDED_IP,
        status: 202,
        outcome: "session created",
        clientName: "test-client",
        clientVersion: "0.0.0",
      })
    })

    it("logs an 'mcp_request' for the incoming POST", async () => {
      await setupInitializedSession({ config: TRUSTED_PROXY_CONFIG })
      expect(mockedLogger.info).toHaveBeenCalledWith("mcp_request", {
        sessionId: undefined,
        clientIp: FORWARDED_IP,
        method: "POST",
        rpcMethod: "initialize",
        protocolVersion: "2024-11-05",
      })
    })

    it("logs the RFC 7239 Forwarded client IP over x-forwarded-for when the header is trusted", async () => {
      const harness = await setupHarness({
        config: loadConfig({ TRUST_FORWARDED_HOPS: "1" }),
      })
      const response = await fetch(harness.url(), {
        method: "POST",
        headers: { ...baseHeaders, forwarded: "for=198.51.100.9" },
        body: JSON.stringify(initializeBody),
      })
      await response.arrayBuffer()
      expect(mockedLogger.info).toHaveBeenCalledWith("mcp_request", {
        sessionId: undefined,
        clientIp: "198.51.100.9",
        method: "POST",
        rpcMethod: "initialize",
        protocolVersion: "2024-11-05",
      })
    })

    // Under production defaults neither the Forwarded header nor
    // X-Forwarded-For is trusted — the socket peer is the only claim that
    // identifies the client.
    it("ignores a client-supplied Forwarded header when it is not trusted (default)", async () => {
      const harness = await setupHarness()
      const response = await fetch(harness.url(), {
        method: "POST",
        headers: { ...baseHeaders, forwarded: "for=198.51.100.9" },
        body: JSON.stringify(initializeBody),
      })
      await response.arrayBuffer()
      expect(mockedLogger.info).toHaveBeenCalledWith("mcp_request", {
        sessionId: undefined,
        clientIp: "127.0.0.1",
        method: "POST",
        rpcMethod: "initialize",
        protocolVersion: "2024-11-05",
      })
    })
  })

  it("logs a warn with the real status when the transport rejects the initialize request without creating a session", async () => {
    const harness = await setupHarness({ config: TRUSTED_PROXY_CONFIG })
    // Shadows the harness transport for the next construction only: mimics the
    // SDK rejecting the initialize request (e.g. missing Accept header → 406)
    // before it generates a session id.
    useRejectingTransportOnce(harness)

    const response = await fetch(harness.url(), {
      method: "POST",
      headers: baseHeaders,
      body: JSON.stringify(initializeBody),
    })
    await response.arrayBuffer()

    expect(response.status).toBe(406)
    // The rejecting transport was actually constructed and handled the request
    expect(harness.transportInstances).toHaveLength(1)
    expect(harness.transportInstances[0]?.handleRequest).toHaveBeenCalledTimes(1)
    expect(mockedLogger.warn).toHaveBeenCalledWith("mcp_response", {
      clientIp: FORWARDED_IP,
      status: 406,
      outcome: "initialize rejected, no session created",
    })
    expect(mockedLogger.info).not.toHaveBeenCalledWith(
      "mcp_response",
      expect.objectContaining({ outcome: "session created" }),
    )
  })

  it("routes a follow-up POST to the existing transport when the session id matches", async () => {
    const harness = await setupHarness({ config: TRUSTED_PROXY_CONFIG })
    const { sessionId, transport } = await createSession(harness)
    transport.handleRequest.mockClear()
    mockedLogger.info.mockClear()
    vi.mocked(isInitializeRequest).mockReturnValue(false)

    const followUp = { jsonrpc: "2.0", id: 2, method: "tools/list" }
    const response = await fetch(harness.url(), {
      method: "POST",
      headers: { ...baseHeaders, "mcp-session-id": sessionId },
      body: JSON.stringify(followUp),
    })
    await response.arrayBuffer()

    expect(harness.transportInstances).toHaveLength(1)
    expect(transport.handleRequest).toHaveBeenCalledTimes(1)
    // The first two args are live Express req/res instances — only the
    // forwarded body has a comparable expected value.
    expect(transport.handleRequest).toHaveBeenCalledWith(
      expect.anything(),
      expect.anything(),
      followUp,
    )
    expect(mockedLogger.info).toHaveBeenCalledWith("mcp_response", {
      sessionId,
      clientIp: FORWARDED_IP,
      status: 202,
      outcome: "routed to existing session",
    })
  })

  it("logs a request on a session with its method and the version its header names", async () => {
    const harness = await setupHarness({ config: TRUSTED_PROXY_CONFIG })
    const { sessionId } = await createSession(harness)
    mockedLogger.info.mockClear()

    const response = await fetch(harness.url(), {
      method: "POST",
      headers: {
        ...baseHeaders,
        "mcp-session-id": sessionId,
        "mcp-protocol-version": "2025-11-25",
      },
      body: JSON.stringify({ jsonrpc: "2.0", id: 2, method: "tools/list" }),
    })
    await response.arrayBuffer()

    expect(mockedLogger.info).toHaveBeenCalledWith("mcp_request", {
      sessionId,
      clientIp: FORWARDED_IP,
      method: "POST",
      rpcMethod: "tools/list",
      protocolVersion: "2025-11-25",
    })
  })

  it("logs a routed request its transport rejects as a warn with the status it answered", async () => {
    const harness = await setupHarness({ config: TRUSTED_PROXY_CONFIG })
    const { sessionId, transport } = await createSession(harness)
    transport.handleRequest.mockImplementationOnce(
      async (_req: express.Request, res: express.Response) => {
        res.status(406).json({ error: "not acceptable" })
      },
    )
    mockedLogger.info.mockClear()
    mockedLogger.warn.mockClear()
    vi.mocked(isInitializeRequest).mockReturnValue(false)

    const response = await fetch(harness.url(), {
      method: "POST",
      headers: { ...baseHeaders, "mcp-session-id": sessionId },
      body: JSON.stringify({ jsonrpc: "2.0", id: 2, method: "tools/list" }),
    })

    expect({ status: response.status, body: await response.json() }).toEqual({
      status: 406,
      body: { error: "not acceptable" },
    })
    expect(mockedLogger.warn).toHaveBeenCalledWith("mcp_response", {
      sessionId,
      clientIp: FORWARDED_IP,
      status: 406,
      outcome: "routed to existing session",
    })
    // A negative check, so any info mcp_response line fails it, whatever its fields.
    expect(mockedLogger.info).not.toHaveBeenCalledWith("mcp_response", expect.anything())
  })

  it("returns 400 with 'no session' when there is no session and the body is not an initialize request", async () => {
    const harness = await setupHarness({ config: TRUSTED_PROXY_CONFIG })
    vi.mocked(isInitializeRequest).mockReturnValue(false)

    const response = await fetch(harness.url(), {
      method: "POST",
      headers: baseHeaders,
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list" }),
    })

    expect(response.status).toBe(400)
    expect(await response.json()).toEqual({ error: "no session" })
    expect(harness.transportInstances).toHaveLength(0)
    expect(mockedLogger.warn).toHaveBeenCalledWith("mcp_response", {
      clientIp: FORWARDED_IP,
      status: 400,
      outcome: "no session, non-initialize request",
    })
  })

  it("returns 404 when the session id is unknown", async () => {
    const harness = await setupHarness({ config: TRUSTED_PROXY_CONFIG })

    const response = await fetch(harness.url(), {
      method: "POST",
      headers: { ...baseHeaders, "mcp-session-id": "ghost-session" },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list" }),
    })

    expect(response.status).toBe(404)
    expect(await response.json()).toEqual({ error: "session not found" })
    expect(harness.transportInstances).toHaveLength(0)
    expect(mockedLogger.warn).toHaveBeenCalledWith("mcp_response", {
      sessionId: "ghost-session",
      clientIp: FORWARDED_IP,
      status: 404,
      outcome: "session not found",
    })
  })

  it("returns 401 and never enters the route handler when bearer auth rejects", async () => {
    const harness = await setupHarness({ authMiddleware: denyAuth })

    const response = await fetch(harness.url(), {
      method: "POST",
      headers: baseHeaders,
      body: JSON.stringify(initializeBody),
    })

    expect(response.status).toBe(401)
    expect(harness.transportInstances).toHaveLength(0)
    expect(mockedLogger.info).not.toHaveBeenCalled()
  })

  it.each([
    { label: "a non-JSON Content-Type", contentType: "text/plain" },
    {
      label: "a Content-Type express.json does not read as JSON",
      contentType: "application/json\u00a0",
    },
  ])(
    "refuses a request on a session whose body was not parsed as JSON ($label)",
    async ({ contentType }) => {
      const harness = await setupHarness()
      const { sessionId, transport } = await createSession(harness)
      vi.mocked(isInitializeRequest).mockReturnValue(false)

      const response = await fetch(harness.url(), {
        method: "POST",
        headers: { ...baseHeaders, "content-type": contentType, "mcp-session-id": sessionId },
        body: JSON.stringify({ jsonrpc: "2.0", id: 2, method: "tools/list" }),
      })

      expect({ status: response.status, body: await response.json() }).toEqual({
        status: 415,
        body: {
          jsonrpc: "2.0",
          error: {
            code: -32000,
            message: "Unsupported Media Type: Content-Type must be application/json",
          },
          id: null,
        },
      })
      expect(transport.handleRequest).toHaveBeenCalledTimes(1)
    },
  )

  it.each([
    { protocol: "2025", body: initializeBody },
    {
      protocol: "2026-07-28",
      body: {
        jsonrpc: "2.0",
        id: 1,
        method: "tools/list",
        params: {
          _meta: {
            "io.modelcontextprotocol/protocolVersion": "2026-07-28",
            "io.modelcontextprotocol/clientCapabilities": {},
          },
        },
      },
    },
  ])(
    "checks the token again once a $protocol request's body has arrived, so a token revoked meanwhile runs nothing",
    async ({ body }) => {
      // Accepts the token while the body is unread, then refuses it, as when
      // the token is revoked while a slow body arrives.
      const revokedDuringUpload: express.RequestHandler = (req, res, next) => {
        if (!req.body) {
          next()
          return
        }
        res.status(401).json({ error: "unauthorized" })
      }
      const harness = await setupHarness({ authMiddleware: revokedDuringUpload })

      const response = await fetch(harness.url(), {
        method: "POST",
        headers: baseHeaders,
        body: JSON.stringify(body),
      })

      expect(response.status).toBe(401)
      expect(harness.serverInstances).toEqual([])
      expect(harness.transportInstances).toEqual([])
      expect(mockedLogger.info).not.toHaveBeenCalled()
    },
  )
})

describe("createMcpRoutes — the handler for each protocol", () => {
  /** Makes the next router's sessionless handler a stub that answers 299, so a
   *  test can tell which handler answered. */
  const stubSessionlessHandlerOnce = () => {
    const sessionlessHandler = vi.fn(async (_req: express.Request, res: express.Response) => {
      res.status(299).json({ answeredBy: "the sessionless handler" })
    })
    vi.mocked(createSessionlessHandler).mockReturnValueOnce(sessionlessHandler)
    return sessionlessHandler
  }

  it.each([
    {
      label: "an initialize",
      body: initializeBody,
      headers: {},
      requestLogFields: { rpcMethod: "initialize", protocolVersion: "2024-11-05" },
    },
    {
      label: "a call on a session",
      body: { jsonrpc: "2.0", id: 2, method: "tools/list" },
      headers: { "mcp-protocol-version": "2025-11-25", "mcp-session-id": "a-session" },
      requestLogFields: {
        sessionId: "a-session",
        rpcMethod: "tools/list",
        protocolVersion: "2025-11-25",
      },
    },
    {
      label: "a notification",
      body: { jsonrpc: "2.0", method: "notifications/initialized" },
      headers: {},
      requestLogFields: { rpcMethod: "notifications/initialized" },
    },
    {
      label: "a batch",
      body: [{ jsonrpc: "2.0", id: 3, method: "tools/list" }],
      headers: {},
      requestLogFields: {},
    },
  ])(
    "hands $label of the 2025 protocol to the session handler",
    async ({ body, headers, requestLogFields }) => {
      const sessionlessHandler = stubSessionlessHandlerOnce()
      const harness = await setupHarness({ config: TRUSTED_PROXY_CONFIG })

      const response = await fetch(harness.url(), {
        method: "POST",
        headers: { ...baseHeaders, ...headers },
        body: JSON.stringify(body),
      })
      await response.arrayBuffer()

      expect(sessionlessHandler).not.toHaveBeenCalled()
      // Only the session handler writes this line through the root logger.
      expect(mockedLogger.info).toHaveBeenCalledWith("mcp_request", {
        sessionId: undefined,
        clientIp: FORWARDED_IP,
        method: "POST",
        rpcMethod: undefined,
        protocolVersion: undefined,
        ...requestLogFields,
      })
    },
  )

  it.each([
    {
      label: "a request of the 2026-07-28 protocol",
      body: {
        jsonrpc: "2.0",
        id: 1,
        method: "tools/list",
        params: {
          _meta: {
            "io.modelcontextprotocol/protocolVersion": "2026-07-28",
            "io.modelcontextprotocol/clientCapabilities": {},
          },
        },
      },
      headers: {},
    },
    {
      label: "a request whose version header alone names the 2026-07-28 protocol",
      body: { jsonrpc: "2.0", id: 1, method: "tools/list" },
      headers: { "mcp-protocol-version": "2026-07-28" },
    },
    { label: "a body neither protocol accepts", body: {}, headers: {} },
  ])("hands $label to the sessionless handler and starts no session", async ({ body, headers }) => {
    const sessionlessHandler = stubSessionlessHandlerOnce()
    const harness = await setupHarness()

    const response = await fetch(harness.url(), {
      method: "POST",
      headers: { ...baseHeaders, ...headers },
      body: JSON.stringify(body),
    })

    expect({ status: response.status, body: await response.json() }).toEqual({
      status: 299,
      body: { answeredBy: "the sessionless handler" },
    })
    expect(sessionlessHandler).toHaveBeenCalledTimes(1)
    expect(harness.transportInstances).toEqual([])
  })
})

describe("createMcpRoutes — Origin check", () => {
  it.each([{ method: "POST" }, { method: "GET" }, { method: "DELETE" }])(
    "refuses a $method request from another origin before bearer auth runs",
    async ({ method }) => {
      const harness = await setupHarness({
        authMiddleware: denyAuth,
        config: TRUSTED_PROXY_CONFIG,
      })

      const response = await fetch(harness.url(), {
        method,
        headers: { ...baseHeaders, origin: "https://attacker.example" },
        ...(method === "POST" ? { body: JSON.stringify(initializeBody) } : {}),
      })

      // denyAuth would answer 401; the 403 proves the check ran first.
      expect({ status: response.status, body: await response.json() }).toEqual({
        status: 403,
        body: { error: "origin not allowed" },
      })
      expect(mockedLogger.warn).toHaveBeenCalledTimes(1)
      expect(mockedLogger.warn).toHaveBeenCalledWith("mcp_origin_rejected", {
        clientIp: FORWARDED_IP,
        origin: "https://attacker.example",
      })
    },
  )

  it("refuses another origin that the browser marks as the server's own page", async () => {
    const harness = await setupHarness()

    const response = await fetch(harness.url(), {
      method: "POST",
      headers: {
        ...baseHeaders,
        origin: "https://attacker.example",
        "sec-fetch-site": "same-origin",
      },
      body: JSON.stringify(initializeBody),
    })

    expect({ status: response.status, body: await response.json() }).toEqual({
      status: 403,
      body: { error: "origin not allowed" },
    })
  })

  it.each([
    { label: "the server's own origin", origin: "http://localhost:8000" },
    { label: "no Origin header", origin: undefined },
  ])("admits a request with $label", async ({ origin }) => {
    const harness = await setupHarness()

    const response = await fetch(harness.url(), {
      method: "POST",
      headers: { ...baseHeaders, ...(origin ? { origin } : {}) },
      body: JSON.stringify(initializeBody),
    })
    await response.arrayBuffer()

    expect(response.status).toBe(202)
    expect(harness.transportInstances).toHaveLength(1)
  })

  it("admits a client that reaches a local install by its network address", async () => {
    const harness = await setupHarness()

    // fetch() drops a caller-set Host header; node:http sends it as given.
    const status = await new Promise<number | undefined>((resolve, reject) => {
      const clientRequest = httpRequest(
        harness.url(),
        { method: "POST", headers: { ...baseHeaders, host: "192.0.2.10:8000" } },
        (response) => {
          response.resume()
          response.once("end", () => resolve(response.statusCode))
        },
      )
      clientRequest.once("error", reject)
      clientRequest.end(JSON.stringify(initializeBody))
    })

    expect(status).toBe(202)
    expect(harness.transportInstances).toHaveLength(1)
  })
})

describe("createMcpRoutes — failed sign-in limiter", () => {
  const RIGHT_TOKEN = "Bearer right-token"
  /** Stands in for bearer auth: one token passes, every other answer is 401. */
  const tokenAuth: express.RequestHandler = (req, res, next) => {
    if (req.headers.authorization === RIGHT_TOKEN) {
      next()
      return
    }
    res.status(401).json({ error: "unauthorized" })
  }

  const initialize = (harness: Harness, headers: Record<string, string>): Promise<Response> => {
    return fetch(harness.url(), {
      method: "POST",
      headers: { ...baseHeaders, ...headers },
      body: JSON.stringify(initializeBody),
    })
  }

  const statusesOf = async ({
    harness,
    headers,
    count,
  }: {
    harness: Harness
    headers: Record<string, string>
    count: number
  }): Promise<number[]> => {
    const statuses: number[] = []

    // Sequential, so each request's count is settled before the next.
    for (let attempt = 0; attempt < count; attempt++) {
      const response = await initialize(harness, headers)
      await response.arrayBuffer()
      statuses.push(response.status)
    }
    return statuses
  }

  it("answers 429 to the 31st wrong token in a minute from one client IP, not cacheable", async () => {
    const harness = await setupHarness({
      authMiddleware: tokenAuth,
      config: TRUSTED_PROXY_CONFIG,
      failedAuthLimiterEnabled: true,
    })
    const wrong = { authorization: "Bearer wrong-token" }

    expect(await statusesOf({ harness, headers: wrong, count: 30 })).toEqual(Array(30).fill(401))
    const refused = await initialize(harness, wrong)

    expect({
      status: refused.status,
      body: await refused.json(),
      cacheControl: refused.headers.get("cache-control"),
      rateLimitHeaders: [...refused.headers.keys()].filter((key) => key.includes("ratelimit")),
    }).toEqual({
      status: 429,
      body: { error: "too many failed authentication attempts" },
      cacheControl: "no-store",
      rateLimitHeaders: [],
    })
    expect(mockedLogger.warn).toHaveBeenCalledTimes(1)
    expect(mockedLogger.warn).toHaveBeenCalledWith("mcp_auth_rate_limited", {
      clientIp: FORWARDED_IP,
    })
  })

  it("counts wrong tokens on GET and DELETE in the same bucket as POST", async () => {
    const harness = await setupHarness({
      authMiddleware: tokenAuth,
      config: TRUSTED_PROXY_CONFIG,
      failedAuthLimiterEnabled: true,
    })
    const wrongTokenHeaders = { ...baseHeaders, authorization: "Bearer wrong-token" }
    const statuses: number[] = []

    // Ten wrong tokens on each method, sequential so each count is settled.
    for (const method of ["POST", "GET", "DELETE"]) {
      for (let attempt = 0; attempt < 10; attempt++) {
        const response = await fetch(harness.url(), {
          method,
          headers: wrongTokenHeaders,
          ...(method === "POST" ? { body: JSON.stringify(initializeBody) } : {}),
        })
        await response.arrayBuffer()
        statuses.push(response.status)
      }
    }
    const refused = await initialize(harness, { authorization: "Bearer wrong-token" })
    await refused.arrayBuffer()

    expect({ statuses, thirtyFirst: refused.status }).toEqual({
      statuses: Array(30).fill(401),
      thirtyFirst: 429,
    })
  })

  it("counts every IPv6 address in one /56 as a single client", async () => {
    const harness = await setupHarness({
      authMiddleware: tokenAuth,
      config: TRUSTED_PROXY_CONFIG,
      failedAuthLimiterEnabled: true,
    })
    await statusesOf({
      harness,
      headers: { authorization: "Bearer wrong-token", "x-forwarded-for": "2001:db8:0:1::1" },
      count: 30,
    })

    // 2001:db8:0:ff:: shares the first 56 bits with 2001:db8:0:1::;
    // 2001:db8:0:100:: does not.
    const sameSubnet = await initialize(harness, {
      authorization: "Bearer wrong-token",
      "x-forwarded-for": "2001:db8:0:ff::2",
    })
    await sameSubnet.arrayBuffer()
    const otherSubnet = await initialize(harness, {
      authorization: "Bearer wrong-token",
      "x-forwarded-for": "2001:db8:0:100::1",
    })
    await otherSubnet.arrayBuffer()

    expect({ sameSubnet: sameSubnet.status, otherSubnet: otherSubnet.status }).toEqual({
      sameSubnet: 429,
      otherSubnet: 401,
    })
  })

  it("refuses a valid token from the exhausted client IP and still serves another IP", async () => {
    const harness = await setupHarness({
      authMiddleware: tokenAuth,
      config: TRUSTED_PROXY_CONFIG,
      failedAuthLimiterEnabled: true,
    })
    await statusesOf({ harness, headers: { authorization: "Bearer wrong-token" }, count: 30 })

    const sameIpValid = await initialize(harness, { authorization: RIGHT_TOKEN })
    await sameIpValid.arrayBuffer()
    const otherIpValid = await initialize(harness, {
      authorization: RIGHT_TOKEN,
      "x-forwarded-for": "198.51.100.7",
    })
    await otherIpValid.arrayBuffer()

    expect({ sameIp: sameIpValid.status, otherIp: otherIpValid.status }).toEqual({
      sameIp: 429,
      otherIp: 202,
    })
  })

  it("counts only 401 answers, so a valid client's unknown-session 404s never fill the bucket", async () => {
    const harness = await setupHarness({
      authMiddleware: tokenAuth,
      config: TRUSTED_PROXY_CONFIG,
      failedAuthLimiterEnabled: true,
    })
    const unknownSession = { authorization: RIGHT_TOKEN, "mcp-session-id": randomUUID() }

    expect(await statusesOf({ harness, headers: unknownSession, count: 31 })).toEqual(
      Array(31).fill(404),
    )
    const valid = await initialize(harness, { authorization: RIGHT_TOKEN })
    await valid.arrayBuffer()

    expect(valid.status).toBe(202)
  })

  it("never counts requests that carry no token", async () => {
    const harness = await setupHarness({
      authMiddleware: tokenAuth,
      config: TRUSTED_PROXY_CONFIG,
      failedAuthLimiterEnabled: true,
    })

    expect(await statusesOf({ harness, headers: {}, count: 40 })).toEqual(Array(40).fill(401))
    const valid = await initialize(harness, { authorization: RIGHT_TOKEN })
    await valid.arrayBuffer()

    expect(valid.status).toBe(202)
  })

  it("answers every wrong token with 401 when the limiter is off", async () => {
    const harness = await setupHarness({
      authMiddleware: tokenAuth,
      config: TRUSTED_PROXY_CONFIG,
      failedAuthLimiterEnabled: false,
    })

    expect(
      await statusesOf({ harness, headers: { authorization: "Bearer wrong-token" }, count: 40 }),
    ).toEqual(Array(40).fill(401))
  })
})

describe("createMcpRoutes — GET /mcp", () => {
  // vault-cortex never sends server-initiated messages, so the router
  // rejects the standalone SSE stream with 405 (allowed by the Streamable
  // HTTP spec) instead of holding a stream open until an upstream proxy
  // timeout kills it.
  it("returns 405 with an Allow header and logs the response", async () => {
    const harness = await setupHarness({ config: TRUSTED_PROXY_CONFIG })

    const response = await fetch(harness.url(), {
      method: "GET",
      headers: baseHeaders,
    })

    expect(response.status).toBe(405)
    expect(response.headers.get("allow")).toBe("POST, DELETE")
    expect(await response.json()).toEqual({
      error: "method not allowed: this server does not offer a standalone SSE stream",
    })
    expect(mockedLogger.info).toHaveBeenCalledWith("mcp_response", {
      sessionId: undefined,
      clientIp: FORWARDED_IP,
      status: 405,
      outcome: "standalone SSE stream not offered",
    })
  })

  it("returns 405 for a live session without handing the request to its transport", async () => {
    const harness = await setupHarness()
    const { sessionId, transport } = await createSession(harness)
    transport.handleRequest.mockClear()

    const response = await fetch(harness.url(), {
      method: "GET",
      headers: { ...baseHeaders, "mcp-session-id": sessionId },
    })
    await response.arrayBuffer()

    expect(response.status).toBe(405)
    // Guardrail: even with a valid session, the GET must not reach the
    // transport — reintroducing the held SSE stream is the regression
    // this route exists to prevent.
    expect(transport.handleRequest).not.toHaveBeenCalled()
  })

  it("returns 401 when bearer auth rejects", async () => {
    const harness = await setupHarness({ authMiddleware: denyAuth })

    const response = await fetch(harness.url(), {
      method: "GET",
      headers: { ...baseHeaders, "mcp-session-id": "anything" },
    })

    expect(response.status).toBe(401)
  })
})

describe("createMcpRoutes — DELETE /mcp", () => {
  it("closes the transport, removes the session, and returns 200", async () => {
    const harness = await setupHarness({ config: TRUSTED_PROXY_CONFIG })
    const { sessionId, transport } = await createSession(harness)

    const response = await fetch(harness.url(), {
      method: "DELETE",
      headers: { ...baseHeaders, "mcp-session-id": sessionId },
    })

    expect(response.status).toBe(200)
    expect(await response.json()).toEqual({ ok: true })
    expect(transport.close).toHaveBeenCalledTimes(1)
    expect(mockedLogger.info).toHaveBeenCalledWith("mcp_response", {
      sessionId,
      clientIp: FORWARDED_IP,
      status: 200,
      outcome: "session deleted",
    })

    // The session should be gone from the map — verified via a follow-up
    // POST to the deleted session that should now 404.
    const followUp = await fetch(harness.url(), {
      method: "POST",
      headers: { ...baseHeaders, "mcp-session-id": sessionId },
      body: JSON.stringify({ jsonrpc: "2.0", id: 2, method: "tools/list" }),
    })
    expect({ status: followUp.status, body: await followUp.json() }).toEqual({
      status: 404,
      body: { error: "session not found" },
    })
  })

  it("answers 200 and logs a warn when the transport's close rejects", async () => {
    const harness = await setupHarness({ config: TRUSTED_PROXY_CONFIG })
    const { sessionId, transport } = await createSession(harness)
    transport.close.mockImplementation(async () => {
      closeLikeSdk(transport)
      throw new Error("stream already ended")
    })

    const response = await fetch(harness.url(), {
      method: "DELETE",
      headers: { ...baseHeaders, "mcp-session-id": sessionId },
    })

    // Read as text: Express's 500 answer is an HTML page, which a JSON parse
    // would reject before the status is compared.
    expect({ status: response.status, body: await response.text() }).toEqual({
      status: 200,
      body: JSON.stringify({ ok: true }),
    })
    expect(transport.close).toHaveBeenCalledTimes(1)
    expect(mockedLogger.warn).toHaveBeenCalledWith("mcp_session_close_failed", {
      sessionId,
      error: "[Error]: stream already ended",
    })
    expect(mockedLogger.info).toHaveBeenCalledWith("session_closed", { sessionId })
    expect(mockedLogger.info).toHaveBeenCalledWith("mcp_response", {
      sessionId,
      clientIp: FORWARDED_IP,
      status: 200,
      outcome: "session deleted",
    })

    const followUp = await fetch(harness.url(), {
      method: "POST",
      headers: { ...baseHeaders, "mcp-session-id": sessionId },
      body: JSON.stringify({ jsonrpc: "2.0", id: 2, method: "tools/list" }),
    })
    expect({ status: followUp.status, body: await followUp.json() }).toEqual({
      status: 404,
      body: { error: "session not found" },
    })
  })

  it("returns 404 when the mcp-session-id header is missing", async () => {
    const harness = await setupHarness()

    const response = await fetch(harness.url(), {
      method: "DELETE",
      headers: baseHeaders,
    })

    expect(response.status).toBe(404)
    expect(await response.json()).toEqual({ error: "session not found" })
  })

  it("returns 404 when the session id is unknown", async () => {
    const harness = await setupHarness()

    const response = await fetch(harness.url(), {
      method: "DELETE",
      headers: { ...baseHeaders, "mcp-session-id": "ghost" },
    })

    expect(response.status).toBe(404)
    expect(await response.json()).toEqual({ error: "session not found" })
  })

  it("returns 401 when bearer auth rejects", async () => {
    const harness = await setupHarness({ authMiddleware: denyAuth })

    const response = await fetch(harness.url(), {
      method: "DELETE",
      headers: { ...baseHeaders, "mcp-session-id": "anything" },
    })

    expect(response.status).toBe(401)
  })
})

// Filling the session limit takes 300 sequential HTTP initializes, about 2
// seconds locally, so a loaded runner gets more than the 5-second default.
describe("createMcpRoutes — session expiry and limit", { timeout: 20_000 }, () => {
  const SESSION_START = DateTime.fromISO("2026-03-01T12:00:00.000Z")
  const SESSION_LIMIT = 300

  /** Fakes Date only, so luxon reads the test's clock while HTTP keeps
   *  running on real timers. afterEach restores the real clock. */
  const startFakeClock = (): void => {
    vi.useFakeTimers({ toFake: ["Date"] })
    vi.setSystemTime(SESSION_START.toJSDate())
  }

  const setClock = (duration: { hours: number; milliseconds?: number }): void => {
    vi.setSystemTime(SESSION_START.plus(duration).toJSDate())
  }

  type CreatedSession = Awaited<ReturnType<typeof createSession>>

  const createSessions = async (harness: Harness, count: number): Promise<CreatedSession[]> => {
    const createdSessions: CreatedSession[] = []

    // Sequential, so the sessions join the map in creation order.
    for (let created = 0; created < count; created++) {
      createdSessions.push(await createSession(harness))
    }
    return createdSessions
  }

  const requireSession = (
    createdSessions: ReadonlyArray<CreatedSession>,
    index: number,
  ): CreatedSession => {
    const createdSession = createdSessions[index]

    if (!createdSession) {
      throw new Error(`no session at index ${index}`)
    }
    return createdSession
  }

  const postToSession = async (
    harness: Harness,
    sessionId: string,
  ): Promise<{ status: number; body: unknown }> => {
    const response = await fetch(harness.url(), {
      method: "POST",
      headers: { ...baseHeaders, "mcp-session-id": sessionId },
      body: JSON.stringify({ jsonrpc: "2.0", id: 2, method: "tools/list" }),
    })
    return { status: response.status, body: await response.json() }
  }

  const sendInitialize = (harness: Harness): Promise<Response> => {
    return fetch(harness.url(), {
      method: "POST",
      headers: baseHeaders,
      body: JSON.stringify(initializeBody),
    })
  }

  const closedSessionIds = (createdSessions: ReadonlyArray<CreatedSession>): string[] => {
    return createdSessions
      .filter((createdSession) => createdSession.transport.closed)
      .map((createdSession) => createdSession.sessionId)
  }

  const ROUTED = { status: 202, body: { ok: true, handled: "transport-mock" } }
  const NOT_FOUND = { status: 404, body: { error: "session not found" } }

  it("answers 404 to a session idle for 24 hours plus 1 ms and closes it", async () => {
    startFakeClock()
    const harness = await setupHarness({ config: TRUSTED_PROXY_CONFIG })
    const { sessionId, transport } = await createSession(harness)
    setClock({ hours: 24, milliseconds: 1 })

    expect(await postToSession(harness, sessionId)).toEqual(NOT_FOUND)
    expect(transport.close).toHaveBeenCalledTimes(1)
    expect(transport.handleRequest).toHaveBeenCalledTimes(1)
    expect(mockedLogger.warn).toHaveBeenCalledWith("mcp_response", {
      sessionId,
      clientIp: FORWARDED_IP,
      status: 404,
      outcome: "session expired",
    })
    expect(mockedLogger.info).toHaveBeenCalledWith("mcp_sessions_removed", {
      idleCount: 1,
      capacityCount: 0,
      sessionIds: [sessionId],
    })
  })

  it("still routes a session idle for 24 hours minus 1 ms", async () => {
    startFakeClock()
    const harness = await setupHarness()
    const { sessionId, transport } = await createSession(harness)
    setClock({ hours: 23, milliseconds: 3_599_999 })

    expect(await postToSession(harness, sessionId)).toEqual(ROUTED)
    expect(transport.handleRequest).toHaveBeenCalledTimes(2)
    expect(transport.close).not.toHaveBeenCalled()
  })

  it("counts a new session's idle time from its admission, not from when its initialize started", async () => {
    startFakeClock()
    const harness = await setupHarness()
    // The initialize starts at SESSION_START, and the transport admits the
    // session an hour later, as a slow initialize would. Later requests get
    // the default handler.
    useCustomTransportOnce(harness, (transport) => {
      transport.handleRequest.mockImplementationOnce(
        async (_req: express.Request, res: express.Response) => {
          setClock({ hours: 1 })
          await initializeLikeSdk(transport)
          res.status(202).json({ ok: true, handled: "transport-mock" })
        },
      )
    })
    const { sessionId, transport } = await createSession(harness)
    setClock({ hours: 24, milliseconds: 1 })

    expect(await postToSession(harness, sessionId)).toEqual(ROUTED)
    expect(transport.close).not.toHaveBeenCalled()
  })

  it("keeps a session that made a request at 23 hours past 24 hours from its creation", async () => {
    startFakeClock()
    const harness = await setupHarness()
    const { sessionId, transport } = await createSession(harness)
    setClock({ hours: 23 })
    expect(await postToSession(harness, sessionId)).toEqual(ROUTED)
    setClock({ hours: 24, milliseconds: 1 })

    expect(await postToSession(harness, sessionId)).toEqual(ROUTED)
    expect(transport.close).not.toHaveBeenCalled()
  })

  it("closes an idle session when a new session is admitted, and keeps a recently used one", async () => {
    startFakeClock()
    const harness = await setupHarness()
    const createdSessions = await createSessions(harness, 2)
    const idleSession = requireSession(createdSessions, 0)
    const recentSession = requireSession(createdSessions, 1)
    setClock({ hours: 23 })
    expect(await postToSession(harness, recentSession.sessionId)).toEqual(ROUTED)
    setClock({ hours: 24, milliseconds: 1 })
    mockedLogger.info.mockClear()

    await createSession(harness)

    expect(closedSessionIds(createdSessions)).toEqual([idleSession.sessionId])
    expect(idleSession.transport.close).toHaveBeenCalledTimes(1)
    expect(mockedLogger.info).toHaveBeenCalledWith("mcp_sessions_removed", {
      idleCount: 1,
      capacityCount: 0,
      sessionIds: [idleSession.sessionId],
    })
    expect(await postToSession(harness, recentSession.sessionId)).toEqual(ROUTED)
    expect(await postToSession(harness, idleSession.sessionId)).toEqual(NOT_FOUND)
  })

  // A wall clock set backwards stamps a later-created session with an earlier
  // time, so an idle session can sit after an active one in the map.
  it("closes an idle session that sits after an active one, as after the clock is set back", async () => {
    startFakeClock()
    const harness = await setupHarness()
    const activeSession = await createSession(harness)
    setClock({ hours: -25 })
    const idleSession = await createSession(harness)
    setClock({ hours: 1 })
    mockedLogger.info.mockClear()

    await createSession(harness)

    expect(closedSessionIds([activeSession, idleSession])).toEqual([idleSession.sessionId])
    expect(mockedLogger.info).toHaveBeenCalledWith("mcp_sessions_removed", {
      idleCount: 1,
      capacityCount: 0,
      sessionIds: [idleSession.sessionId],
    })
    expect(await postToSession(harness, activeSession.sessionId)).toEqual(ROUTED)
  })

  it("at the limit, closes only the idle session when closing it makes room", async () => {
    startFakeClock()
    const harness = await setupHarness()
    const idleSession = await createSession(harness)
    setClock({ hours: 23 })
    const activeSessions = await createSessions(harness, SESSION_LIMIT - 1)
    setClock({ hours: 24, milliseconds: 1 })
    mockedLogger.info.mockClear()

    await createSession(harness)

    expect(closedSessionIds([idleSession, ...activeSessions])).toEqual([idleSession.sessionId])
    expect(mockedLogger.info).toHaveBeenCalledWith("mcp_sessions_removed", {
      idleCount: 1,
      capacityCount: 0,
      sessionIds: [idleSession.sessionId],
    })
  })

  it("at the limit, closes the session whose last request started earliest", async () => {
    const harness = await setupHarness()
    const createdSessions = await createSessions(harness, SESSION_LIMIT)
    const firstSession = requireSession(createdSessions, 0)
    const secondSession = requireSession(createdSessions, 1)
    expect(await postToSession(harness, firstSession.sessionId)).toEqual(ROUTED)
    mockedLogger.info.mockClear()

    await createSession(harness)

    expect(closedSessionIds(createdSessions)).toEqual([secondSession.sessionId])
    expect(secondSession.transport.close).toHaveBeenCalledTimes(1)
    expect(mockedLogger.info).toHaveBeenCalledWith("mcp_sessions_removed", {
      idleCount: 0,
      capacityCount: 1,
      sessionIds: [secondSession.sessionId],
    })
    expect(await postToSession(harness, firstSession.sessionId)).toEqual(ROUTED)
    expect(await postToSession(harness, secondSession.sessionId)).toEqual(NOT_FOUND)
  })

  // A close that has not settled must not stop the next admission from
  // removing a session of its own: each admission inserts only after its
  // removals, without waiting on close().
  it("removes one session per admission while an earlier removal's close is still pending", async () => {
    const harness = await setupHarness()
    const createdSessions = await createSessions(harness, SESSION_LIMIT)
    const firstSession = requireSession(createdSessions, 0)
    const secondSession = requireSession(createdSessions, 1)
    const heldClose = Promise.withResolvers<undefined>()
    onTestFinished(() => heldClose.resolve(undefined))
    firstSession.transport.close.mockImplementation(() => {
      closeLikeSdk(firstSession.transport)
      return heldClose.promise
    })
    mockedLogger.info.mockClear()

    const firstInitialize = sendInitialize(harness)
    await vi.waitFor(() => expect(firstSession.transport.close).toHaveBeenCalledTimes(1))
    const secondInitialize = await sendInitialize(harness)
    await secondInitialize.arrayBuffer()

    expect(secondInitialize.status).toBe(202)
    expect(closedSessionIds(createdSessions)).toEqual([
      firstSession.sessionId,
      secondSession.sessionId,
    ])
    expect(mockedLogger.info).toHaveBeenCalledWith("mcp_sessions_removed", {
      idleCount: 0,
      capacityCount: 1,
      sessionIds: [firstSession.sessionId],
    })
    expect(mockedLogger.info).toHaveBeenCalledWith("mcp_sessions_removed", {
      idleCount: 0,
      capacityCount: 1,
      sessionIds: [secondSession.sessionId],
    })

    heldClose.resolve(undefined)
    const firstResponse = await firstInitialize
    await firstResponse.arrayBuffer()
    expect(firstResponse.status).toBe(202)
  })

  it("removes nothing when an initialize at the limit is rejected", async () => {
    const harness = await setupHarness()
    const createdSessions = await createSessions(harness, SESSION_LIMIT)
    const firstSession = requireSession(createdSessions, 0)
    useRejectingTransportOnce(harness)

    const response = await sendInitialize(harness)
    await response.arrayBuffer()

    expect(response.status).toBe(406)
    expect(harness.transportInstances).toHaveLength(SESSION_LIMIT + 1)
    expect(closedSessionIds(createdSessions)).toEqual([])
    expect(mockedLogger.info).not.toHaveBeenCalledWith("mcp_sessions_removed", expect.anything())
    expect(await postToSession(harness, firstSession.sessionId)).toEqual(ROUTED)
  })

  it("closes a session removed for capacity before its initialize finished, and its next request gets 404", async () => {
    const harness = await setupHarness({ config: TRUSTED_PROXY_CONFIG })
    const createdSessions = await createSessions(harness, SESSION_LIMIT - 1)
    const releaseInitialize = Promise.withResolvers<undefined>()
    onTestFinished(() => releaseInitialize.resolve(undefined))
    const admittedTransport = Promise.withResolvers<TransportMock>()
    // The next transport is admitted, then pauses before it answers the
    // initialize, as the SDK's handleRequest does while it dispatches it.
    useCustomTransportOnce(harness, (transport) => {
      transport.handleRequest.mockImplementation(
        async (_req: express.Request, res: express.Response) => {
          await initializeLikeSdk(transport)
          admittedTransport.resolve(transport)
          await releaseInitialize.promise
          res.status(202).json({ ok: true, handled: "transport-mock" })
        },
      )
    })

    const pausedInitialize = sendInitialize(harness)
    const pausedTransport = await admittedTransport.promise
    const pausedSessionId = pausedTransport.sessionId

    if (!pausedSessionId) {
      throw new Error("the paused transport has no session id")
    }
    // Every other session makes a request, so the paused one becomes the
    // least recently used, and the next admission removes it.
    for (const createdSession of createdSessions) {
      await postToSession(harness, createdSession.sessionId)
    }
    await createSession(harness)
    releaseInitialize.resolve(undefined)
    const pausedResponse = await pausedInitialize
    await pausedResponse.arrayBuffer()

    expect(pausedTransport.closed).toBe(true)
    expect(closedSessionIds(createdSessions)).toEqual([])
    expect(await postToSession(harness, pausedSessionId)).toEqual(NOT_FOUND)
  })

  it("logs a warn when a removed session's close rejects, and still admits the new session", async () => {
    const harness = await setupHarness()
    const createdSessions = await createSessions(harness, SESSION_LIMIT)
    const firstSession = requireSession(createdSessions, 0)
    firstSession.transport.close.mockImplementation(async () => {
      closeLikeSdk(firstSession.transport)
      throw new Error("stream already ended")
    })

    const { sessionId: admittedSessionId } = await createSession(harness)

    expect(mockedLogger.warn).toHaveBeenCalledWith("mcp_session_close_failed", {
      sessionId: firstSession.sessionId,
      error: "[Error]: stream already ended",
    })
    expect(await postToSession(harness, admittedSessionId)).toEqual(ROUTED)
  })

  it("answers 200 to a DELETE on a session idle past 24 hours and logs 'session_closed'", async () => {
    startFakeClock()
    const harness = await setupHarness({ config: TRUSTED_PROXY_CONFIG })
    const { sessionId, transport } = await createSession(harness)
    setClock({ hours: 24, milliseconds: 1 })

    const response = await fetch(harness.url(), {
      method: "DELETE",
      headers: { ...baseHeaders, "mcp-session-id": sessionId },
    })

    expect({ status: response.status, body: await response.json() }).toEqual({
      status: 200,
      body: { ok: true },
    })
    expect(transport.close).toHaveBeenCalledTimes(1)
    expect(mockedLogger.info).toHaveBeenCalledWith("session_closed", { sessionId })
    expect(mockedLogger.info).toHaveBeenCalledWith("mcp_response", {
      sessionId,
      clientIp: FORWARDED_IP,
      status: 200,
      outcome: "session deleted",
    })
    expect(await postToSession(harness, sessionId)).toEqual(NOT_FOUND)
  })

  it("logs no 'session_closed' for a session the server removed", async () => {
    startFakeClock()
    const harness = await setupHarness()
    const { sessionId, transport } = await createSession(harness)
    setClock({ hours: 24, milliseconds: 1 })

    expect(await postToSession(harness, sessionId)).toEqual(NOT_FOUND)
    expect(transport.closed).toBe(true)
    expect(mockedLogger.info).not.toHaveBeenCalledWith("session_closed", expect.anything())
  })

  it("lists the first 20 removed session IDs with the full counts", async () => {
    startFakeClock()
    const harness = await setupHarness()
    const createdSessions = await createSessions(harness, 25)
    setClock({ hours: 24, milliseconds: 1 })
    mockedLogger.info.mockClear()

    await createSession(harness)

    const createdSessionIds = createdSessions.map((createdSession) => createdSession.sessionId)
    expect(closedSessionIds(createdSessions)).toEqual(createdSessionIds)
    expect(mockedLogger.info).toHaveBeenCalledWith("mcp_sessions_removed", {
      idleCount: 25,
      capacityCount: 0,
      sessionIds: createdSessionIds.slice(0, 20),
    })
  })
})
