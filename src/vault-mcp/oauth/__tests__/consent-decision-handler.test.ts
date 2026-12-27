import Database from "better-sqlite3"
import { describe, expect, it, onTestFinished, vi } from "vitest"
import { OAuthMetadataSchema } from "@modelcontextprotocol/core"
import {
  authorizeParams,
  DOCUMENT_APP,
  DOCUMENT_URL,
  readAnswer,
  REDIRECT_URI,
  serveAppDocument,
  startOAuthServer,
  startPkce,
} from "./helpers/oauth-test-server.js"

vi.mock("../utils/fetch-public-json.js", { spy: true })

const AUTHORIZATION_CODE = expect.stringMatching(/^[a-f0-9]{64}$/)

type OAuthServer = Awaited<ReturnType<typeof startOAuthServer>>

/** Registers a client, approves its sign-in, and returns the address the
 *  browser is sent to. */
const approveSignIn = async (
  server: OAuthServer,
  {
    redirectUri = REDIRECT_URI,
    extraParams = {},
  }: { redirectUri?: string; extraParams?: Record<string, string> } = {},
): Promise<URL> => {
  const client = await server.registerClient([redirectUri])
  const consentPage = await server.send({
    path: "/authorize",
    query: { ...authorizeParams(client), redirect_uri: redirectUri, ...extraParams },
  })
  return server.approveConsent(consentPage)
}

describe("the redirect after an approval", () => {
  it("carries the code, the client's state and the server's issuer", async () => {
    const server = await startOAuthServer()

    const redirect = await approveSignIn(server, { extraParams: { state: "test-state" } })

    expect(redirect.origin + redirect.pathname).toBe(REDIRECT_URI)
    expect([...redirect.searchParams]).toEqual([
      ["code", AUTHORIZATION_CODE],
      ["state", "test-state"],
      ["iss", "http://localhost:8000/"],
    ])
  })

  it.each([
    { label: "none", extraParams: {} },
    { label: "an empty one", extraParams: { state: "" } },
  ])("carries no state when the client sent $label", async ({ extraParams }) => {
    const server = await startOAuthServer()

    const redirect = await approveSignIn(server, { extraParams })

    expect([...redirect.searchParams]).toEqual([
      ["code", AUTHORIZATION_CODE],
      ["iss", "http://localhost:8000/"],
    ])
  })

  it("keeps the registered address's own query, except an iss of its own", async () => {
    const server = await startOAuthServer()

    const redirect = await approveSignIn(server, {
      redirectUri: `${REDIRECT_URI}?app=one&iss=https%3A%2F%2Fother.example%2F&iss=second`,
    })

    expect([...redirect.searchParams]).toEqual([
      ["app", "one"],
      ["iss", "http://localhost:8000/"],
      ["code", AUTHORIZATION_CODE],
    ])
  })

  it("replaces a code and a state in the registered address's own query", async () => {
    const server = await startOAuthServer()

    const redirect = await approveSignIn(server, {
      redirectUri: `${REDIRECT_URI}?code=registered-code&state=registered-state`,
      extraParams: { state: "test-state" },
    })

    expect([...redirect.searchParams]).toEqual([
      ["code", AUTHORIZATION_CODE],
      ["state", "test-state"],
      ["iss", "http://localhost:8000/"],
    ])
  })

  // Clients compare the two as plain strings and refuse the sign-in when they
  // differ, even by a trailing slash.
  it.each([
    { publicUrl: "https://vault.example.com", issuer: "https://vault.example.com/" },
    { publicUrl: "https://VAULT.Example.com:443", issuer: "https://vault.example.com/" },
    { publicUrl: "http://localhost:8000", issuer: "http://localhost:8000/" },
    { publicUrl: "http://localhost:80", issuer: "http://localhost/" },
    { publicUrl: "http://127.0.0.1:8000", issuer: "http://127.0.0.1:8000/" },
    { publicUrl: "http://[::1]:8000", issuer: "http://[::1]:8000/" },
  ])(
    "names the issuer the discovery document names, for $publicUrl",
    async ({ publicUrl, issuer }) => {
      const server = await startOAuthServer({ serverUrl: new URL(publicUrl) })

      const redirect = await approveSignIn(server)
      const response = await server.send({ path: "/.well-known/oauth-authorization-server" })
      const document = OAuthMetadataSchema.parse(await response.json())

      expect({
        redirect: redirect.searchParams.get("iss"),
        document: document.issuer,
      }).toEqual({ redirect: issuer, document: issuer })
    },
  )
})

describe("an approval given after the app's registration was deleted", () => {
  it("still sends the code, and /token then refuses the app", async () => {
    const server = await startOAuthServer()
    const client = await server.registerClient()
    const { code_verifier: codeVerifier, ...signInRequest } = startPkce(client)
    const consentPage = await server.send({ path: "/authorize", query: signInRequest })
    const db = new Database(server.dbPath)
    onTestFinished(() => {
      db.close()
    })
    db.prepare("DELETE FROM clients WHERE client_id = ?").run(client.client_id)

    const redirect = await server.approveConsent(consentPage)
    const response = await server.send({
      path: "/token",
      form: {
        ...client,
        grant_type: "authorization_code",
        code: redirect.searchParams.get("code") ?? "no code",
        code_verifier: codeVerifier,
      },
    })

    expect([...redirect.searchParams]).toEqual([
      ["code", AUTHORIZATION_CODE],
      ["iss", "http://localhost:8000/"],
    ])
    expect(await readAnswer(response)).toEqual({
      status: 400,
      body: { error: "invalid_client", error_description: "Invalid client_id" },
    })
  })
})

describe("the approval page after a wrong token", () => {
  const REQUEST_ID_PATTERN = /name="request_id" value="([^"]+)"/

  it("is the same page again, with an error, for an app with a metadata document", async () => {
    serveAppDocument()
    const server = await startOAuthServer()
    const consentPage = await server.send({
      path: "/authorize",
      query: authorizeParams(DOCUMENT_APP),
    })
    const firstPage = await consentPage.text()

    const response = await server.send({
      path: "/oauth/decide",
      form: {
        request_id: REQUEST_ID_PATTERN.exec(firstPage)?.[1] ?? "no request",
        token: "wrong-token",
        action: "approve",
      },
    })

    const ERROR_LINE =
      '<div class="error">Invalid token or secret. Check that you copied all of it and nothing extra, then try again.</div>'
    const secondPage = await response.text()
    expect(secondPage).toContain(ERROR_LINE)
    expect(secondPage.replace(ERROR_LINE, "")).toBe(firstPage)
    // The two parts only such an app's page has.
    expect(firstPage).toContain('<div class="value">app.example</div>')
    expect(firstPage).toContain('<div class="note">')
    expect(firstPage).toContain(DOCUMENT_URL)
  })
})
