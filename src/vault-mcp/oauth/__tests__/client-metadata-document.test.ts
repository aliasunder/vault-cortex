import { readFile } from "node:fs/promises"
import { describe, expect, it, vi } from "vitest"
import {
  documentRedirectUriMatches,
  isDocumentUrl,
  loadClientMetadataDocument,
} from "../client-metadata-document.js"
import { fetchPublicJson } from "../utils/fetch-public-json.js"

vi.mock("../utils/fetch-public-json.js", { spy: true })

const SERVER_URL = new URL("https://vault.example.com")
const DOCUMENT_URL = "https://app.example/oauth/client.json"

/** A document every rule accepts; each test breaks one field of it. */
const VALID_DOCUMENT = {
  client_id: DOCUMENT_URL,
  client_name: "Example App",
  redirect_uris: ["http://localhost/callback", "https://app.example/callback"],
  grant_types: ["authorization_code", "refresh_token"],
  response_types: ["code"],
  token_endpoint_auth_method: "none",
}

const loadFrom = (documentUrl: string) => {
  return loadClientMetadataDocument({ documentUrl, serverUrl: SERVER_URL })
}

/** Loads a document the way a sign-in does, with `json` in place of the
 *  download. */
const loadDocument = (json: unknown) => {
  vi.mocked(fetchPublicJson).mockResolvedValueOnce({ status: "loaded", json })
  return loadFrom(DOCUMENT_URL)
}

/** VALID_DOCUMENT without one field. */
const omitDocumentField = (omittedName: string): Record<string, unknown> => {
  return Object.fromEntries(Object.entries(VALID_DOCUMENT).filter(([name]) => name !== omittedName))
}

const ACCEPTED = {
  status: "loaded",
  document: {
    clientName: "Example App",
    redirectUris: ["http://localhost/callback", "https://app.example/callback"],
  },
}

const notValid = (detail: string) => ({ status: "not_valid", host: "app.example", detail })

describe("isDocumentUrl", () => {
  it.each([
    { clientId: DOCUMENT_URL, isUrl: true },
    { clientId: "https://", isUrl: true },
    { clientId: "http://app.example/client.json", isUrl: false },
    { clientId: "HTTPS://app.example/client.json", isUrl: false },
    { clientId: "0b9a3f5e-58b5-4b62-9d52-5d0a0a6c7a11", isUrl: false },
    { clientId: "", isUrl: false },
  ])("answers $isUrl for $clientId", ({ clientId, isUrl }) => {
    expect(isDocumentUrl(clientId)).toBe(isUrl)
  })
})

describe("published documents", () => {
  // Copies of the documents these apps publish.
  it.each([
    {
      app: "claude-code",
      url: "https://claude.ai/oauth/claude-code-client-metadata",
      clientName: "Claude Code",
      redirectUris: ["http://localhost/callback", "http://127.0.0.1/callback"],
    },
    {
      app: "claude-ai",
      url: "https://claude.ai/oauth/mcp-oauth-client-metadata",
      clientName: "Claude",
      redirectUris: ["https://claude.ai/api/mcp/auth_callback"],
    },
    {
      app: "chatgpt",
      url: "https://chatgpt.com/oauth/client.json",
      clientName: "ChatGPT",
      redirectUris: ["https://chatgpt.com/connector_platform_oauth_redirect"],
    },
    {
      app: "codex",
      url: "https://chatgpt.com/oauth/codex/client.json",
      clientName: "Codex",
      redirectUris: ["http://127.0.0.1/callback", "http://localhost/callback"],
    },
    {
      app: "opencode",
      url: "https://opencode.ai/oauth/opencode/client.json",
      clientName: "opencode",
      redirectUris: [
        "http://127.0.0.1/callback",
        "http://localhost/callback",
        "http://127.0.0.1/mcp/oauth/callback",
      ],
    },
    {
      app: "vscode",
      url: "https://vscode.dev/oauth/client-metadata.json",
      clientName: "Visual Studio Code",
      redirectUris: ["http://127.0.0.1:33418/", "https://vscode.dev/redirect"],
    },
    {
      app: "cursor",
      url: "https://cursor.com/oauth/mcp-client.json",
      clientName: "Cursor",
      redirectUris: [
        "https://www.cursor.com/agents/mcp/oauth/callback",
        "https://www.cursor.com/bot/mcp/oauth/callback",
        "https://grok.com/connectors-oauth-exchange-code/",
        "http://localhost:8787/callback",
        "http://127.0.0.1:8787/callback",
      ],
    },
  ])("accepts $app's", async ({ app, url, clientName, redirectUris }) => {
    const documentFile = new URL(
      `./fixtures/client-metadata-documents/${app}.json`,
      import.meta.url,
    )
    const json: unknown = JSON.parse(await readFile(documentFile, "utf8"))
    vi.mocked(fetchPublicJson).mockResolvedValueOnce({ status: "loaded", json })

    const result = await loadFrom(url)

    expect(result).toEqual({ status: "loaded", document: { clientName, redirectUris } })
    expect(fetchPublicJson).toHaveBeenLastCalledWith({ url: new URL(url) })
  })
})

describe("the document's address", () => {
  it.each([
    { label: "a query", documentUrl: "https://app.example/client?app=1" },
    { label: "a port", documentUrl: "https://app.example:8443/client" },
    { label: "2,048 characters", documentUrl: `https://app.example/${"a".repeat(2028)}` },
    { label: "a path that ends in a slash", documentUrl: "https://app.example/client/" },
  ])("accepts an address with $label", async ({ documentUrl }) => {
    vi.mocked(fetchPublicJson).mockResolvedValueOnce({
      status: "loaded",
      json: { ...VALID_DOCUMENT, client_id: documentUrl },
    })

    expect(await loadFrom(documentUrl)).toEqual(ACCEPTED)
  })

  const NOT_NORMALIZED = "it is not a URL in normalized form"

  it.each([
    {
      label: "2,049 characters",
      documentUrl: `https://app.example/${"a".repeat(2029)}`,
      reason: "it is over 2048 characters long",
    },
    { label: "no host", documentUrl: "https://", reason: NOT_NORMALIZED },
    { label: "no path at all", documentUrl: "https://app.example", reason: NOT_NORMALIZED },
    { label: "only a slash", documentUrl: "https://app.example/", reason: "it has no path" },
    {
      label: "only a slash and a query",
      documentUrl: "https://app.example/?app=1",
      reason: "it has no path",
    },
    {
      label: "dot segments",
      documentUrl: "https://app.example/a/../client.json",
      reason: NOT_NORMALIZED,
    },
    {
      label: "an upper-case host",
      documentUrl: "https://App.example/client.json",
      reason: NOT_NORMALIZED,
    },
    {
      label: "the default port",
      documentUrl: "https://app.example:443/client.json",
      reason: NOT_NORMALIZED,
    },
    {
      label: "a hidden line break",
      documentUrl: "https://app.example/cli\nent.json",
      reason: NOT_NORMALIZED,
    },
    {
      label: "a space at the end",
      documentUrl: "https://app.example/client.json ",
      reason: NOT_NORMALIZED,
    },
    {
      label: "a fragment",
      documentUrl: "https://app.example/client.json#a",
      reason: "it has a fragment",
    },
    {
      label: "an empty fragment",
      documentUrl: "https://app.example/client.json#",
      reason: "it has a fragment",
    },
    {
      label: "a user name",
      documentUrl: "https://user@app.example/client.json",
      reason: "it has a user name",
    },
    {
      label: "a password alone",
      documentUrl: "https://:password@app.example/client.json",
      reason: "it has a user name",
    },
    {
      label: "an IPv4 host",
      documentUrl: "https://8.8.8.8/client.json",
      reason: "its host is an IP address",
    },
    {
      label: "an IPv6 host",
      documentUrl: "https://[2606:4700:4700::1111]/client.json",
      reason: "its host is an IP address",
    },
    {
      label: "this server's host",
      documentUrl: "https://vault.example.com/client.json",
      reason: "it is on this server",
    },
    {
      label: "this server's host with a final dot",
      documentUrl: "https://vault.example.com./client.json",
      reason: "it is on this server",
    },
    {
      label: "this server's host on another port",
      documentUrl: "https://vault.example.com:8443/client.json",
      reason: "it is on this server",
    },
  ])("refuses an address with $label and downloads nothing", async ({ documentUrl, reason }) => {
    vi.mocked(fetchPublicJson).mockClear()

    expect(await loadFrom(documentUrl)).toEqual({ status: "url_refused", reason })
    expect(fetchPublicJson).not.toHaveBeenCalled()
  })

  it("refuses this server's host when its own address ends in a dot", async () => {
    vi.mocked(fetchPublicJson).mockClear()

    const result = await loadClientMetadataDocument({
      documentUrl: "https://vault.example.com/client.json",
      serverUrl: new URL("https://vault.example.com."),
    })

    expect(result).toEqual({ status: "url_refused", reason: "it is on this server" })
    expect(fetchPublicJson).not.toHaveBeenCalled()
  })

  it("accepts a sibling of this server's host", async () => {
    const documentUrl = "https://app.vault.example.com/client.json"
    vi.mocked(fetchPublicJson).mockResolvedValueOnce({
      status: "loaded",
      json: { ...VALID_DOCUMENT, client_id: documentUrl },
    })

    expect(await loadFrom(documentUrl)).toEqual(ACCEPTED)
  })
})

describe("the document's contents", () => {
  it("accepts a document with every field the server reads", async () => {
    expect(await loadDocument(VALID_DOCUMENT)).toEqual(ACCEPTED)
  })

  it.each([
    "grant_types",
    "response_types",
    // An app that names no method uses "none".
    "token_endpoint_auth_method",
  ])("accepts a document without %s", async (name) => {
    expect(await loadDocument(omitDocumentField(name))).toEqual(ACCEPTED)
  })

  it.each([
    {
      label: "an app that lists only authorization_code",
      fields: { grant_types: ["authorization_code"] },
    },
    {
      label: "a list of methods that holds none, whatever the single field says",
      fields: {
        token_endpoint_auth_method: "private_key_jwt",
        token_endpoint_auth_methods_supported: ["private_key_jwt", "none"],
      },
    },
    {
      label: "public keys and other fields the server ignores",
      fields: { jwks: { keys: [] }, logo_uri: "https://app.example/logo.png", policy_uri: 7 },
    },
  ])("accepts $label", async ({ fields }) => {
    expect(await loadDocument({ ...VALID_DOCUMENT, ...fields })).toEqual(ACCEPTED)
  })

  it.each([
    { label: "a list", json: [VALID_DOCUMENT] },
    { label: "null", json: null },
    { label: "text", json: "document" },
  ])("refuses $label in place of an object", async ({ json }) => {
    expect(await loadDocument(json)).toEqual(notValid("refused fields: request body"))
  })

  it.each(["client_id", "client_name", "redirect_uris"])(
    "refuses a document without %s",
    async (name) => {
      expect(await loadDocument(omitDocumentField(name))).toEqual(
        notValid(`refused fields: ${name}`),
      )
    },
  )

  it.each([
    "https://app.example/oauth/client.json/",
    "https://app.example:443/oauth/client.json",
    "https://other.example/oauth/client.json",
  ])("refuses a document whose client_id is %s", async (clientId) => {
    expect(await loadDocument({ ...VALID_DOCUMENT, client_id: clientId })).toEqual(
      notValid("client_id is not the document's address"),
    )
  })

  it.each([
    { field: "client_name", value: "" },
    { field: "client_name", value: "  " },
    { field: "redirect_uris", value: [] },
    { field: "grant_types", value: ["refresh_token"] },
    { field: "grant_types", value: [] },
    { field: "response_types", value: ["token"] },
    { field: "client_secret", value: "secret" },
    { field: "client_secret", value: null },
    { field: "client_secret_expires_at", value: 0 },
    { field: "token_endpoint_auth_method", value: "client_secret_basic" },
  ])("refuses a document whose $field is $value", async ({ field, value }) => {
    expect(await loadDocument({ ...VALID_DOCUMENT, [field]: value })).toEqual(
      notValid(`refused fields: ${field}`),
    )
  })

  it.each(["javascript:alert(1)", "data:text/html,x", "not an address"])(
    "refuses a document that lists the redirect address %s beside a good one",
    async (redirectUri) => {
      const redirectUris = ["https://app.example/callback", redirectUri]

      expect(await loadDocument({ ...VALID_DOCUMENT, redirect_uris: redirectUris })).toEqual(
        notValid("refused fields: redirect_uris.1"),
      )
    },
  )

  it.each(["client_secret_post", "client_secret_basic", "client_secret_jwt"])(
    "refuses a list of methods that holds %s beside none",
    async (authMethod) => {
      const result = await loadDocument({
        ...VALID_DOCUMENT,
        token_endpoint_auth_methods_supported: ["none", authMethod],
      })

      expect(result).toEqual(notValid("refused fields: token_endpoint_auth_methods_supported.1"))
    },
  )

  it.each([
    {
      label: "the single field names another method",
      fields: { token_endpoint_auth_method: "private_key_jwt" },
    },
    {
      label: "the list lacks none, whatever the single field says",
      fields: {
        token_endpoint_auth_method: "none",
        token_endpoint_auth_methods_supported: ["private_key_jwt"],
      },
    },
    { label: "the list is empty", fields: { token_endpoint_auth_methods_supported: [] } },
  ])("refuses a document when $label", async ({ fields }) => {
    expect(await loadDocument({ ...VALID_DOCUMENT, ...fields })).toEqual(
      notValid('the app must authenticate, and this server accepts only "none"'),
    )
  })

  it("reports why a document could not be downloaded", async () => {
    vi.mocked(fetchPublicJson).mockResolvedValueOnce({
      status: "failed",
      reason: "private_address",
      detail: "10.0.0.7",
    })

    expect(await loadFrom("https://app.example:8443/client.json")).toEqual({
      status: "not_loaded",
      host: "app.example:8443",
      detail: "private_address: 10.0.0.7",
    })
  })
})

describe("documentRedirectUriMatches", () => {
  it.each([
    { requestedUri: "https://app.example/callback", registeredUri: "https://app.example/callback" },
    { requestedUri: "cursor://app/callback", registeredUri: "cursor://app/callback" },
    { requestedUri: "http://localhost:4100/callback", registeredUri: "http://localhost/callback" },
    {
      requestedUri: "http://127.0.0.1:4100/callback",
      registeredUri: "http://127.0.0.1:33418/callback",
    },
    { requestedUri: "http://127.0.0.1/", registeredUri: "http://127.0.0.1:33418/" },
    { requestedUri: "http://[::1]:4100/cb?a=1", registeredUri: "http://[::1]/cb?a=1" },
  ])("accepts $requestedUri for $registeredUri", (uris) => {
    expect(documentRedirectUriMatches(uris)).toBe(true)
  })

  it.each([
    { part: "port, away from loopback", requestedUri: "https://app.example:8443/callback" },
    { part: "letter case of the host", requestedUri: "https://APP.example/callback" },
    { part: "final slash", requestedUri: "https://app.example/callback/" },
    { part: "query", requestedUri: "https://app.example/callback?a=1" },
  ])("refuses a web address with another $part", ({ requestedUri }) => {
    const registeredUri = "https://app.example/callback"

    expect(documentRedirectUriMatches({ requestedUri, registeredUri })).toBe(false)
  })

  it.each([
    { part: "host", requestedUri: "http://127.0.0.1:4100/callback" },
    { part: "scheme", requestedUri: "https://localhost:4100/callback" },
    { part: "path", requestedUri: "http://localhost:4100/other" },
    { part: "query", requestedUri: "http://localhost:4100/callback?a=1" },
    { part: "fragment", requestedUri: "http://localhost:4100/callback#a" },
    { part: "empty fragment", requestedUri: "http://localhost:4100/callback#" },
    { part: "user name", requestedUri: "http://user@localhost:4100/callback" },
    { part: "spelling of the path", requestedUri: "http://localhost:4100/a/../callback" },
  ])("refuses a loopback address with another $part", ({ requestedUri }) => {
    const registeredUri = "http://localhost/callback"

    expect(documentRedirectUriMatches({ requestedUri, registeredUri })).toBe(false)
  })
})
