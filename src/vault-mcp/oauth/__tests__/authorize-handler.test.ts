import { describe, expect, it, vi } from "vitest"
import type { MemberSecret } from "../../config.js"
import {
  renderDocumentNotLoadedPage,
  renderDocumentNotValidPage,
} from "../pages/unusable-document-page.js"
import { renderRefusedRequestPage } from "../pages/refused-request-page.js"
import { renderUnknownClientPage } from "../pages/unknown-client-page.js"
import { fetchPublicJson } from "../utils/fetch-public-json.js"
import {
  authorizeParams,
  BROWSER_ACCEPT,
  DOCUMENT_APP,
  DOCUMENT_URL,
  omitField,
  parameterRefusal,
  readAnswer,
  REDIRECT_URI,
  repeatField,
  serveAppDocument,
  startOAuthServer,
  startPkce,
} from "./helpers/oauth-test-server.js"
import { recordingLogger, type LogCall } from "../../../__tests__/helpers/recording-logger.js"

vi.mock("../utils/fetch-public-json.js", { spy: true })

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
    expect(await readAnswer(inQuery)).toEqual(
      parameterRefusal("client_id, response_type, code_challenge, code_challenge_method"),
    )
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
    expect(await readAnswer(sentTwice)).toEqual(parameterRefusal(name))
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
    expect(await readAnswer(incomplete)).toEqual(parameterRefusal(name))
  })

  it.each([
    { label: "a response_type other than code", name: "response_type", value: "token" },
    { label: "a plain code_challenge_method", name: "code_challenge_method", value: "plain" },
    { label: "a resource that is not a URL", name: "resource", value: "mcp" },
    { label: "a redirect_uri that is not a URL", name: "redirect_uri", value: "callback" },
    { label: "an empty client_id", name: "client_id", value: "" },
    {
      label: "a code_challenge that lacks its last character",
      name: "code_challenge",
      value: "E9Melhoa2OwvFrEMTJguCHaoeK1t8URWbuGJSstw-c",
    },
    {
      label: "a code_challenge with one character too many",
      name: "code_challenge",
      value: "E9Melhoa2OwvFrEMTJguCHaoeK1t8URWbuGJSstw-cMA",
    },
    {
      label: "a code_challenge with base64 padding after it",
      name: "code_challenge",
      value: "E9Melhoa2OwvFrEMTJguCHaoeK1t8URWbuGJSstw-cM=",
    },
    {
      label: "a code_challenge in base64 in place of base64url",
      name: "code_challenge",
      value: "E9Melhoa2OwvFrEMTJguCHaoeK1t8URWbuGJSstw+cM",
    },
  ])("refuses $label", async ({ name, value }) => {
    const server = await startOAuthServer()
    const params = authorizeParams(await server.registerClient())

    const unchanged = await server.send({ path: "/authorize", query: params })
    const refused = await server.send({ path: "/authorize", query: { ...params, [name]: value } })

    expect(unchanged.status).toBe(200)
    expect(await readAnswer(refused)).toEqual(parameterRefusal(name))
  })

  it("names every parameter it refuses", async () => {
    const server = await startOAuthServer()
    const params = authorizeParams(await server.registerClient())

    const twoMissing = await server.send({
      path: "/authorize",
      query: omitField(omitField(params, "code_challenge"), "response_type"),
    })

    expect(await readAnswer(twoMissing)).toEqual(parameterRefusal("response_type, code_challenge"))
  })

  // A terminal shows the address over several lines, and the first often ends inside
  // the app's ID.
  it("reads an address cut inside a registered app's ID as incomplete, not as an unknown app", async () => {
    const server = await startOAuthServer()
    const { client_id: clientId } = await server.registerClient()

    const cut = await server.send({
      path: "/authorize",
      query: { response_type: "code", client_id: clientId.slice(0, 20) },
    })

    expect(await readAnswer(cut)).toEqual(parameterRefusal("code_challenge, code_challenge_method"))
  })

  it("answers a failed client lookup with a 500 that says nothing about the cause", async () => {
    const server = await startOAuthServer()
    const query = authorizeParams(await server.registerClient())
    server.breakClientLookups()

    const response = await server.send({ path: "/authorize", query })

    expect(await readAnswer(response)).toEqual({
      status: 500,
      body: { error: "internal server error" },
    })
  })
})

describe("/authorize refusals in a browser", () => {
  it.each([
    {
      label: "an address cut inside the app's ID",
      changeParams: ({ client_id: clientId = "" }: Record<string, string>) => ({
        response_type: "code",
        client_id: clientId.slice(0, 20),
      }),
      reason:
        "invalid_request: Invalid or missing parameter: code_challenge, code_challenge_method",
    },
    {
      label: "an address cut inside the redirect address",
      changeParams: (params: Record<string, string>) => ({
        ...params,
        redirect_uri: "http://localhost:9999/call",
      }),
      reason: "invalid_request: Unregistered redirect_uri",
    },
    {
      label: "a resource that is another server",
      changeParams: (params: Record<string, string>) => ({
        ...params,
        resource: "https://other.example/mcp",
      }),
      reason: "invalid_target: The resource parameter is not this server",
    },
  ])("shows the page for a refused request on $label", async ({ changeParams, reason }) => {
    const server = await startOAuthServer()
    const params = authorizeParams(await server.registerClient())

    const response = await server.send({
      path: "/authorize",
      query: changeParams(params),
      headers: { accept: BROWSER_ACCEPT },
    })

    expect({
      status: response.status,
      contentType: response.headers.get("content-type"),
      cacheControl: response.headers.get("cache-control"),
      location: response.headers.get("location"),
      page: await response.text(),
    }).toEqual({
      status: 400,
      contentType: "text/html; charset=utf-8",
      cacheControl: "no-store, no-transform",
      location: null,
      page: renderRefusedRequestPage(reason),
    })
  })

  it.each([
    { path: "/token", content: { form: {} }, refusal: parameterRefusal("client_id") },
    { path: "/revoke", content: { form: {} }, refusal: parameterRefusal("client_id") },
    {
      path: "/register",
      content: { json: {} },
      refusal: {
        status: 400,
        body: {
          error: "invalid_client_metadata",
          error_description: "Invalid or missing client metadata: redirect_uris",
        },
      },
    },
  ])("leaves $path to answer a browser as JSON", async ({ path, content, refusal }) => {
    const server = await startOAuthServer()

    const response = await server.send({
      path,
      ...content,
      headers: { accept: BROWSER_ACCEPT },
    })

    expect({
      contentType: response.headers.get("content-type"),
      ...(await readAnswer(response)),
    }).toEqual({ contentType: "application/json; charset=utf-8", ...refusal })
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
      codeAddress.searchParams.delete("iss")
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
  /** Matches the ID of the page's request, without the attribute around it. */
  const REQUEST_ID_PATTERN = /(?<=name="request_id" value=")[^"]+/

  /** Matches the number the page shows for its request, in its texts and in the field. */
  const SHOWN_NUMBER_PATTERN = /(?<=Type |pattern=")\d{4}/g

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
        .replace(REQUEST_ID_PATTERN, "REQUEST_ID")
        .replaceAll(SHOWN_NUMBER_PATTERN, "NUMBER")
    }

    const pageWithoutMembers = await renderPage([])
    const pageWithMember = await renderPage([{ name: "alice", secret: "alice".repeat(8) }])

    expect(pageWithoutMembers).toContain('name="request_id" value="REQUEST_ID"')
    expect(pageWithMember).toBe(pageWithoutMembers)
  })
})

describe("/authorize for an app with a metadata document", () => {
  const LABELLED_VALUE_PATTERN =
    /<div class="label">([^<]*)<\/div>\s*<div class="value">([^<]*)<\/div>/g

  const readFieldRows = (html: string): string[][] => {
    return [...html.matchAll(LABELLED_VALUE_PATTERN)].map((match) => [
      match[1] ?? "",
      match[2] ?? "",
    ])
  }

  it("shows the approval page with what the document says", async () => {
    serveAppDocument()
    const server = await startOAuthServer()

    const response = await server.send({ path: "/authorize", query: authorizeParams(DOCUMENT_APP) })

    expect(response.status).toBe(200)
    expect(readFieldRows(await response.text())).toEqual([
      ["Application", "Example App"],
      ["Published by", "app.example"],
      ["Client ID", DOCUMENT_URL],
      ["Sends access to", "http://localhost:9999"],
      ["Access", "Everything this server's tools can do in your vault"],
    ])
    expect(fetchPublicJson).toHaveBeenLastCalledWith(new URL(DOCUMENT_URL))
  })

  it("shows the port of a document's address beside its host", async () => {
    const documentUrl = "https://app.example:8443/client.json"
    serveAppDocument({ client_id: documentUrl })
    const server = await startOAuthServer()

    const response = await server.send({
      path: "/authorize",
      query: authorizeParams({ client_id: documentUrl }),
    })

    expect(readFieldRows(await response.text())[1]).toEqual(["Published by", "app.example:8443"])
  })

  it("reads a POST's client_id from its body", async () => {
    serveAppDocument()
    const server = await startOAuthServer()

    const response = await server.send({ path: "/authorize", form: authorizeParams(DOCUMENT_APP) })

    expect(readFieldRows(await response.text())[0]).toEqual(["Application", "Example App"])
  })

  it.each([
    {
      label: "does not load with a 503 page",
      download: { status: "failed", reason: "private_address", detail: "10.0.0.7" },
      httpStatus: 503,
      page: renderDocumentNotLoadedPage("app.example"),
      logFields: { reason: "document_not_loaded", detail: "private_address: 10.0.0.7" },
    },
    {
      label: "breaks a rule with a 400 page",
      download: { status: "loaded", json: { client_id: DOCUMENT_URL } },
      httpStatus: 400,
      page: renderDocumentNotValidPage("app.example"),
      logFields: {
        reason: "document_not_valid",
        detail: "refused fields: client_name, redirect_uris",
      },
    },
  ] as const)(
    "answers a document that $label, and logs why",
    async ({ download, httpStatus, page, logFields }) => {
      vi.mocked(fetchPublicJson).mockResolvedValue(download)
      const server = await startOAuthServer()
      const logs: LogCall[] = []
      recordingLogger(logs)

      const response = await server.send({
        path: "/authorize",
        query: authorizeParams(DOCUMENT_APP),
        clientIp: "203.0.113.9",
      })

      expect({
        status: response.status,
        contentType: response.headers.get("content-type"),
        cacheControl: response.headers.get("cache-control"),
        location: response.headers.get("location"),
        page: await response.text(),
      }).toEqual({
        status: httpStatus,
        contentType: "text/html; charset=utf-8",
        cacheControl: "no-store, no-transform",
        location: null,
        page,
      })
      expect(logs).toEqual([
        {
          level: "warn",
          message: "oauth_authorize_rejected",
          data: {
            component: "oauth-routes",
            clientIp: "203.0.113.9",
            clientId: DOCUMENT_URL,
            ...logFields,
          },
        },
      ])
    },
  )

  it("refuses an address that breaks a rule and downloads nothing", async () => {
    vi.mocked(fetchPublicJson).mockClear()
    const server = await startOAuthServer({ serverUrl: new URL("https://vault.example.com") })

    const response = await server.send({
      path: "/authorize",
      query: authorizeParams({ client_id: "https://vault.example.com/client.json" }),
    })

    expect(await readAnswer(response)).toEqual({
      status: 400,
      body: {
        error: "invalid_request",
        error_description:
          "client_id can't be used as a metadata document address: it is on this server",
      },
    })
    expect(fetchPublicJson).not.toHaveBeenCalled()
  })

  it("reads an address cut inside the document's address as incomplete, and downloads nothing", async () => {
    vi.mocked(fetchPublicJson).mockClear()
    const server = await startOAuthServer()

    const cut = await server.send({
      path: "/authorize",
      query: { response_type: "code", client_id: "https://app.example/oauth/cli" },
    })

    expect(await readAnswer(cut)).toEqual(parameterRefusal("code_challenge, code_challenge_method"))
    expect(fetchPublicJson).not.toHaveBeenCalled()
  })

  it("accepts another port for a listed loopback address that has no path", async () => {
    serveAppDocument({ redirect_uris: ["http://localhost"] })
    const server = await startOAuthServer()

    const response = await server.send({
      path: "/authorize",
      query: { ...authorizeParams(DOCUMENT_APP), redirect_uri: "http://localhost:4100" },
    })

    expect(readFieldRows(await response.text())).toContainEqual([
      "Sends access to",
      "http://localhost:4100",
    ])
  })

  it("shows the document's address for an app whose document gives it a blank name", async () => {
    serveAppDocument({ client_name: " " })
    const server = await startOAuthServer()

    const response = await server.send({
      path: "/authorize",
      query: authorizeParams(DOCUMENT_APP),
    })

    expect(readFieldRows(await response.text())[0]).toEqual(["Application", DOCUMENT_URL])
  })

  it("refuses a redirect address the document does not list, without redirecting to it", async () => {
    serveAppDocument()
    const server = await startOAuthServer()

    const response = await server.send({
      path: "/authorize",
      query: { ...authorizeParams(DOCUMENT_APP), redirect_uri: "http://localhost:9999/other" },
    })

    expect(response.headers.get("location")).toBeNull()
    expect(await readAnswer(response)).toEqual({
      status: 400,
      body: { error: "invalid_request", error_description: "Unregistered redirect_uri" },
    })
  })

  it("stops downloading for an address past its request limit", async () => {
    serveAppDocument()
    vi.mocked(fetchPublicJson).mockClear()
    const server = await startOAuthServer()
    const askToSignIn = () => {
      return server.send({
        path: "/authorize",
        query: authorizeParams(DOCUMENT_APP),
        clientIp: "203.0.113.9",
      })
    }

    const responses = await Promise.all([1, 2, 3, 4, 5, 6].map(askToSignIn))

    expect(responses.map((response) => response.status).toSorted()).toEqual([
      200, 200, 200, 200, 200, 429,
    ])
    expect(fetchPublicJson).toHaveBeenCalledTimes(5)
  })

  it("treats the address as an unknown client when documents are turned off", async () => {
    vi.mocked(fetchPublicJson).mockClear()
    const server = await startOAuthServer({ cimdEnabled: false })

    const response = await server.send({ path: "/authorize", query: authorizeParams(DOCUMENT_APP) })

    expect({ status: response.status, page: await response.text() }).toEqual({
      status: 400,
      page: renderUnknownClientPage(),
    })
    expect(fetchPublicJson).not.toHaveBeenCalled()
  })
})
