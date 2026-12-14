import { describe, expect, it } from "vitest"
import { readAnswer, startOAuthServer } from "./helpers/oauth-test-server.js"

const AUTHORIZATION_SERVER_PATH = "/.well-known/oauth-authorization-server"

const DOCUMENT_PATHS = [
  { path: AUTHORIZATION_SERVER_PATH },
  { path: "/.well-known/oauth-protected-resource" },
  { path: "/.well-known/oauth-protected-resource/mcp" },
]

/** What the server advertises while every app has to register. */
const REGISTRATION_ONLY_DOCUMENT = {
  issuer: "http://localhost:8000/",
  service_documentation: "https://example.com/",
  authorization_endpoint: "http://localhost:8000/authorize",
  response_types_supported: ["code"],
  code_challenge_methods_supported: ["S256"],
  token_endpoint: "http://localhost:8000/token",
  token_endpoint_auth_methods_supported: ["client_secret_post"],
  grant_types_supported: ["authorization_code", "refresh_token"],
  scopes_supported: ["vault"],
  revocation_endpoint: "http://localhost:8000/revoke",
  revocation_endpoint_auth_methods_supported: ["client_secret_post"],
  registration_endpoint: "http://localhost:8000/register",
  authorization_response_iss_parameter_supported: true,
}

describe("discovery documents", () => {
  it.each([
    { label: "at its path", path: AUTHORIZATION_SERVER_PATH },
    { label: "with a trailing slash", path: `${AUTHORIZATION_SERVER_PATH}/` },
  ])("serves the authorization-server document $label", async ({ path }) => {
    const server = await startOAuthServer()

    const response = await server.send({ path })

    expect(await readAnswer(response)).toEqual({
      status: 200,
      body: {
        ...REGISTRATION_ONLY_DOCUMENT,
        token_endpoint_auth_methods_supported: ["client_secret_post", "none"],
        revocation_endpoint_auth_methods_supported: ["client_secret_post", "none"],
        client_id_metadata_document_supported: true,
      },
    })
  })

  it("advertises only registration when metadata documents are turned off", async () => {
    const server = await startOAuthServer({ cimdEnabled: false })

    const response = await server.send({ path: AUTHORIZATION_SERVER_PATH })

    expect(await readAnswer(response)).toEqual({ status: 200, body: REGISTRATION_ONLY_DOCUMENT })
  })

  it.each(DOCUMENT_PATHS)("lets a page on any origin read $path", async ({ path }) => {
    const server = await startOAuthServer()

    const response = await server.send({ path })

    expect({
      status: response.status,
      allowOrigin: response.headers.get("access-control-allow-origin"),
    }).toEqual({ status: 200, allowOrigin: "*" })
  })

  it.each(DOCUMENT_PATHS)("answers a browser preflight for $path", async ({ path }) => {
    const server = await startOAuthServer()

    const response = await server.send({
      path,
      method: "OPTIONS",
      headers: { origin: "https://claude.ai", "access-control-request-method": "GET" },
    })

    expect({
      status: response.status,
      allowOrigin: response.headers.get("access-control-allow-origin"),
    }).toEqual({ status: 204, allowOrigin: "*" })
  })

  it.each(DOCUMENT_PATHS)("refuses a POST to $path", async ({ path }) => {
    const server = await startOAuthServer()

    const response = await server.send({ path, method: "POST" })

    expect(response.headers.get("allow")).toBe("GET, OPTIONS")
    expect(await readAnswer(response)).toEqual({
      status: 405,
      body: {
        error: "method_not_allowed",
        error_description: "The method POST is not allowed for this endpoint",
      },
    })
  })

  it.each(DOCUMENT_PATHS)("refuses a HEAD of $path", async ({ path }) => {
    const server = await startOAuthServer()

    const response = await server.send({ path, method: "HEAD" })

    expect({ status: response.status, allow: response.headers.get("allow") }).toEqual({
      status: 405,
      allow: "GET, OPTIONS",
    })
  })

  // Clients probe these paths during discovery, and a browser client can tell
  // a 404 from a network failure only when the answer allows its origin.
  it.each([
    { path: `${AUTHORIZATION_SERVER_PATH}/mcp` },
    { path: "/.well-known/oauth-protected-resource/other" },
  ])("answers $path with a 404 a browser client can read", async ({ path }) => {
    const server = await startOAuthServer()

    const response = await server.send({ path })

    expect({
      status: response.status,
      allowOrigin: response.headers.get("access-control-allow-origin"),
    }).toEqual({ status: 404, allowOrigin: "*" })
  })
})

describe("the server's public address", () => {
  it.each([
    { address: "https://vault.example.com" },
    { address: "http://localhost:8000" },
    { address: "http://127.0.0.1:8000" },
    { address: "http://[::1]:8000" },
  ])("serves documents that name $address", async ({ address }) => {
    const server = await startOAuthServer({ serverUrl: new URL(address) })

    const response = await server.send({ path: "/.well-known/oauth-protected-resource/mcp" })

    expect(await readAnswer(response)).toEqual({
      status: 200,
      body: {
        resource: `${address}/mcp`,
        authorization_servers: [`${address}/`],
        scopes_supported: ["vault"],
        resource_documentation: "https://example.com/",
      },
    })
  })
})
