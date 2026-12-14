import { request as httpRequest } from "node:http"
import type { Server } from "node:http"
import express from "express"
import { McpServer } from "@modelcontextprotocol/server"
import { describe, expect, it, onTestFinished, vi } from "vitest"
import { createClientIpResolver } from "../../../client-ip.js"
import { recordingLogger } from "../../oauth/__tests__/helpers/recording-logger.js"
import type { LogCall } from "../../oauth/__tests__/helpers/recording-logger.js"
import type { CreateMcpServer } from "../mcp-server-factory.js"
import { createSessionlessHandler } from "../sessionless-handler.js"

// The SDK is real in this file, because the handler is mostly the SDK's
// callbacks and statuses put in order. Only the vault's tools are left out.

const PROTOCOL_VERSION = "2026-07-28"
const UUID_PATTERN = /^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$/

/** The address the proxy in front of the handler reports. The requests
 *  themselves come from 127.0.0.1. */
const FORWARDED_IP = "192.0.2.10"

/** The fields every log line of a request from alice's app carries, except its
 *  httpRequestId. */
const ALICE_LOG_FIELDS = {
  signInId: "alice-sign-in",
  clientName: "test-app",
  clientIp: FORWARDED_IP,
  approvedBy: "alice",
}

const MEMBER_NAMES: Readonly<Record<string, string>> = {
  "alice-sign-in": "alice",
  "bob-sign-in": "bob",
}

type HandlerHarness = {
  port: number
  logCalls: LogCall[]
  send: (params: {
    body: unknown
    headers?: Record<string, string>
    signInId?: string
  }) => Promise<Response>
}

/** A server with one tool, which answers with the member name it acts under. */
const createWhoAmIServer: CreateMcpServer = ({ logger, approvedBy }) => {
  const server = new McpServer({ name: "test-server", version: "1.0.0" })
  server.registerTool("who_am_i", {}, () => {
    logger.info("tool ran")
    return { content: [{ type: "text", text: approvedBy ?? "nobody" }] }
  })
  return server
}

const startHandler = async (
  createMcpServer: CreateMcpServer = createWhoAmIServer,
): Promise<HandlerHarness> => {
  const logCalls: LogCall[] = []
  recordingLogger(logCalls)

  const app = express()
  app.use(express.json())
  // Stands in for the token check, which names the sign-in in req.auth.
  app.use((req, _res, next) => {
    const signInId = req.headers["x-test-sign-in"]

    if (typeof signInId === "string") {
      req.auth = { token: "test-token", clientId: signInId, scopes: [] }
    }
    next()
  })
  app.post(
    "/mcp",
    createSessionlessHandler({
      createMcpServer,
      resolveApprovedBy: (signInId) => MEMBER_NAMES[signInId],
      resolveClientIp: createClientIpResolver({
        trustForwardedHops: 1,
        trustCdnClientIpHeader: false,
      }),
    }),
    (_req, res) => {
      res.json({ answeredBy: "the next handler" })
    },
  )

  const httpServer = await new Promise<Server>((resolveListening) => {
    const listener = app.listen(0, "127.0.0.1", () => resolveListening(listener))
  })
  onTestFinished(() => {
    return new Promise<void>((resolveClosed, reject) => {
      httpServer.close((closeError) => (closeError ? reject(closeError) : resolveClosed()))
    })
  })
  const address = httpServer.address()

  if (!address || typeof address === "string") {
    throw new Error("the test server is not listening on a TCP port")
  }
  const { port } = address

  return {
    port,
    logCalls,
    send: ({ body, headers = {}, signInId = "alice-sign-in" }) => {
      return fetch(`http://127.0.0.1:${port}/mcp`, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          accept: "application/json, text/event-stream",
          "x-test-sign-in": signInId,
          forwarded: `for=${FORWARDED_IP}`,
          ...headers,
        },
        body: JSON.stringify(body),
      })
    },
  }
}

const requestBody = ({
  method,
  params = {},
  protocolVersion = PROTOCOL_VERSION,
}: {
  method: string
  params?: Record<string, unknown>
  protocolVersion?: string
}) => ({
  jsonrpc: "2.0",
  id: 1,
  method,
  params: {
    ...params,
    _meta: {
      "io.modelcontextprotocol/protocolVersion": protocolVersion,
      "io.modelcontextprotocol/clientInfo": { name: "test-app", version: "3.2.1" },
      "io.modelcontextprotocol/clientCapabilities": {},
    },
  },
})

const WHO_AM_I_REQUEST = {
  body: requestBody({ method: "tools/call", params: { name: "who_am_i", arguments: {} } }),
  headers: {
    "mcp-protocol-version": PROTOCOL_VERSION,
    "mcp-method": "tools/call",
    "mcp-name": "who_am_i",
  },
}

/** The result in an answer streamed as one server-sent event. */
const readStreamedResult = async (response: Response): Promise<unknown> => {
  const eventText = await response.text()
  const { result } = JSON.parse(eventText.replace("event: message\ndata: ", ""))
  return result
}

const whoAmIResult = (memberName: string) => ({
  content: [{ type: "text", text: memberName }],
  resultType: "complete",
  _meta: {
    "io.modelcontextprotocol/serverInfo": { name: "test-server", version: "1.0.0" },
  },
})

describe("a request of the 2025 protocol", () => {
  it.each([
    {
      label: "an initialize",
      body: {
        jsonrpc: "2.0",
        id: 1,
        method: "initialize",
        params: {
          protocolVersion: "2025-11-25",
          capabilities: {},
          clientInfo: { name: "old-app", version: "1" },
        },
      },
      headers: {},
    },
    {
      label: "a call on a session",
      body: { jsonrpc: "2.0", id: 2, method: "tools/list" },
      headers: { "mcp-protocol-version": "2025-11-25", "mcp-session-id": "a-session" },
    },
    {
      label: "a notification",
      body: { jsonrpc: "2.0", method: "notifications/initialized" },
      headers: {},
    },
    {
      label: "a batch",
      body: [{ jsonrpc: "2.0", id: 3, method: "tools/list" }],
      headers: {},
    },
  ])("passes $label on to the next handler", async ({ body, headers }) => {
    const { send, logCalls } = await startHandler()

    const response = await send({ body, headers })

    expect(await response.json()).toEqual({ answeredBy: "the next handler" })
    expect(logCalls).toEqual([])
  })
})

describe("a request of the 2026-07-28 protocol", () => {
  it("is answered as an event stream, with no session ID even when it names one", async () => {
    const { send } = await startHandler()

    const response = await send({
      ...WHO_AM_I_REQUEST,
      headers: { ...WHO_AM_I_REQUEST.headers, "mcp-session-id": "an-old-session" },
    })

    expect({
      status: response.status,
      contentType: response.headers.get("content-type"),
      sessionId: response.headers.get("mcp-session-id"),
      result: await readStreamedResult(response),
    }).toEqual({
      status: 200,
      contentType: "text/event-stream",
      sessionId: null,
      result: whoAmIResult("alice"),
    })
  })

  it("logs its lines with one request ID, the sign-in, the app and the member", async () => {
    const { send, logCalls } = await startHandler()

    const response = await send(WHO_AM_I_REQUEST)
    await response.text()
    await vi.waitFor(() => expect(logCalls).toHaveLength(3))

    const httpRequestId = logCalls[0]?.data.httpRequestId
    expect(httpRequestId).toMatch(UUID_PATTERN)
    const requestFields = { httpRequestId, ...ALICE_LOG_FIELDS }
    expect(logCalls).toEqual([
      {
        level: "info",
        message: "mcp_request",
        data: {
          ...requestFields,
          method: "POST",
          rpcMethod: "tools/call",
          protocolVersion: PROTOCOL_VERSION,
          clientVersion: "3.2.1",
        },
      },
      { level: "info", message: "tool ran", data: requestFields },
      {
        level: "info",
        message: "mcp_response",
        data: { ...requestFields, status: 200, outcome: "answered without a session" },
      },
    ])
  })

  it("gets a request ID of its own, although clients repeat their JSON-RPC IDs", async () => {
    const { send, logCalls } = await startHandler()

    await (await send(WHO_AM_I_REQUEST)).text()
    await (await send(WHO_AM_I_REQUEST)).text()

    const requestIds = logCalls
      .filter((logCall) => logCall.message === "mcp_request")
      .map((logCall) => logCall.data.httpRequestId)
    expect(requestIds).toEqual([
      expect.stringMatching(UUID_PATTERN),
      expect.stringMatching(UUID_PATTERN),
    ])
    expect(new Set(requestIds).size).toBe(2)
  })

  it("acts under its own sign-in's member while another member's request runs", async () => {
    const aliceStarted = Promise.withResolvers<"started">()
    const bobAnswered = Promise.withResolvers<"answered">()
    // Alice's call waits until bob's is answered, so the two overlap. Each tool
    // reads the name when it answers, after the other request has begun.
    const { send } = await startHandler((serverParams) => {
      const server = new McpServer({ name: "test-server", version: "1.0.0" })
      server.registerTool("who_am_i", {}, async () => {
        if (serverParams.approvedBy === "alice") {
          aliceStarted.resolve("started")
          await bobAnswered.promise
        }
        return { content: [{ type: "text", text: serverParams.approvedBy ?? "nobody" }] }
      })
      return server
    })

    const alicePending = send(WHO_AM_I_REQUEST)
    await aliceStarted.promise
    const bobResult = await readStreamedResult(
      await send({ ...WHO_AM_I_REQUEST, signInId: "bob-sign-in" }),
    )
    bobAnswered.resolve("answered")
    const aliceResult = await readStreamedResult(await alicePending)

    expect(bobResult).toEqual(whoAmIResult("bob"))
    expect(aliceResult).toEqual(whoAmIResult("alice"))
  })
})

describe("a refused request", () => {
  /** The mcp_response line a refusal is logged with, checked to be the only
   *  line after mcp_request. */
  const readRefusalLog = (logCalls: ReadonlyArray<LogCall>): LogCall | undefined => {
    expect(logCalls.map((logCall) => logCall.message)).toEqual(["mcp_request", "mcp_response"])
    return logCalls.at(-1)
  }

  it("is logged as a warning with the SDK's reason when a header disagrees with the body", async () => {
    const { send, logCalls } = await startHandler()

    const response = await send({
      ...WHO_AM_I_REQUEST,
      headers: { ...WHO_AM_I_REQUEST.headers, "mcp-name": "another_tool" },
    })

    const disagreement =
      'the body carries params.name="who_am_i" but the Mcp-Name header names "another_tool"'
    const message = `Bad Request: the request headers and body disagree: ${disagreement}`
    expect({ status: response.status, body: await response.json() }).toEqual({
      status: 400,
      body: {
        jsonrpc: "2.0",
        id: 1,
        error: {
          code: -32020,
          message,
          data: { mismatch: { header: "another_tool", body: disagreement } },
        },
      },
    })
    expect(readRefusalLog(logCalls)).toEqual({
      level: "warn",
      message: "mcp_response",
      data: {
        ...ALICE_LOG_FIELDS,
        httpRequestId: logCalls[0]?.data.httpRequestId,
        status: 400,
        outcome: "answered without a session",
        reason: `Rejected inbound request (name-header-mismatch): ${message}`,
      },
    })
  })

  it("names the supported version to a client that asks for a newer one", async () => {
    const { send, logCalls } = await startHandler()

    const response = await send({
      body: requestBody({ method: "tools/list", protocolVersion: "2027-03-30" }),
      headers: { "mcp-protocol-version": "2027-03-30", "mcp-method": "tools/list" },
    })

    expect(response.status).toBe(400)
    expect(await response.json()).toEqual({
      jsonrpc: "2.0",
      id: 1,
      error: {
        code: -32022,
        message: "Unsupported protocol version: 2027-03-30",
        data: { supported: [PROTOCOL_VERSION], requested: "2027-03-30" },
      },
    })
    expect(readRefusalLog(logCalls)).toEqual({
      level: "warn",
      message: "mcp_response",
      data: {
        ...ALICE_LOG_FIELDS,
        httpRequestId: logCalls[0]?.data.httpRequestId,
        status: 400,
        outcome: "answered without a session",
        reason: "Unsupported protocol version: 2027-03-30",
      },
    })
  })

  it("is logged with its status alone when the SDK reports no reason", async () => {
    const { send, logCalls } = await startHandler()

    const response = await send({
      body: requestBody({ method: "resources/list" }),
      headers: { "mcp-protocol-version": PROTOCOL_VERSION, "mcp-method": "resources/list" },
    })
    await response.text()

    expect(response.status).toBe(404)
    expect(readRefusalLog(logCalls)).toEqual({
      level: "warn",
      message: "mcp_response",
      data: {
        ...ALICE_LOG_FIELDS,
        httpRequestId: logCalls[0]?.data.httpRequestId,
        status: 404,
        outcome: "answered without a session",
      },
    })
  })

  it("gets a 400 when its body is not a JSON-RPC message", async () => {
    const { send } = await startHandler()

    const response = await send({ body: {} })

    expect({ status: response.status, body: await response.json() }).toEqual({
      status: 400,
      body: {
        jsonrpc: "2.0",
        id: null,
        error: {
          code: -32600,
          message: "Bad Request: the request body is not a valid JSON-RPC message",
        },
      },
    })
  })
})

describe("a failure while a request is answered", () => {
  const INTERNAL_ERROR = { code: -32603, message: "Internal server error" }

  it("answers 500 without the reason and logs the error with its stack when the server cannot be built", async () => {
    const buildError = new Error("tool registration failed")
    buildError.stack = "the build error's stack"
    const { send, logCalls } = await startHandler(() => {
      throw buildError
    })

    const response = await send(WHO_AM_I_REQUEST)

    expect({ status: response.status, body: await response.json() }).toEqual({
      status: 500,
      body: { jsonrpc: "2.0", id: 1, error: INTERNAL_ERROR },
    })
    const requestFields = {
      ...ALICE_LOG_FIELDS,
      httpRequestId: logCalls[0]?.data.httpRequestId,
    }
    expect(logCalls.slice(1)).toEqual([
      {
        level: "error",
        message: "unhandled_error",
        data: {
          ...requestFields,
          error: "[Error]: tool registration failed",
          stack: "the build error's stack",
        },
      },
      {
        level: "warn",
        message: "mcp_response",
        data: {
          ...requestFields,
          status: 500,
          outcome: "answered without a session",
          reason: "tool registration failed",
        },
      },
    ])
  })

  it("answers 500 and logs the error when the request cannot be converted for the SDK", async () => {
    const { port, logCalls } = await startHandler()
    const payload = JSON.stringify(WHO_AM_I_REQUEST.body)

    // fetch refuses to send a malformed Host header.
    const answer = await new Promise<{ status: number | undefined; body: string }>(
      (resolveAnswer, reject) => {
        const clientRequest = httpRequest(
          {
            host: "127.0.0.1",
            port,
            path: "/mcp",
            method: "POST",
            headers: {
              ...WHO_AM_I_REQUEST.headers,
              host: "[",
              "content-type": "application/json",
              "content-length": Buffer.byteLength(payload),
            },
          },
          (response) => {
            const chunks: string[] = []
            response.on("data", (chunk) => chunks.push(String(chunk)))
            response.once("end", () => {
              resolveAnswer({ status: response.statusCode, body: chunks.join("") })
            })
          },
        )
        clientRequest.once("error", reject)
        clientRequest.end(payload)
      },
    )

    expect({ status: answer.status, body: JSON.parse(answer.body) }).toEqual({
      status: 500,
      body: { jsonrpc: "2.0", id: 1, error: INTERNAL_ERROR },
    })
    const requestFields = {
      httpRequestId: logCalls[0]?.data.httpRequestId,
      clientName: "test-app",
      clientIp: "127.0.0.1",
    }
    expect(logCalls.slice(1)).toEqual([
      {
        level: "error",
        message: "unhandled_error",
        data: {
          ...requestFields,
          error: "[TypeError]: Failed to parse URL from http://[/mcp",
          cause: "[TypeError]: Invalid URL",
          // The rest of the stack names files and lines of the SDK.
          stack: expect.stringMatching(/^TypeError: Failed to parse URL from http:\/\/\[\/mcp\n/),
        },
      },
      {
        level: "warn",
        message: "mcp_response",
        data: {
          ...requestFields,
          status: 500,
          outcome: "answered without a session",
          reason: "Failed to parse URL from http://[/mcp",
        },
      },
    ])
  })
})
