import { describe, expect, it } from "vitest"
import type { MemberSecret } from "../../config.js"
import {
  authorizeParams,
  omitField,
  readAnswer,
  readRefusal,
  REDIRECT_URI,
  repeatField,
  startOAuthServer,
  startPkce,
} from "./helpers/oauth-test-server.js"

const INVALID_REQUEST = { status: 400, error: "invalid_request" }

describe("/authorize methods and paths", () => {
  it.each([{ method: "PUT" }, { method: "DELETE" }, { method: "OPTIONS" }])(
    "refuses $method with a 405 that allows no other origin",
    async ({ method }) => {
      const server = await startOAuthServer()

      const response = await server.send({ path: "/authorize", method })

      expect({
        allow: response.headers.get("allow"),
        allowOrigin: response.headers.get("access-control-allow-origin"),
      }).toEqual({ allow: "GET, POST", allowOrigin: null })
      expect(await readAnswer(response)).toEqual({
        status: 405,
        body: {
          error: "method_not_allowed",
          error_description: `The method ${method} is not allowed for this endpoint`,
        },
      })
    },
  )

  it("refuses HEAD with a 405", async () => {
    const server = await startOAuthServer()

    const response = await server.send({ path: "/authorize", method: "HEAD" })

    expect({ status: response.status, allow: response.headers.get("allow") }).toEqual({
      status: 405,
      allow: "GET, POST",
    })
  })

  it("shows the consent page at /authorize/ and answers /authorize/x with a 404", async () => {
    const server = await startOAuthServer()
    const query = authorizeParams(await server.registerClient())

    const trailingSlash = await server.send({ path: "/authorize/", query })
    const subPath = await server.send({ path: "/authorize/x", query })

    expect({ trailingSlash: trailingSlash.status, subPath: subPath.status }).toEqual({
      trailingSlash: 200,
      subPath: 404,
    })
  })
})

describe("/authorize parameters", () => {
  it("reads a POST's parameters from its body, never from its query", async () => {
    const server = await startOAuthServer()
    const params = authorizeParams(await server.registerClient())

    const inBody = await server.send({ path: "/authorize", form: params })
    const inQuery = await server.send({ path: "/authorize", method: "POST", query: params })

    expect(inBody.status).toBe(200)
    expect(await readRefusal(inQuery)).toEqual(INVALID_REQUEST)
  })

  it.each([
    { name: "response_type" },
    { name: "client_id" },
    { name: "redirect_uri" },
    { name: "code_challenge" },
    { name: "code_challenge_method" },
    { name: "scope" },
    { name: "state" },
    { name: "resource" },
  ])("refuses a repeated $name", async ({ name }) => {
    const server = await startOAuthServer()
    const params = {
      ...authorizeParams(await server.registerClient()),
      scope: "vault",
      state: "test-state",
      resource: "http://localhost:8000/mcp",
    }

    const sentOnce = await server.send({ path: "/authorize", query: params })
    const sentTwice = await server.send({ path: "/authorize", query: repeatField(params, name) })

    expect(sentOnce.status).toBe(200)
    expect(await readRefusal(sentTwice)).toEqual(INVALID_REQUEST)
  })

  it.each([
    { name: "response_type" },
    { name: "client_id" },
    { name: "code_challenge" },
    { name: "code_challenge_method" },
  ])("refuses a request without $name", async ({ name }) => {
    const server = await startOAuthServer()
    const params = authorizeParams(await server.registerClient())

    const complete = await server.send({ path: "/authorize", query: params })
    const incomplete = await server.send({ path: "/authorize", query: omitField(params, name) })

    expect(complete.status).toBe(200)
    expect(await readRefusal(incomplete)).toEqual(INVALID_REQUEST)
  })

  it.each([
    { label: "a response_type other than code", changed: { response_type: "token" } },
    { label: "a plain code_challenge_method", changed: { code_challenge_method: "plain" } },
    { label: "a resource that is not a URL", changed: { resource: "mcp" } },
    { label: "a redirect_uri that is not a URL", changed: { redirect_uri: "callback" } },
  ])("refuses $label", async ({ changed }) => {
    const server = await startOAuthServer()
    const params = authorizeParams(await server.registerClient())

    const unchanged = await server.send({ path: "/authorize", query: params })
    const refused = await server.send({ path: "/authorize", query: { ...params, ...changed } })

    expect(unchanged.status).toBe(200)
    expect(await readRefusal(refused)).toEqual(INVALID_REQUEST)
  })

  it("names the parameters it refuses", async () => {
    const server = await startOAuthServer()
    const params = authorizeParams(await server.registerClient())

    const notAnAddress = await server.send({
      path: "/authorize",
      query: { ...params, redirect_uri: "callback" },
    })
    const twoMissing = await server.send({
      path: "/authorize",
      query: omitField(omitField(params, "code_challenge"), "response_type"),
    })

    expect(await readAnswer(notAnAddress)).toEqual({
      status: 400,
      body: {
        error: "invalid_request",
        error_description: "Invalid or missing parameter: redirect_uri",
      },
    })
    expect(await readAnswer(twoMissing)).toEqual({
      status: 400,
      body: {
        error: "invalid_request",
        error_description: "Invalid or missing parameter: response_type, code_challenge",
      },
    })
  })

  it("answers a failed client lookup with a 500 that says nothing about the cause", async () => {
    const server = await startOAuthServer()
    const query = authorizeParams(await server.registerClient())
    server.breakClientLookups()

    const response = await server.send({ path: "/authorize", query })

    expect(await readAnswer(response)).toEqual({
      status: 500,
      body: { error: "server_error", error_description: "Internal Server Error" },
    })
  })
})

describe("/authorize redirect addresses", () => {
  // RFC 8252 §7.3: a native client gets a fresh loopback port for each sign-in.
  it.each([
    {
      registered: "http://localhost:9999/callback",
      requested: "http://localhost:51234/callback",
    },
    {
      registered: "http://127.0.0.1:9999/callback",
      requested: "http://127.0.0.1:51234/callback",
    },
    { registered: "http://[::1]:9999/callback", requested: "http://[::1]:51234/callback" },
    { registered: "http://localhost/callback", requested: "http://localhost:51234/callback" },
    {
      registered: "http://localhost:9999/callback?app=1",
      requested: "http://localhost:51234/callback?app=1",
    },
  ])(
    "sends the code to $requested for a client registered at $registered",
    async ({ registered, requested }) => {
      const server = await startOAuthServer()
      const client = await server.registerClient([registered])

      const consentPage = await server.send({
        path: "/authorize",
        query: { ...authorizeParams(client), redirect_uri: requested },
      })
      const codeAddress = await server.approveConsent(consentPage)

      expect(codeAddress.searchParams.get("code")).toMatch(/^[a-f0-9]{64}$/)
      codeAddress.searchParams.delete("code")
      expect(codeAddress.href).toBe(requested)
    },
  )

  it.each([
    {
      label: "another scheme",
      registered: "http://localhost:9999/callback",
      requested: "https://localhost:9999/callback",
    },
    {
      label: "another loopback name",
      registered: "http://localhost:9999/callback",
      requested: "http://127.0.0.1:9999/callback",
    },
    {
      label: "another path",
      registered: "http://localhost:9999/callback",
      requested: "http://localhost:9999/other",
    },
    {
      label: "another query",
      registered: "http://localhost:9999/callback?app=1",
      requested: "http://localhost:9999/callback?app=2",
    },
    {
      label: "another port on a host that is not loopback",
      registered: "https://app.example/callback",
      requested: "https://app.example:8443/callback",
    },
    {
      label: "a loopback address for a client registered elsewhere",
      registered: "https://app.example/callback",
      requested: "http://localhost:9999/callback",
    },
    {
      label: "another host for a client registered on loopback",
      registered: "http://localhost:9999/callback",
      requested: "http://app.example:9999/callback",
    },
    {
      label: "the registered address with a space after it",
      registered: "https://app.example/callback",
      requested: "https://app.example/callback ",
    },
  ])("refuses $label", async ({ registered, requested }) => {
    const server = await startOAuthServer()
    const params = authorizeParams(await server.registerClient([registered]))

    const matching = await server.send({
      path: "/authorize",
      query: { ...params, redirect_uri: registered },
    })
    const refused = await server.send({
      path: "/authorize",
      query: { ...params, redirect_uri: requested },
    })

    expect(matching.status).toBe(200)
    expect(refused.headers.get("location")).toBeNull()
    expect(await readAnswer(refused)).toEqual({
      status: 400,
      body: { error: "invalid_request", error_description: "Unregistered redirect_uri" },
    })
  })

  it("accepts any one of several registered addresses", async () => {
    const server = await startOAuthServer()
    const client = await server.registerClient(["https://app.example/first", REDIRECT_URI])

    const response = await server.send({ path: "/authorize", query: authorizeParams(client) })

    expect(response.status).toBe(200)
  })

  it("sends the code to the only registered address when the request names none", async () => {
    const server = await startOAuthServer()
    const params = authorizeParams(await server.registerClient())

    const consentPage = await server.send({
      path: "/authorize",
      query: omitField(params, "redirect_uri"),
    })
    const codeAddress = await server.approveConsent(consentPage)

    expect(`${codeAddress.origin}${codeAddress.pathname}`).toBe(REDIRECT_URI)
  })

  it.each([
    { label: "several", redirectUris: [REDIRECT_URI, "https://app.example/callback"] },
    { label: "no", redirectUris: [] },
  ])(
    "refuses a request that names no address for a client with $label registered addresses",
    async ({ redirectUris }) => {
      const server = await startOAuthServer()
      const params = authorizeParams(await server.registerClient(redirectUris))

      const response = await server.send({
        path: "/authorize",
        query: omitField(params, "redirect_uri"),
      })

      expect(await readAnswer(response)).toEqual({
        status: 400,
        body: {
          error: "invalid_request",
          error_description:
            "redirect_uri must be specified when client has multiple registered URIs",
        },
      })
    },
  )
})

describe("/authorize consent page", () => {
  const GRANT_ROW = '<div class="value">Everything this server\'s tools can do in your vault</div>'

  it.each([
    { label: "no scope", scope: undefined },
    { label: "a blank scope", scope: "" },
    { label: "vault", scope: "vault" },
    { label: "another scope", scope: "admin-zq9" },
  ])(
    "describes the whole grant and issues vault when the request names $label",
    async ({ scope }) => {
      const server = await startOAuthServer()
      const client = await server.registerClient()
      const { code_verifier, ...signIn } = startPkce(client)

      const response = await server.send({
        path: "/authorize",
        query: { ...signIn, ...(scope === undefined ? {} : { scope }) },
      })
      const consentPage = response.clone()
      const codeAddress = await server.approveConsent(response)
      const issued = await server.send({
        path: "/token",
        form: {
          ...client,
          grant_type: "authorization_code",
          code: codeAddress.searchParams.get("code") ?? "no code",
          code_verifier,
        },
      })

      const html = await consentPage.text()
      expect(html).toContain(GRANT_ROW)
      expect(html).not.toContain("admin-zq9")
      expect(await issued.json()).toHaveProperty("scope", "vault")
    },
  )

  it("names the client, its ID and the address the code goes to", async () => {
    const server = await startOAuthServer()
    const client = await server.registerClient([REDIRECT_URI], "Test Client")

    const response = await server.send({
      path: "/authorize",
      query: { ...authorizeParams(client), redirect_uri: "http://localhost:51234/callback" },
    })

    const html = await response.text()
    const shownValues = [...html.matchAll(/<div class="value">([^<]*)<\/div>/g)].map(
      (match) => match[1],
    )
    expect(shownValues).toEqual([
      "Test Client",
      client.client_id,
      "http://localhost:51234",
      "Everything this server's tools can do in your vault",
    ])
  })

  it("shows a visitor the same page whether or not the server has member secrets", async () => {
    /** The page for a fresh request, with the values that differ per request
     *  and per registration masked. */
    const renderPage = async (memberSecrets: ReadonlyArray<MemberSecret>): Promise<string> => {
      const server = await startOAuthServer({ memberSecrets })
      const client = await server.registerClient()
      const response = await server.send({ path: "/authorize", query: authorizeParams(client) })
      return (await response.text())
        .replaceAll(client.client_id, "CLIENT_ID")
        .replace(/name="request_id" value="[^"]+"/, 'name="request_id" value=""')
    }

    const pageWithoutMembers = await renderPage([])
    const pageWithMember = await renderPage([{ name: "alice", secret: "alice".repeat(8) }])

    expect(pageWithoutMembers).toContain('name="request_id" value=""')
    expect(pageWithMember).toBe(pageWithoutMembers)
  })
})
