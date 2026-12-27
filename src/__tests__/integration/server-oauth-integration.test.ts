/** OAuth challenge, rotation, sweep, reuse, and scope behavior over real HTTP. */

import { describe, it, expect, onTestFinished, vi } from "vitest"
import { createHash, randomBytes } from "node:crypto"
import { request as httpRequest } from "node:http"
import { createServer } from "node:net"
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import Database from "better-sqlite3"
import { DateTime } from "luxon"
import { discoverAuthorizationServerMetadata } from "@modelcontextprotocol/client"
import { signJwt, verifyJwt } from "../../jwt.js"
import {
  startServer,
  freePort,
  readSecurityHeaders,
  EXPECTED_OWNER_PAGE_HEADERS,
  EXPECTED_SECURITY_HEADERS,
  createTestClient,
  callTool,
  textContent,
} from "./test-harness.js"
import type { TestProtocolVersion } from "./test-harness.js"
import { ISO_TIMESTAMP_PATTERN } from "../helpers/iso-timestamp-pattern.js"
import { UUID_PATTERN } from "../helpers/uuid-pattern.js"

// Each test boots its own server, which can take longer than Vitest's
// 5-second default on a loaded machine. Tests that boot twice set their own.
vi.setConfig({ testTimeout: 15_000 })

const REDIRECT_URI = "http://127.0.0.1/callback"
const TOKEN_A = "integration-token-before-rotation"
const TOKEN_B = "integration-token-after-rotation"

const base64Url = (buffer: Buffer): string =>
  buffer.toString("base64").replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "")

type RegisteredClient = { client_id: string; client_secret: string }
type IssuedTokens = { access_token: string; refresh_token: string; scope: string }

const isRegisteredClient = (value: unknown): value is RegisteredClient =>
  typeof value === "object" && value !== null && "client_id" in value && "client_secret" in value

const isIssuedTokens = (value: unknown): value is IssuedTokens =>
  typeof value === "object" &&
  value !== null &&
  "access_token" in value &&
  "refresh_token" in value &&
  "scope" in value

/** Every structured line the server logged with this message, without the
 *  fields every line carries. */
const loggedLines = ({
  stdout,
  message,
}: {
  stdout: string
  message: string
}): Record<string, unknown>[] => {
  return stdout
    .split("\n")
    .filter((line) => line.includes(`"message":"${message}"`))
    .map((line) => {
      const { timestamp: _timestamp, source: _source, ...fields } = JSON.parse(line)
      return fields
    })
}

type McpOpening = { headers: Record<string, string>; body: Record<string, unknown> }

/** The first request of a client on the 2025 protocol. */
const INITIALIZE_OPENING: McpOpening = {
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
const DISCOVER_OPENING: McpOpening = {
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

const sendMcpOpening = ({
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
const mcpResponseWithBearer = (port: number, bearer: string): Promise<Response> => {
  return sendMcpOpening({ port, bearer, opening: INITIALIZE_OPENING })
}

const mcpStatusWithBearer = async (port: number, bearer: string): Promise<number> => {
  const response = await mcpResponseWithBearer(port, bearer)
  return response.status
}

const registerClient = async (port: number): Promise<RegisteredClient> => {
  const response = await fetch(`http://127.0.0.1:${port}/register`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({
      client_name: "integration-test",
      redirect_uris: [REDIRECT_URI],
      grant_types: ["authorization_code", "refresh_token"],
      response_types: ["code"],
      token_endpoint_auth_method: "none",
    }),
  })

  if (response.status !== 201) throw new Error(`register: ${response.status}`)
  const registered: unknown = await response.json()

  if (!isRegisteredClient(registered)) throw new Error("malformed client")
  return registered
}

const buildAuthorizeUrl = ({
  port,
  client,
  challenge,
  scope,
}: {
  port: number
  client: RegisteredClient
  challenge: string
  scope: string
}): URL => {
  const authorizeUrl = new URL(`http://127.0.0.1:${port}/authorize`)
  authorizeUrl.search = new URLSearchParams({
    response_type: "code",
    client_id: client.client_id,
    redirect_uri: REDIRECT_URI,
    code_challenge: challenge,
    code_challenge_method: "S256",
    scope,
  }).toString()
  return authorizeUrl
}

/** Consent page → approve with the auth token → the address the browser is sent
 *  to, which carries the code. */
const approveConsent = async ({
  port,
  client,
  authToken,
  challenge,
  scope,
}: {
  port: number
  client: RegisteredClient
  authToken: string
  challenge: string
  scope: string
}): Promise<URL> => {
  const authorizeUrl = buildAuthorizeUrl({ port, client, challenge, scope })
  const consentHtml = await (await fetch(authorizeUrl)).text()
  const requestId = /name="request_id"\s+value="([^"]+)"/.exec(consentHtml)?.[1]

  if (!requestId) throw new Error("consent page carried no request_id")

  const decision = await fetch(`http://127.0.0.1:${port}/oauth/decide`, {
    method: "POST",
    headers: { "content-type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({
      request_id: requestId,
      token: authToken,
      action: "approve",
    }),
    redirect: "manual",
  })
  const location = decision.headers.get("location")

  if (!location) throw new Error(`consent did not redirect: ${decision.status}`)
  return new URL(location)
}

/** Consent page → approve with the auth token → PKCE code exchange. */
const authorize = async ({
  port,
  client,
  authToken,
  scope = "vault",
}: {
  port: number
  client: RegisteredClient
  authToken: string
  scope?: string
}): Promise<IssuedTokens> => {
  const verifier = base64Url(randomBytes(32))
  const challenge = base64Url(createHash("sha256").update(verifier).digest())
  const redirect = await approveConsent({ port, client, authToken, challenge, scope })
  const code = redirect.searchParams.get("code")

  if (!code) throw new Error("the consent redirect carried no code")

  const tokenResponse = await fetch(`http://127.0.0.1:${port}/token`, {
    method: "POST",
    headers: { "content-type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({
      grant_type: "authorization_code",
      code,
      code_verifier: verifier,
      client_id: client.client_id,
      client_secret: client.client_secret,
      redirect_uri: REDIRECT_URI,
    }),
  })

  if (tokenResponse.status !== 200) {
    throw new Error(`token exchange: ${tokenResponse.status}`)
  }
  const issued: unknown = await tokenResponse.json()

  if (!isIssuedTokens(issued)) throw new Error("malformed token response")
  return issued
}

const refresh = ({
  port,
  client,
  refreshToken,
  scope,
}: {
  port: number
  client: RegisteredClient
  refreshToken: string
  scope?: string
}): Promise<Response> => {
  const params = new URLSearchParams({
    grant_type: "refresh_token",
    refresh_token: refreshToken,
    client_id: client.client_id,
    client_secret: client.client_secret,
  })

  if (scope) params.set("scope", scope)
  return fetch(`http://127.0.0.1:${port}/token`, {
    method: "POST",
    headers: { "content-type": "application/x-www-form-urlencoded" },
    body: params,
  })
}

describe("JSON parser placement", () => {
  it.each([{ path: "/token" }, { path: "/revoke" }])(
    "answers a JSON body on $path like a form without its parameters",
    async ({ path }) => {
      const server = await startServer(await freePort(), { MCP_AUTH_TOKEN: TOKEN_A })
      onTestFinished(server.cleanup)
      const response = await fetch(`http://127.0.0.1:${server.port}${path}`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ client_id: "json-client", token: "json-token" }),
      })

      expect({ status: response.status, body: await response.json() }).toEqual({
        status: 400,
        body: {
          error: "invalid_request",
          error_description: "Invalid or missing parameter: client_id",
        },
      })
      await server.cleanup()
      expect(server.stdout()).not.toContain('"message":"unhandled_error"')
      expect(server.stderr()).not.toContain('"message":"unhandled_error"')
    },
  )

  it.each([
    { label: "health check", method: "GET", path: "/healthz", status: 200, body: { ok: true } },
    {
      label: "MCP event stream",
      method: "GET",
      path: "/mcp",
      status: 405,
      body: { error: "method not allowed: this server does not offer a standalone SSE stream" },
    },
    {
      label: "MCP session deletion",
      method: "DELETE",
      path: "/mcp",
      status: 404,
      body: { error: "session not found" },
    },
  ])("ignores malformed JSON on the $label route", async ({ method, path, status, body }) => {
    const server = await startServer(await freePort(), { MCP_AUTH_TOKEN: TOKEN_A })
    onTestFinished(server.cleanup)
    // fetch forbids GET bodies; node:http sends the request the server must ignore.
    const response = await new Promise<{ status: number | undefined; body: string }>(
      (resolveResponse, reject) => {
        const request = httpRequest(
          `http://127.0.0.1:${server.port}${path}`,
          {
            method,
            headers: {
              "content-type": "application/json",
              "content-length": "1",
              authorization: `Bearer ${TOKEN_A}`,
            },
          },
          (reply) => {
            const chunks: Buffer[] = []
            reply.on("data", (chunk: Buffer) => chunks.push(chunk))
            reply.on("error", reject)
            reply.on("end", () => {
              resolveResponse({
                status: reply.statusCode,
                body: Buffer.concat(chunks).toString("utf8"),
              })
            })
          },
        )
        request.on("error", reject)
        request.end("{")
      },
    )

    expect({ status: response.status, body: JSON.parse(response.body) }).toEqual({ status, body })
    await server.cleanup()
    expect(server.stdout()).not.toContain('"message":"request_body_rejected"')
    expect(server.stderr()).not.toContain('"message":"unhandled_error"')
  })

  it.each([
    { label: "authenticated MCP", path: "/mcp" },
    { label: "public registration", path: "/register" },
  ])("answers malformed $label JSON with 400", async ({ path }) => {
    const server = await startServer(await freePort(), { MCP_AUTH_TOKEN: TOKEN_A })
    onTestFinished(server.cleanup)
    const response = await fetch(`http://127.0.0.1:${server.port}${path}`, {
      method: "POST",
      headers: { "content-type": "application/json", authorization: `Bearer ${TOKEN_A}` },
      body: "{",
    })

    expect({ status: response.status, body: await response.json() }).toEqual({
      status: 400,
      body: { error: "invalid request body" },
    })
    await vi.waitFor(() => {
      expect(server.stdout()).toContain('"message":"request_body_rejected"')
    })
    await server.cleanup()
    const rejectionRecords = server
      .stdout()
      .trim()
      .split("\n")
      .map((line): Record<string, unknown> => JSON.parse(line))
      .filter((record) => record.message === "request_body_rejected")

    expect(rejectionRecords).toEqual([
      {
        timestamp: expect.stringMatching(ISO_TIMESTAMP_PATTERN),
        level: "warn",
        name: "vault-cortex",
        message: "request_body_rejected",
        source: expect.stringMatching(/^error-handler\.ts:\d+$/),
        clientIp: "127.0.0.1",
        method: "POST",
        path,
        type: "entity.parse.failed",
        status: 400,
      },
    ])
    expect(server.stderr()).not.toContain('"message":"unhandled_error"')
  })

  it.each([
    { label: "authenticated MCP", path: "/mcp", bytes: 6 * 1024 * 1024 },
    // One byte over the 8 KB registration cap, well under the 100 KB the
    // parser's default limit would accept.
    { label: "public registration", path: "/register", bytes: 8 * 1024 + 1 },
  ])("answers oversized $label JSON with 413", async ({ path, bytes }) => {
    const server = await startServer(await freePort(), { MCP_AUTH_TOKEN: TOKEN_A })
    onTestFinished(server.cleanup)
    const response = await fetch(`http://127.0.0.1:${server.port}${path}`, {
      method: "POST",
      headers: { "content-type": "application/json", authorization: `Bearer ${TOKEN_A}` },
      body: JSON.stringify({ body: "a".repeat(bytes) }),
    })

    expect({ status: response.status, body: await response.json() }).toEqual({
      status: 413,
      body: { error: "request body too large" },
    })
  })

  it.each([
    { label: "malformed", body: "{" },
    { label: "oversized", body: JSON.stringify({ body: "a".repeat(6 * 1024 * 1024) }) },
  ])("rejects tokenless $label MCP JSON before parsing or logging a request", async ({ body }) => {
    const server = await startServer(await freePort())
    onTestFinished(server.cleanup)
    const response = await fetch(`http://127.0.0.1:${server.port}/mcp`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body,
    })

    expect({ status: response.status, body: await response.json() }).toEqual({
      status: 401,
      body: {
        error: "invalid_token",
        error_description: "Missing Authorization header",
      },
    })
    await server.cleanup()
    expect(server.stderr()).not.toContain('"message":"unhandled_error"')
    expect(server.stdout()).not.toContain('"message":"mcp_request"')
    expect(server.stdout()).not.toContain('"message":"request_body_rejected"')
  })

  it("rejects malformed JSON consent as an invalid form without an unhandled error", async () => {
    const server = await startServer(await freePort())
    onTestFinished(server.cleanup)
    const response = await fetch(`http://127.0.0.1:${server.port}/oauth/decide`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: "{",
    })

    expect({
      status: response.status,
      cacheControl: response.headers.get("cache-control"),
      body: await response.text(),
    }).toEqual({
      status: 400,
      cacheControl: "no-store, no-transform",
      body: "Invalid form submission.",
    })
    await server.cleanup()
    expect(server.stderr()).not.toContain('"message":"unhandled_error"')
  })
})

// ── Consent page response headers ──────────────────────────────

describe("consent page response headers", () => {
  it.each([
    { label: "a link", method: "GET" },
    { label: "a posted form", method: "POST" },
  ])(
    "serves the consent page that $label opens with the security headers, not cacheable and without X-Powered-By",
    async ({ method }) => {
      const port = await freePort()
      const server = await startServer(port, { MCP_AUTH_TOKEN: TOKEN_A })
      onTestFinished(() => server.cleanup())
      const client = await registerClient(port)
      const challenge = base64Url(createHash("sha256").update("header-check").digest())
      const authorizeUrl = buildAuthorizeUrl({ port, client, challenge, scope: "vault" })

      const response =
        method === "GET"
          ? await fetch(authorizeUrl)
          : await fetch(new URL("/authorize", authorizeUrl), {
              method,
              body: authorizeUrl.searchParams,
            })

      expect({
        status: response.status,
        heading: /<h1>([^<]*)<\/h1>/.exec(await response.text())?.[1],
        headers: readSecurityHeaders(response),
        cacheControl: response.headers.get("cache-control"),
      }).toEqual({
        status: 200,
        heading: "Authorize access",
        headers: EXPECTED_SECURITY_HEADERS,
        cacheControl: "no-store, no-transform",
      })
    },
  )

  // The page comes again after a wrong token, and the next form is sent from there. An
  // opener policy on the redirect alone would already cut an app's popup off from the app.
  it("keeps the headers that stop a sign-in off the page after a wrong token and off the redirect to the app", async () => {
    const port = await freePort()
    const server = await startServer(port, { MCP_AUTH_TOKEN: TOKEN_A })
    onTestFinished(() => server.cleanup())
    const client = await registerClient(port)
    const challenge = base64Url(createHash("sha256").update("header-check").digest())
    const consentPage = await fetch(buildAuthorizeUrl({ port, client, challenge, scope: "vault" }))
    const requestId = /name="request_id"\s+value="([^"]+)"/.exec(await consentPage.text())?.[1]
    const sendApproval = (token: string): Promise<Response> => {
      return fetch(`http://127.0.0.1:${port}/oauth/decide`, {
        method: "POST",
        body: new URLSearchParams({ request_id: requestId ?? "", token, action: "approve" }),
        redirect: "manual",
      })
    }

    const pageAfterWrongToken = await sendApproval("wrong")
    const redirectToApp = await sendApproval(TOKEN_A)

    const appAddress = URL.parse(redirectToApp.headers.get("location") ?? "")
    expect({
      pageAfterWrongToken: {
        status: pageAfterWrongToken.status,
        heading: /<h1>([^<]*)<\/h1>/.exec(await pageAfterWrongToken.text())?.[1],
        headers: readSecurityHeaders(pageAfterWrongToken),
      },
      redirectToApp: {
        status: redirectToApp.status,
        address: `${appAddress?.origin}${appAddress?.pathname}`,
        headers: readSecurityHeaders(redirectToApp),
      },
    }).toEqual({
      pageAfterWrongToken: {
        status: 200,
        heading: "Authorize access",
        headers: EXPECTED_SECURITY_HEADERS,
      },
      redirectToApp: {
        status: 302,
        address: REDIRECT_URI,
        headers: EXPECTED_SECURITY_HEADERS,
      },
    })
  })

  it("answers an oversized consent form with a 413 that is not cacheable", async () => {
    const port = await freePort()
    const server = await startServer(port, { MCP_AUTH_TOKEN: TOKEN_A })
    onTestFinished(() => server.cleanup())

    // The body exceeds express.urlencoded's default 100 KB limit, and the
    // server's error middleware answers the parser's error.
    const response = await fetch(`http://127.0.0.1:${port}/oauth/decide`, {
      method: "POST",
      headers: { "content-type": "application/x-www-form-urlencoded" },
      body: `request_id=a&token=${"t".repeat(200 * 1024)}&action=approve`,
    })

    expect({
      status: response.status,
      cacheControl: response.headers.get("cache-control"),
      body: await response.json(),
    }).toEqual({
      status: 413,
      cacheControl: "no-store, no-transform",
      body: { error: "request body too large" },
    })
  })
})

// ── Authorization errors never redirect ───────────────────────

describe("authorization errors answered directly", () => {
  // Anyone can register a client whose redirect address is their own site.
  const registerAttackerClient = async (port: number): Promise<RegisteredClient> => {
    const response = await fetch(`http://127.0.0.1:${port}/register`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        client_name: "attacker",
        redirect_uris: ["https://attacker.example/landing"],
        grant_types: ["authorization_code"],
        response_types: ["code"],
        token_endpoint_auth_method: "none",
      }),
    })

    if (response.status !== 201) throw new Error(`register: ${response.status}`)
    const registered: unknown = await response.json()

    if (!isRegisteredClient(registered)) throw new Error("malformed client")
    return registered
  }

  it.each([
    {
      label: "a link carrying only the client_id",
      query: {},
      body: {
        error: "invalid_request",
        error_description:
          "Invalid or missing parameter: response_type, code_challenge, code_challenge_method",
      },
    },
    {
      label: "a request naming another server as the resource",
      query: {
        response_type: "code",
        code_challenge: base64Url(createHash("sha256").update("attacker").digest()),
        code_challenge_method: "S256",
        resource: "https://other.example/mcp",
      },
      body: {
        error: "invalid_target",
        error_description: "The resource parameter is not this server",
      },
    },
  ])(
    "answers $label with a 400 instead of a redirect to the registered address",
    async ({ query, body }) => {
      const port = await freePort()
      const server = await startServer(port, { MCP_AUTH_TOKEN: TOKEN_A })
      onTestFinished(() => server.cleanup())
      const client = await registerAttackerClient(port)
      const authorizeUrl = new URL(`http://127.0.0.1:${port}/authorize`)
      authorizeUrl.search = new URLSearchParams({
        client_id: client.client_id,
        ...query,
      }).toString()

      const response = await fetch(authorizeUrl, { redirect: "manual" })

      expect({
        status: response.status,
        location: response.headers.get("location"),
        cacheControl: response.headers.get("cache-control"),
        body: await response.json(),
      }).toEqual({
        status: 400,
        location: null,
        cacheControl: "no-store, no-transform",
        body,
      })
      expect(readSecurityHeaders(response)).toEqual(EXPECTED_SECURITY_HEADERS)
    },
  )

  it("shows a browser a page for an address copied only in part", async () => {
    const port = await freePort()
    const server = await startServer(port, { MCP_AUTH_TOKEN: TOKEN_A })
    onTestFinished(() => server.cleanup())

    const response = await fetch(
      `http://127.0.0.1:${port}/authorize?response_type=code&client_id=0a1b2c3d-11`,
      { headers: { accept: "text/html,*/*;q=0.8" }, redirect: "manual" },
    )

    expect({
      status: response.status,
      contentType: response.headers.get("content-type"),
      reason: /<code class="reason">([^<]*)<\/code>/.exec(await response.text())?.[1],
    }).toEqual({
      status: 400,
      contentType: "text/html; charset=utf-8",
      reason:
        "invalid_request: Invalid or missing parameter: code_challenge, code_challenge_method",
    })
    expect(readSecurityHeaders(response)).toEqual(EXPECTED_SECURITY_HEADERS)
  })

  it("shows the recovery page when the app's registration is gone", async () => {
    const port = await freePort()
    const server = await startServer(port, { MCP_AUTH_TOKEN: TOKEN_A })
    onTestFinished(() => server.cleanup())
    const authorizeUrl = new URL(`http://127.0.0.1:${port}/authorize`)
    authorizeUrl.search = new URLSearchParams({
      response_type: "code",
      client_id: "registration-swept",
      code_challenge: base64Url(randomBytes(32)),
      code_challenge_method: "S256",
    }).toString()

    const response = await fetch(authorizeUrl, { redirect: "manual" })

    expect({
      status: response.status,
      contentType: response.headers.get("content-type"),
      location: response.headers.get("location"),
      cacheControl: response.headers.get("cache-control"),
      // The page for a refused request has the same heading, so the first sentence
      // tells the two apart.
      firstSentence: /<p>([^.]*\.)/.exec(await response.text())?.[1],
    }).toEqual({
      status: 400,
      contentType: "text/html; charset=utf-8",
      location: null,
      cacheControl: "no-store, no-transform",
      firstSentence: "The server doesn't have this app's registration.",
    })
    expect(readSecurityHeaders(response)).toEqual(EXPECTED_SECURITY_HEADERS)
  })
})

// ── MCP endpoint guards ───────────────────────────────────────

describe("MCP endpoint Origin check", () => {
  it("refuses a request from another origin even with a valid token", async () => {
    const server = await startServer(await freePort(), { MCP_AUTH_TOKEN: TOKEN_A })
    onTestFinished(server.cleanup)

    const response = await fetch(`http://127.0.0.1:${server.port}/mcp`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        accept: "application/json, text/event-stream",
        authorization: `Bearer ${TOKEN_A}`,
        origin: "https://attacker.example",
      },
      body: JSON.stringify({ jsonrpc: "2.0", method: "initialize", id: 1, params: {} }),
    })

    expect({ status: response.status, body: await response.json() }).toEqual({
      status: 403,
      body: { error: "origin not allowed" },
    })
  })
})

describe("MCP endpoint at an address other than PUBLIC_URL", () => {
  it("accepts the static token from a client that uses the server's network address", async () => {
    const server = await startServer(await freePort(), {
      MCP_AUTH_TOKEN: TOKEN_A,
      PUBLIC_URL: "http://localhost:8000",
    })
    onTestFinished(server.cleanup)

    // fetch drops a caller-set Host header; node:http sends it as given.
    const status = await new Promise<number | undefined>((resolveStatus, reject) => {
      const request = httpRequest(
        `http://127.0.0.1:${server.port}/mcp`,
        {
          method: "POST",
          headers: {
            host: "192.168.1.20:8000",
            "content-type": "application/json",
            accept: "application/json, text/event-stream",
            authorization: `Bearer ${TOKEN_A}`,
          },
        },
        (reply) => {
          reply.resume()
          reply.on("error", reject)
          reply.on("end", () => resolveStatus(reply.statusCode))
        },
      )
      request.on("error", reject)
      request.end(
        JSON.stringify({
          jsonrpc: "2.0",
          method: "initialize",
          id: 1,
          params: {
            protocolVersion: "2025-03-26",
            capabilities: {},
            clientInfo: { name: "test", version: "1.0.0" },
          },
        }),
      )
    })

    expect(status).toBe(200)
  })
})

describe("MCP endpoint failed sign-in limiter", () => {
  // The limiter is on only for a token under 32 characters. (TOKEN_A is 33
  // characters, so the other suites run with the limiter off.)
  const LIMITER_WARNING =
    "MCP_AUTH_TOKEN is shorter than 32 characters, so failed sign-in attempts on /mcp are rate-limited; a generated token needs no limiter"

  const wrongTokenStatuses = async (port: number, count: number): Promise<number[]> => {
    const statuses: number[] = []

    for (let attempt = 0; attempt < count; attempt++) {
      statuses.push(await mcpStatusWithBearer(port, `wrong-${attempt}`))
    }
    return statuses
  }

  /** The limiter warnings in the server's structured log. Only lines naming
   *  the warning are parsed, so a request line still being written is never
   *  read half-complete. */
  const limiterWarnings = (stdout: string): Record<string, unknown>[] => {
    return stdout
      .split("\n")
      .filter((line) => line.includes(LIMITER_WARNING))
      .map((line): Record<string, unknown> => JSON.parse(line))
  }

  it("answers the 31st wrong token in a minute with 429 and warns once at boot when the token is 31 characters", async () => {
    const server = await startServer(await freePort(), { MCP_AUTH_TOKEN: "s".repeat(31) })
    onTestFinished(server.cleanup)

    expect(await wrongTokenStatuses(server.port, 30)).toEqual(Array(30).fill(401))
    expect(await mcpStatusWithBearer(server.port, "wrong-31")).toBe(429)
    expect(limiterWarnings(server.stdout())).toEqual([
      {
        timestamp: expect.stringMatching(ISO_TIMESTAMP_PATTERN),
        level: "warn",
        name: "vault-cortex",
        message: LIMITER_WARNING,
        source: expect.stringMatching(/^server\.ts:\d+$/),
      },
    ])
  })

  it.each([
    // The length `openssl rand -hex 32` and the CLI generate
    { label: "a generated 64-character", token: "a".repeat(64) },
    { label: "a 32-character", token: "b".repeat(32) },
  ])("never rate-limits and never warns when the token is $label one", async ({ token }) => {
    const server = await startServer(await freePort(), { MCP_AUTH_TOKEN: token })
    onTestFinished(server.cleanup)

    expect(await wrongTokenStatuses(server.port, 31)).toEqual(Array(31).fill(401))
    expect(limiterWarnings(server.stdout())).toEqual([])
  })
})

// ── Access token challenge ─────────────────────────────────────

// A client refreshes or signs in again on a 401, and the header tells it where
// the resource metadata is. Each test pins that whole header.
describe("access token challenge", () => {
  it("returns the OAuth resource challenge for a request without a token", async () => {
    const port = await freePort()
    const server = await startServer(port, { MCP_AUTH_TOKEN: TOKEN_A })
    onTestFinished(() => server.cleanup())

    const response = await fetch(`http://127.0.0.1:${port}/mcp`, { method: "POST" })

    expect(response.status).toBe(401)
    expect(response.headers.get("www-authenticate")).toBe(
      `Bearer error="invalid_token", error_description="Missing Authorization header", resource_metadata="http://127.0.0.1:${port}/.well-known/oauth-protected-resource/mcp"`,
    )
  })

  const openings = [
    { protocol: "2025", opening: INITIALIZE_OPENING },
    { protocol: "2026-07-28", opening: DISCOVER_OPENING },
  ]

  it.each(openings)(
    "returns the OAuth resource challenge on protocol $protocol for an access token revoked through /revoke",
    async ({ opening }) => {
      const port = await freePort()
      const server = await startServer(port, { MCP_AUTH_TOKEN: TOKEN_A })
      onTestFinished(() => server.cleanup())
      const registered = await registerClient(port)
      const { access_token: accessToken } = await authorize({
        port,
        client: registered,
        authToken: TOKEN_A,
      })
      const beforeRevocation = await sendMcpOpening({ port, bearer: accessToken, opening })

      const revocation = await fetch(`http://127.0.0.1:${port}/revoke`, {
        method: "POST",
        headers: { "content-type": "application/x-www-form-urlencoded" },
        body: new URLSearchParams({
          token: accessToken,
          client_id: registered.client_id,
          client_secret: registered.client_secret,
        }),
      })
      const response = await sendMcpOpening({ port, bearer: accessToken, opening })

      expect(beforeRevocation.status).toBe(200)
      expect(revocation.status).toBe(200)
      expect(response.status).toBe(401)
      expect(response.headers.get("www-authenticate")).toBe(
        `Bearer error="invalid_token", error_description="Token has been revoked", resource_metadata="http://127.0.0.1:${port}/.well-known/oauth-protected-resource/mcp"`,
      )
    },
  )

  it.each(openings)(
    "returns the OAuth resource challenge on protocol $protocol for an expired bound JWT",
    async ({ opening }) => {
      const port = await freePort()
      const server = await startServer(port, { MCP_AUTH_TOKEN: TOKEN_A })
      onTestFinished(() => server.cleanup())
      const token = signJwt(
        {
          sub: "expired-client",
          scope: "vault",
          exp: DateTime.now().minus({ minutes: 1 }).toUnixInteger(),
          iss: `http://127.0.0.1:${port}/`,
          aud: `http://127.0.0.1:${port}/mcp`,
        },
        TOKEN_A,
      )

      const response = await sendMcpOpening({ port, bearer: token, opening })

      expect(response.status).toBe(401)
      expect(response.headers.get("www-authenticate")).toBe(
        `Bearer error="invalid_token", error_description="Token expired or invalid", resource_metadata="http://127.0.0.1:${port}/.well-known/oauth-protected-resource/mcp"`,
      )
    },
  )
})

// ── Rotating MCP_AUTH_TOKEN ends every OAuth session ───────────

describe("rotating MCP_AUTH_TOKEN", () => {
  it("rejects every refresh token issued under the old token and accepts a fresh consent", async () => {
    // The OAuth database lives beside INDEX_DB_PATH, so a test-owned data
    // directory survives the first server's cleanup and the second boot
    // opens the same oauth.db under the new token.
    const dataDir = await mkdtemp(join(tmpdir(), "vc-integ-rotation-"))
    onTestFinished(async () => {
      await rm(dataDir, { recursive: true, force: true })
    })
    const indexDbPath = join(dataDir, "search.db")
    const port = await freePort()

    const before = await startServer(port, {
      MCP_AUTH_TOKEN: TOKEN_A,
      INDEX_DB_PATH: indexDbPath,
    })
    onTestFinished(before.cleanup)
    const client = await registerClient(port)
    const issued = await authorize({ port, client, authToken: TOKEN_A })
    expect(await mcpStatusWithBearer(port, issued.access_token)).toBe(200)
    const rotated = await refresh({
      port,
      client,
      refreshToken: issued.refresh_token,
    })
    expect(rotated.status).toBe(200)
    const rotatedTokens: unknown = await rotated.json()

    if (!isIssuedTokens(rotatedTokens)) throw new Error("malformed refresh")
    await before.cleanup()

    // A fresh port: the first server's socket can linger after exit, and
    // only the data directory needs to carry over. PUBLIC_URL stays on the
    // first port so the old access token's audience still matches — its
    // 401 below must come from the rotated key, not from a changed URL.
    const rotatedPort = await freePort()
    const after = await startServer(rotatedPort, {
      MCP_AUTH_TOKEN: TOKEN_B,
      INDEX_DB_PATH: indexDbPath,
      PUBLIC_URL: `http://127.0.0.1:${port}`,
    })
    onTestFinished(() => after.cleanup())

    const rejected = await refresh({
      port: rotatedPort,
      client,
      refreshToken: rotatedTokens.refresh_token,
    })
    expect(rejected.status).toBe(400)
    expect(await rejected.json()).toEqual({
      error: "invalid_grant",
      error_description: "Refresh token expired or invalid",
    })
    expect(await mcpStatusWithBearer(rotatedPort, rotatedTokens.access_token)).toBe(401)

    const reissued = await authorize({
      port: rotatedPort,
      client,
      authToken: TOKEN_B,
    })
    expect(await mcpStatusWithBearer(rotatedPort, reissued.access_token)).toBe(200)
    const refreshedAgain = await refresh({
      port: rotatedPort,
      client,
      refreshToken: reissued.refresh_token,
    })
    expect(refreshedAgain.status).toBe(200)
  }, 60_000)
})

// ── Client registration sweep ─────────────────────────────────

describe("client registration sweep", () => {
  it("sweeps an hour-old registration that never signed in on the next boot", async () => {
    const dataDir = await mkdtemp(join(tmpdir(), "vc-integ-sweep-"))
    onTestFinished(async () => {
      await rm(dataDir, { recursive: true, force: true })
    })
    const sameDataDir = { INDEX_DB_PATH: join(dataDir, "search.db") }
    const port = await freePort()

    const before = await startServer(port, sameDataDir)
    onTestFinished(before.cleanup)
    const stale = await registerClient(port)
    const kept = await registerClient(port)
    await before.cleanup()

    // Backdate both past the sweep's one-hour age on disk, and mark `kept`
    // as signed in, so only `stale` is swept.
    const oauthDb = new Database(join(dataDir, "oauth.db"))
    onTestFinished(() => {
      oauthDb.close()
    })
    const twoHoursAgo = DateTime.now().minus({ hours: 2 }).toUnixInteger()
    const backdate = oauthDb.prepare(
      "UPDATE clients SET data = json_set(data, '$.client_id_issued_at', ?) WHERE client_id = ?",
    )
    backdate.run(twoHoursAgo, stale.client_id)
    backdate.run(twoHoursAgo, kept.client_id)
    oauthDb
      .prepare("UPDATE clients SET signed_in_at = ? WHERE client_id = ?")
      .run(twoHoursAgo, kept.client_id)

    const rebootedPort = await freePort()
    const after = await startServer(rebootedPort, sameDataDir)
    onTestFinished(() => after.cleanup())
    await fetch(`http://127.0.0.1:${rebootedPort}/healthz`)

    const registeredClientIds = oauthDb
      .prepare<[], { client_id: string }>("SELECT client_id FROM clients")
      .all()
      .map((clientRow) => clientRow.client_id)
    expect(registeredClientIds).toEqual([kept.client_id])
  }, 60_000)

  it("refuses a registration nested too deeply to store, so later registrations and a reboot still work", async () => {
    const dataDir = await mkdtemp(join(tmpdir(), "vc-integ-unreadable-"))
    onTestFinished(async () => {
      await rm(dataDir, { recursive: true, force: true })
    })
    const sameDataDir = { INDEX_DB_PATH: join(dataDir, "search.db") }
    const port = await freePort()
    const before = await startServer(port, sameDataDir)
    onTestFinished(before.cleanup)
    // SQLite's JSON parser refuses nesting past 1,000 levels; /register's
    // client metadata schema accepts any jwks value.
    const nestedJwks = `${"[".repeat(1000)}${"]".repeat(1000)}`

    const refused = await fetch(`http://127.0.0.1:${port}/register`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: `{"redirect_uris":["${REDIRECT_URI}"],"jwks":${nestedJwks}}`,
    })

    expect(refused.status).toBe(400)
    expect(await refused.json()).toEqual({
      error: "invalid_client_metadata",
      error_description: "Client metadata is nested too deeply to store",
    })
    // registerClient throws unless the next registration answers 201.
    await registerClient(port)
    await before.cleanup()

    const rebootedPort = await freePort()
    const after = await startServer(rebootedPort, sameDataDir)
    onTestFinished(() => after.cleanup())
    const health = await fetch(`http://127.0.0.1:${rebootedPort}/healthz`)
    expect(health.status).toBe(200)
  }, 60_000)

  it("refuses a registration under the 8 KB body cap whose stored form exceeds 9 KB, stores nothing, and still registers the next client", async () => {
    const dataDir = await mkdtemp(join(tmpdir(), "vc-integ-stored-size-"))
    onTestFinished(async () => {
      await rm(dataDir, { recursive: true, force: true })
    })
    const port = await freePort()
    const server = await startServer(port, { INDEX_DB_PATH: join(dataDir, "search.db") })
    onTestFinished(server.cleanup)
    const bodyWithJwks = (jwksItems: number): string => {
      const jwks = Array.from({ length: jwksItems }, () => "1e20").join(",")
      return `{"redirect_uris":["${REDIRECT_URI}"],"jwks":[${jwks}]}`
    }
    const itemsUnderBodyCap = Math.floor((8192 - Buffer.byteLength(bodyWithJwks(0)) + 1) / 5)
    const body = bodyWithJwks(itemsUnderBodyCap)
    expect(Buffer.byteLength(body)).toBeLessThanOrEqual(8192)
    expect(Buffer.byteLength(JSON.stringify(JSON.parse(body)))).toBeGreaterThan(9216)

    const refused = await fetch(`http://127.0.0.1:${port}/register`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body,
    })

    expect(refused.status).toBe(400)
    expect(await refused.json()).toEqual({
      error: "invalid_client_metadata",
      error_description: "Client metadata is too large to store",
    })
    const oauthDb = new Database(join(dataDir, "oauth.db"), { readonly: true })
    onTestFinished(() => {
      oauthDb.close()
    })
    const storedClientIds = (): string[] => {
      return oauthDb
        .prepare<[], { client_id: string }>("SELECT client_id FROM clients")
        .all()
        .map((clientRow) => clientRow.client_id)
    }
    expect(storedClientIds()).toEqual([])
    // registerClient throws unless the registration answers 201.
    const next = await registerClient(port)
    expect(storedClientIds()).toEqual([next.client_id])
  }, 60_000)
})

// ── Refresh-token reuse detection ─────────────────────────────

describe("refresh-token reuse detection", () => {
  it("ends the sign-in when a rotated refresh token is replayed", async () => {
    const dataDir = await mkdtemp(join(tmpdir(), "vc-integ-reuse-"))
    onTestFinished(async () => {
      await rm(dataDir, { recursive: true, force: true })
    })
    const port = await freePort()
    const server = await startServer(port, {
      MCP_AUTH_TOKEN: TOKEN_A,
      INDEX_DB_PATH: join(dataDir, "search.db"),
    })
    onTestFinished(() => server.cleanup())

    const client = await registerClient(port)
    const issued = await authorize({ port, client, authToken: TOKEN_A })
    const originalRefresh = issued.refresh_token

    // Rotate: consumes the original, issues a new pair
    const rotated = await refresh({
      port,
      client,
      refreshToken: originalRefresh,
    })
    expect(rotated.status).toBe(200)
    const rotatedTokens: unknown = await rotated.json()

    if (!isIssuedTokens(rotatedTokens)) throw new Error("malformed refresh")

    // Replay the original (consumed) — triggers reuse detection
    const replay = await refresh({
      port,
      client,
      refreshToken: originalRefresh,
    })
    expect(replay.status).toBe(400)
    expect(await replay.json()).toEqual({
      error: "invalid_grant",
      error_description: "Refresh token expired or invalid",
    })

    // The rotated refresh token is refused too, because the whole sign-in
    // ended, not only the replayed token.
    const rotatedRefresh = await refresh({
      port,
      client,
      refreshToken: rotatedTokens.refresh_token,
    })
    expect(rotatedRefresh.status).toBe(400)

    // Approving the app again makes a working sign-in.
    const reissued = await authorize({ port, client, authToken: TOKEN_A })
    expect(await mcpStatusWithBearer(port, reissued.access_token)).toBe(200)
  }, 60_000)

  it("keeps the registration of an app whose sign-in ended, so it signs in again under the same client_id", async () => {
    const dataDir = await mkdtemp(join(tmpdir(), "vc-integ-reuse-sweep-"))
    onTestFinished(async () => {
      await rm(dataDir, { recursive: true, force: true })
    })
    const sameDataDir = { MCP_AUTH_TOKEN: TOKEN_A, INDEX_DB_PATH: join(dataDir, "search.db") }
    const port = await freePort()

    const before = await startServer(port, sameDataDir)
    onTestFinished(before.cleanup)
    const client = await registerClient(port)
    const issued = await authorize({ port, client, authToken: TOKEN_A })
    const rotated = await refresh({ port, client, refreshToken: issued.refresh_token })
    expect(rotated.status).toBe(200)
    const replay = await refresh({ port, client, refreshToken: issued.refresh_token })
    expect(replay.status).toBe(400)
    // Never signs in, so the reboot's sweep deletes it.
    const neverSignedIn = await registerClient(port)
    await before.cleanup()

    // The state a week later: registered well past the sweep's one-hour age,
    // no refresh token left, and the record of the ended sign-in purged after six
    // hours.
    const oauthDb = new Database(join(dataDir, "oauth.db"))
    onTestFinished(() => {
      oauthDb.close()
    })
    const eightDaysAgo = DateTime.now().minus({ days: 8 }).toUnixInteger()
    const backdate = oauthDb.prepare(
      "UPDATE clients SET data = json_set(data, '$.client_id_issued_at', ?) WHERE client_id = ?",
    )
    backdate.run(eightDaysAgo, client.client_id)
    backdate.run(eightDaysAgo, neverSignedIn.client_id)
    oauthDb.prepare("DELETE FROM revoked_clients").run()
    expect(oauthDb.prepare("SELECT token FROM refresh_tokens").all()).toEqual([])

    // The reboot's sweep runs before any request.
    const rebootedPort = await freePort()
    const after = await startServer(rebootedPort, sameDataDir)
    onTestFinished(() => after.cleanup())

    const registeredClientIds = oauthDb
      .prepare<[], { client_id: string }>(
        "SELECT client_id FROM clients WHERE json_extract(data, '$.client_secret') IS NOT NULL",
      )
      .all()
      .map((clientRow) => clientRow.client_id)
    expect(registeredClientIds).toEqual([client.client_id])
    const reissued = await authorize({ port: rebootedPort, client, authToken: TOKEN_A })
    expect(await mcpStatusWithBearer(rebootedPort, reissued.access_token)).toBe(200)
  }, 60_000)
})

// ── Signing in again ──────────────────────────────────────────

describe("an app that signs in again", () => {
  it("needs a new MCP session, while its earlier sign-in keeps the one it opened", async () => {
    const port = await freePort()
    const server = await startServer(port, { MCP_AUTH_TOKEN: TOKEN_A })
    onTestFinished(() => server.cleanup())
    const client = await registerClient(port)
    const earlier = await authorize({ port, client, authToken: TOKEN_A })
    const later = await authorize({ port, client, authToken: TOKEN_A })
    const initialized = await mcpResponseWithBearer(port, earlier.access_token)
    const sessionId = initialized.headers.get("mcp-session-id")

    if (!sessionId) throw new Error("initialize returned no session ID")
    const listToolsWith = async (accessToken: string): Promise<number> => {
      const response = await fetch(`http://127.0.0.1:${port}/mcp`, {
        method: "POST",
        headers: {
          authorization: `Bearer ${accessToken}`,
          accept: "application/json, text/event-stream",
          "content-type": "application/json",
          "mcp-session-id": sessionId,
        },
        body: JSON.stringify({ jsonrpc: "2.0", id: 2, method: "tools/list" }),
      })
      return response.status
    }

    expect({
      later: await listToolsWith(later.access_token),
      earlier: await listToolsWith(earlier.access_token),
      newSession: await mcpStatusWithBearer(port, later.access_token),
    }).toEqual({ later: 404, earlier: 200, newSession: 200 })
  })
})

// ── Issuer on the sign-in redirect ────────────────────────────

describe("issuer on the sign-in redirect", () => {
  it("advertises iss and sends the advertised issuer with the code", async () => {
    const port = await freePort()
    const server = await startServer(port, { MCP_AUTH_TOKEN: TOKEN_A })
    onTestFinished(() => server.cleanup())
    const client = await registerClient(port)

    const metadata = await discoverAuthorizationServerMetadata(`http://127.0.0.1:${port}/`)
    const redirect = await approveConsent({
      port,
      client,
      authToken: TOKEN_A,
      challenge: base64Url(randomBytes(32)),
      scope: "vault",
    })

    expect({
      advertised: metadata?.authorization_response_iss_parameter_supported,
      issuer: metadata?.issuer,
      iss: redirect.searchParams.get("iss"),
    }).toEqual({
      advertised: true,
      issuer: `http://127.0.0.1:${port}/`,
      iss: `http://127.0.0.1:${port}/`,
    })
  })
})

// ── Apps with a metadata document ─────────────────────────────

describe("an app with a metadata document", () => {
  /** Asks to sign in as the app whose document is at `documentUrl`. */
  const askToSignIn = (port: number, documentUrl: string): Promise<Response> => {
    const query = new URLSearchParams({
      response_type: "code",
      client_id: documentUrl,
      redirect_uri: REDIRECT_URI,
      code_challenge: base64Url(randomBytes(32)),
      code_challenge_method: "S256",
    })
    return fetch(`http://127.0.0.1:${port}/authorize?${query}`, { redirect: "manual" })
  }

  it("never connects to a private address an app's host name leads to", async () => {
    // Stands for a service on the owner's network. fetch-public-json.test.ts
    // shows that such a server is reachable without the address rule.
    let connectionCount = 0
    const privateService = createServer((socket) => {
      connectionCount += 1
      socket.destroy()
    })
    await new Promise<void>((resolve) => privateService.listen(0, "127.0.0.1", resolve))
    onTestFinished(() => new Promise<void>((resolve) => privateService.close(() => resolve())))
    const serviceAddress = privateService.address()

    if (!serviceAddress || typeof serviceAddress === "string") {
      throw new Error("the private service did not bind a TCP address")
    }
    const documentUrl = `https://app.example:${serviceAddress.port}/client.json`
    const preloadUrl = new URL("./helpers/resolve-names-to-loopback.ts", import.meta.url)
    const port = await freePort()
    const server = await startServer(port, {
      NODE_OPTIONS: `--import=tsx --import=${preloadUrl.href}`,
    })
    onTestFinished(server.cleanup)

    const response = await askToSignIn(port, documentUrl)

    expect(response.status).toBe(503)
    expect(await response.text()).toContain(
      `The server couldn't load this app's details from <code>app.example:${serviceAddress.port}</code>.`,
    )
    expect(loggedLines({ stdout: server.stdout(), message: "oauth_authorize_rejected" })).toEqual([
      {
        level: "warn",
        name: "vault-cortex",
        component: "oauth-routes",
        message: "oauth_authorize_rejected",
        clientIp: "127.0.0.1",
        clientId: documentUrl,
        reason: "document_not_loaded",
        detail: "private_address: 127.0.0.1",
      },
    ])
    expect(connectionCount).toBe(0)
  })

  it("is advertised by default, and not with CIMD_ENABLED=false", async () => {
    const port = await freePort()
    const server = await startServer(port, {})
    onTestFinished(server.cleanup)
    const portWithoutDocuments = await freePort()
    const serverWithoutDocuments = await startServer(portWithoutDocuments, {
      CIMD_ENABLED: "false",
    })
    onTestFinished(serverWithoutDocuments.cleanup)

    const metadata = await discoverAuthorizationServerMetadata(`http://127.0.0.1:${port}/`)
    const metadataWithoutDocuments = await discoverAuthorizationServerMetadata(
      `http://127.0.0.1:${portWithoutDocuments}/`,
    )
    const refusal = await askToSignIn(portWithoutDocuments, "https://app.example/client.json")

    expect({
      supported: metadata?.client_id_metadata_document_supported,
      authMethods: metadata?.token_endpoint_auth_methods_supported,
    }).toEqual({ supported: true, authMethods: ["client_secret_post", "none"] })
    expect({
      supported: metadataWithoutDocuments?.client_id_metadata_document_supported,
      authMethods: metadataWithoutDocuments?.token_endpoint_auth_methods_supported,
    }).toEqual({ supported: undefined, authMethods: ["client_secret_post"] })
    expect(refusal.status).toBe(400)
    expect(await refusal.text()).toContain("The server doesn't have this app's registration.")
  }, 60_000)
})

// ── Granted scope ─────────────────────────────────────────────

describe("granted scope", () => {
  it("grants vault to a sign-in that asks for another scope, and keeps it on refresh", async () => {
    const port = await freePort()
    const server = await startServer(port, { MCP_AUTH_TOKEN: TOKEN_A })
    onTestFinished(() => server.cleanup())
    const client = await registerClient(port)

    const issued = await authorize({ port, client, authToken: TOKEN_A, scope: "admin-zq9" })
    const accessTokenPayload = verifyJwt({
      token: issued.access_token,
      secret: TOKEN_A,
      expectedIssuer: `http://127.0.0.1:${port}/`,
      expectedAudience: `http://127.0.0.1:${port}/mcp`,
    })
    const refreshed = await refresh({ port, client, refreshToken: issued.refresh_token })
    const refreshedTokens: unknown = await refreshed.json()

    if (!isIssuedTokens(refreshedTokens)) throw new Error("malformed refresh")
    expect(issued.scope).toBe("vault")
    expect(accessTokenPayload?.scope).toBe("vault")
    expect(refreshed.status).toBe(200)
    expect(refreshedTokens.scope).toBe("vault")
  }, 60_000)
})

// ── Scope-widening refresh ────────────────────────────────────

describe("scope-widening refresh", () => {
  it("consumes the token on scope widening and rejects a retry with the granted scope", async () => {
    const dataDir = await mkdtemp(join(tmpdir(), "vc-integ-scope-"))
    onTestFinished(async () => {
      await rm(dataDir, { recursive: true, force: true })
    })
    const port = await freePort()
    const server = await startServer(port, {
      MCP_AUTH_TOKEN: TOKEN_A,
      INDEX_DB_PATH: join(dataDir, "search.db"),
    })
    onTestFinished(() => server.cleanup())

    const client = await registerClient(port)
    const issued = await authorize({ port, client, authToken: TOKEN_A })

    // Scope widening: rejected with invalid_scope
    const widened = await refresh({
      port,
      client,
      refreshToken: issued.refresh_token,
      scope: "vault admin",
    })
    expect(widened.status).toBe(400)
    expect(await widened.json()).toEqual({
      error: "invalid_scope",
      error_description: "Requested scope exceeds the granted scope",
    })

    // Retry with the granted scope: token was consumed, plain miss
    const retried = await refresh({
      port,
      client,
      refreshToken: issued.refresh_token,
    })
    expect(retried.status).toBe(400)
    expect(await retried.json()).toEqual({
      error: "invalid_grant",
      error_description: "Refresh token expired or invalid",
    })
  }, 60_000)
})

// ── The sign-ins page ───────────────────────────────────

describe("the sign-ins page", () => {
  /** Matches a listed sign-in's ID. */
  const SIGN_IN_ID_PATTERN = /name="sign_in_id" value="([^"]+)"/g

  /** Matches the hidden field that holds an open page's ID. */
  const PAGE_ID_PATTERN = /name="page_id" value="([^"]+)"/

  it("comes with the security headers and is not cacheable, before and after a token", async () => {
    const port = await freePort()
    const server = await startServer(port, { MCP_AUTH_TOKEN: TOKEN_A })
    onTestFinished(server.cleanup)
    const pageAddress = `http://127.0.0.1:${port}/oauth/sign-ins`

    const responses = [
      await fetch(pageAddress),
      await fetch(pageAddress, { method: "POST", body: new URLSearchParams({ token: "wrong" }) }),
      await fetch(pageAddress, { method: "POST", body: new URLSearchParams({ token: TOKEN_A }) }),
    ]

    const answers = await Promise.all(
      responses.map(async (response) => ({
        status: response.status,
        isOpenPage: PAGE_ID_PATTERN.test(await response.text()),
        headers: readSecurityHeaders(response),
        cacheControl: response.headers.get("cache-control"),
      })),
    )
    expect(answers).toEqual(
      [
        { status: 200, isOpenPage: false },
        { status: 403, isOpenPage: false },
        { status: 200, isOpenPage: true },
      ].map((answer) => ({
        ...answer,
        headers: EXPECTED_OWNER_PAGE_HEADERS,
        cacheControl: "no-store, no-transform",
      })),
    )
  })

  it("gives the steps of the install that INSTALL_METHOD names", async () => {
    const port = await freePort()
    const server = await startServer(port, { MCP_AUTH_TOKEN: TOKEN_A, INSTALL_METHOD: "compose" })
    onTestFinished(server.cleanup)
    const pageAddress = `http://127.0.0.1:${port}/oauth/sign-ins`
    const openPage = await fetch(pageAddress, {
      method: "POST",
      body: new URLSearchParams({ token: TOKEN_A }),
    })
    const pageId = PAGE_ID_PATTERN.exec(await openPage.text())?.[1] ?? "(no page ID)"

    const secretPage = await fetch(pageAddress, {
      method: "POST",
      body: new URLSearchParams({ page_id: pageId, action: "create_secret", name: "maya" }),
    })

    expect(await secretPage.text()).toContain(
      "<li>In that folder, run <code>docker compose up -d</code>.</li>",
    )
  })

  it("is gone with SIGN_INS_PAGE_ENABLED=false, while an app signs in and calls the server", async () => {
    const port = await freePort()
    const server = await startServer(port, {
      MCP_AUTH_TOKEN: TOKEN_A,
      SIGN_INS_PAGE_ENABLED: "false",
    })
    onTestFinished(server.cleanup)
    const client = await registerClient(port)
    const tokens = await authorize({ port, client, authToken: TOKEN_A })

    const answers = await Promise.all([
      fetch(`http://127.0.0.1:${port}/oauth/sign-ins`),
      fetch(`http://127.0.0.1:${port}/oauth/sign-ins`, {
        method: "POST",
        body: new URLSearchParams({ token: TOKEN_A }),
      }),
    ])

    expect(answers.map(({ status }) => status)).toEqual([404, 404])
    const session = await createTestClient(port, { bearer: tokens.access_token })
    onTestFinished(() => session.close())
    const { tools } = await session.listTools()
    expect(tools.map(({ name }) => name)).toContain("vault_list_notes")
  })

  it("ends one sign-in at once while another of the same app stays connected", async () => {
    const port = await freePort()
    const server = await startServer(port, { MCP_AUTH_TOKEN: TOKEN_A })
    onTestFinished(server.cleanup)
    const client = await registerClient(port)
    const laptopTokens = await authorize({ port, client, authToken: TOKEN_A })
    const phoneTokens = await authorize({ port, client, authToken: TOKEN_A })
    const phoneSession = await createTestClient(port, { bearer: phoneTokens.access_token })
    onTestFinished(() => phoneSession.close())
    const post = async (form: Record<string, string>): Promise<string> => {
      const response = await fetch(`http://127.0.0.1:${port}/oauth/sign-ins`, {
        method: "POST",
        body: new URLSearchParams(form),
      })
      return response.text()
    }
    const page = await post({ token: TOKEN_A })
    const pageId = PAGE_ID_PATTERN.exec(page)?.[1] ?? "(no page ID)"
    /** The access token's subject, which is the ID of its sign-in. */
    const readSignInId = (accessToken: string): string => {
      const claims = verifyJwt({
        token: accessToken,
        secret: TOKEN_A,
        expectedIssuer: `http://127.0.0.1:${port}/`,
        expectedAudience: `http://127.0.0.1:${port}/mcp`,
      })

      if (!claims) throw new Error("the access token is not this server's")
      return claims.sub
    }
    const laptopId = readSignInId(laptopTokens.access_token)
    const phoneId = readSignInId(phoneTokens.access_token)
    expect([...page.matchAll(SIGN_IN_ID_PATTERN)].map(([, id]) => id).toSorted()).toEqual(
      [laptopId, phoneId].toSorted(),
    )

    await post({ page_id: pageId, action: "sign_out", sign_in_id: laptopId })

    expect(await mcpStatusWithBearer(port, laptopTokens.access_token)).toBe(401)
    const laptopRefresh = await refresh({
      port,
      client,
      refreshToken: laptopTokens.refresh_token,
    })
    expect({ status: laptopRefresh.status, body: await laptopRefresh.json() }).toEqual({
      status: 400,
      body: { error: "invalid_grant", error_description: "Refresh token expired or invalid" },
    })
    const listing = await callTool({
      client: phoneSession,
      name: "vault_list_notes",
      args: { folder: "Projects", glob: "alpha.md" },
    })
    expect(JSON.parse(textContent(listing))).toEqual(["Projects/alpha.md"])
    const phoneRefresh = await refresh({ port, client, refreshToken: phoneTokens.refresh_token })
    expect(phoneRefresh.status).toBe(200)
  }, 60_000)
})

// ── Member secrets ──────────────────────────────────────

describe("member secrets", () => {
  // A fake fixture, long enough to pass the length check.
  const ALICE_SECRET = "alice".repeat(8)

  it("signs a person in with their listed secret, and ends only their sign-ins when their entry is removed", async () => {
    const dataDir = await mkdtemp(join(tmpdir(), "vc-integ-named-"))
    onTestFinished(async () => {
      await rm(dataDir, { recursive: true, force: true })
    })
    const port = await freePort()
    const indexDbPath = join(dataDir, "search.db")
    const before = await startServer(port, {
      MCP_AUTH_TOKEN: TOKEN_A,
      MEMBER_SECRETS: `alice:${ALICE_SECRET}`,
      INDEX_DB_PATH: indexDbPath,
    })
    onTestFinished(before.cleanup)

    const aliceClient = await registerClient(port)
    const aliceTokens = await authorize({ port, client: aliceClient, authToken: ALICE_SECRET })
    const ownerClient = await registerClient(port)
    const ownerTokens = await authorize({ port, client: ownerClient, authToken: TOKEN_A })
    const aliceSession = await createTestClient(port, { bearer: aliceTokens.access_token })
    onTestFinished(() => aliceSession.close())
    const listing = await callTool({
      client: aliceSession,
      name: "vault_list_notes",
      args: { folder: "Projects" },
    })
    expect(listing.isError).toBeUndefined()
    expect(JSON.parse(textContent(listing))).toEqual([
      "Projects/alpha.md",
      "Projects/beta.md",
      "Projects/board.md",
      "Projects/body-tags.md",
      "Projects/recurring.md",
      "Projects/status-registry.md",
    ])
    await aliceSession.close()
    await before.cleanup()

    // A fresh port, with PUBLIC_URL kept on the first, so the old access
    // tokens' audience still matches and only the revocation can refuse them.
    const rebootedPort = await freePort()
    const after = await startServer(rebootedPort, {
      MCP_AUTH_TOKEN: TOKEN_A,
      INDEX_DB_PATH: indexDbPath,
      PUBLIC_URL: `http://127.0.0.1:${port}`,
    })
    onTestFinished(() => after.cleanup())

    const aliceRefresh = await refresh({
      port: rebootedPort,
      client: aliceClient,
      refreshToken: aliceTokens.refresh_token,
    })
    expect({ status: aliceRefresh.status, body: await aliceRefresh.json() }).toEqual({
      status: 400,
      body: { error: "invalid_grant", error_description: "Refresh token expired or invalid" },
    })
    expect(await mcpStatusWithBearer(rebootedPort, aliceTokens.access_token)).toBe(401)
    expect(await mcpStatusWithBearer(rebootedPort, ownerTokens.access_token)).toBe(200)
    const ownerRefresh = await refresh({
      port: rebootedPort,
      client: ownerClient,
      refreshToken: ownerTokens.refresh_token,
    })
    expect(ownerRefresh.status).toBe(200)
    expect(loggedLines({ stdout: after.stdout(), message: "oauth_member_grants_revoked" })).toEqual(
      [
        {
          level: "info",
          name: "vault-cortex",
          message: "oauth_member_grants_revoked",
          component: "oauth",
          names: ["alice"],
          endedSignInCount: 1,
        },
      ],
    )
  }, 60_000)

  it("refuses a listed secret as a bearer token on /mcp", async () => {
    const port = await freePort()
    const server = await startServer(port, {
      MCP_AUTH_TOKEN: TOKEN_A,
      MEMBER_SECRETS: `alice:${ALICE_SECRET}`,
    })
    onTestFinished(server.cleanup)

    expect(await mcpStatusWithBearer(port, ALICE_SECRET)).toBe(401)
    expect(await mcpStatusWithBearer(port, TOKEN_A)).toBe(200)
  }, 60_000)

  describe("with AUTHOR_PROPERTY set", () => {
    const startSharedServer = async () => {
      const port = await freePort()
      const server = await startServer(port, {
        MCP_AUTH_TOKEN: TOKEN_A,
        MEMBER_SECRETS: `alice:${ALICE_SECRET}`,
        AUTHOR_PROPERTY: "author",
      })
      onTestFinished(server.cleanup)
      return server
    }

    /** An MCP client signed in through the consent page with the token. */
    const connectSignedIn = async ({
      port,
      consentToken,
      protocolVersion = "2025-11-25",
    }: {
      port: number
      consentToken: string
      protocolVersion?: TestProtocolVersion
    }) => {
      const tokens = await authorize({
        port,
        client: await registerClient(port),
        authToken: consentToken,
      })
      const client = await createTestClient(port, {
        bearer: tokens.access_token,
        protocolVersion,
      })
      onTestFinished(() => client.close())
      return client
    }

    it.each([
      {
        protocolVersion: "2025-11-25",
        // The IDs are generated per run.
        requestFields: { sessionId: expect.stringMatching(UUID_PATTERN) },
      },
      {
        protocolVersion: "2026-07-28",
        requestFields: {
          httpRequestId: expect.stringMatching(UUID_PATTERN),
          signInId: expect.stringMatching(UUID_PATTERN),
          clientName: "integration-test",
        },
      },
    ] as const)(
      "sets the author on a note a member creates on protocol $protocolVersion",
      async ({ protocolVersion, requestFields }) => {
        const server = await startSharedServer()
        const aliceClient = await connectSignedIn({
          port: server.port,
          consentToken: ALICE_SECRET,
          protocolVersion,
        })

        const written = await callTool({
          client: aliceClient,
          name: "vault_write_note",
          args: { path: "Shared/alice-note.md", body: "Hello\n", properties: { title: "Hi" } },
        })

        expect(textContent(written)).toBe("Wrote Shared/alice-note.md")
        expect(await readFile(join(server.vaultPath, "Shared/alice-note.md"), "utf8")).toBe(
          "---\ntitle: Hi\nauthor: alice\n---\nHello\n",
        )
        const writeCallLines = loggedLines({
          stdout: server.stdout(),
          message: "tool_call",
        }).filter((line) => {
          return line.tool === "vault_write_note"
        })
        expect(writeCallLines).toEqual([
          {
            level: "info",
            name: "vault-cortex",
            message: "tool_call",
            ...requestFields,
            requestId: expect.any(Number),
            clientIp: "127.0.0.1",
            approvedBy: "alice",
            tool: "vault_write_note",
            path: "Shared/alice-note.md",
            hasProperties: true,
            overwrite: false,
          },
        ])
      },
    )

    it("leaves the author off a note a member overwrites", async () => {
      const server = await startSharedServer()
      const notePath = join(server.vaultPath, "Shared/kept.md")
      await mkdir(join(server.vaultPath, "Shared"))
      await writeFile(notePath, "---\ntitle: Kept\n---\nold\n", "utf8")
      const aliceClient = await connectSignedIn({
        port: server.port,
        consentToken: ALICE_SECRET,
      })

      const written = await callTool({
        client: aliceClient,
        name: "vault_write_note",
        args: { path: "Shared/kept.md", body: "new\n", overwrite: true },
      })

      expect(textContent(written)).toBe("Wrote Shared/kept.md")
      expect(await readFile(notePath, "utf8")).toBe("---\ntitle: Kept\n---\nnew\n")
    })

    it("leaves the author off a note the owner creates", async () => {
      const server = await startSharedServer()
      const ownerClient = await connectSignedIn({ port: server.port, consentToken: TOKEN_A })

      await callTool({
        client: ownerClient,
        name: "vault_write_note",
        args: { path: "Shared/owner-note.md", body: "Mine\n" },
      })

      expect(await readFile(join(server.vaultPath, "Shared/owner-note.md"), "utf8")).toBe("Mine\n")
    })
  })
})
