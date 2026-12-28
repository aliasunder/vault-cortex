import { describe, expect, it } from "vitest"
import { readAnswer, REDIRECT_URI, startOAuthServer } from "./helpers/oauth-test-server.js"

/** The credentials the server generates for every registration. */
const GENERATED_CREDENTIALS = {
  client_id: expect.stringMatching(/^[a-f0-9-]{36}$/),
  client_id_issued_at: expect.any(Number),
  client_secret: expect.stringMatching(/^[a-f0-9]{64}$/),
  client_secret_expires_at: 0,
  token_endpoint_auth_method: "client_secret_post",
}

/** The answer to a registration whose named field is missing or malformed. */
const metadataRefusal = (field: string): { status: number; body: unknown } => ({
  status: 400,
  body: {
    error: "invalid_client_metadata",
    error_description: `Invalid or missing client metadata: ${field}`,
  },
})

describe("/register methods, origins and limits", () => {
  it("refuses a GET with a 405", async () => {
    const server = await startOAuthServer()

    const response = await server.send({ path: "/register" })

    expect({
      allow: response.headers.get("allow"),
      allowOrigin: response.headers.get("access-control-allow-origin"),
    }).toEqual({ allow: "POST", allowOrigin: "*" })
    expect(await readAnswer(response)).toEqual({
      status: 405,
      body: {
        error: "method_not_allowed",
        error_description: "The method GET is not allowed for this endpoint",
      },
    })
  })

  it("answers a browser preflight that asks to send JSON", async () => {
    const server = await startOAuthServer()

    const response = await server.send({
      path: "/register",
      method: "OPTIONS",
      headers: {
        origin: "https://claude.ai",
        "access-control-request-method": "POST",
        "access-control-request-headers": "content-type",
      },
    })

    expect({
      status: response.status,
      allowOrigin: response.headers.get("access-control-allow-origin"),
      allowHeaders: response.headers.get("access-control-allow-headers"),
      cache: response.headers.get("cache-control"),
    }).toEqual({
      status: 204,
      allowOrigin: "*",
      allowHeaders: "content-type",
      cache: "no-store, no-transform",
    })
  })

  it("answers the sixth registration in a minute from one address with a 429", async () => {
    const server = await startOAuthServer()
    const json = { redirect_uris: [REDIRECT_URI] }

    for (let attempt = 0; attempt < 5; attempt++) {
      const allowed = await server.send({ path: "/register", json, clientIp: "192.0.2.1" })
      expect(allowed.status).toBe(201)
    }
    const limited = await server.send({ path: "/register", json, clientIp: "192.0.2.1" })

    expect({
      limit: limited.headers.get("ratelimit-limit"),
      legacyLimit: limited.headers.get("x-ratelimit-limit"),
    }).toEqual({ limit: "5", legacyLimit: null })
    expect(await readAnswer(limited)).toEqual({
      status: 429,
      body: {
        error: "too_many_requests",
        error_description: "You have exceeded the rate limit for client registration requests",
      },
    })
  })

  it("registers at /register/ and answers /register/x with a 404", async () => {
    const server = await startOAuthServer()
    const json = { redirect_uris: [REDIRECT_URI] }

    const trailingSlash = await server.send({ path: "/register/", json })
    const subPath = await server.send({ path: "/register/x", json })

    expect({ trailingSlash: trailingSlash.status, subPath: subPath.status }).toEqual({
      trailingSlash: 201,
      subPath: 404,
    })
  })
})

describe("/register metadata", () => {
  it("stores what the client describes and returns it with generated credentials", async () => {
    const server = await startOAuthServer()
    const metadata = {
      redirect_uris: [REDIRECT_URI, "https://app.example/callback", "com.example.app:/callback"],
      grant_types: ["authorization_code", "refresh_token"],
      response_types: ["code"],
      application_type: "native",
      client_name: "Test Client",
      client_uri: "https://app.example",
      logo_uri: "https://app.example/logo.png",
      scope: "vault",
      contacts: ["admin@app.example"],
      tos_uri: "https://app.example/terms",
      policy_uri: "https://app.example/privacy",
      jwks_uri: "https://app.example/keys",
      jwks: { keys: [] },
      software_id: "test-client",
      software_version: "1.0.0",
      software_statement: "statement",
    }

    const response = await server.send({ path: "/register", json: metadata })

    expect({
      allowOrigin: response.headers.get("access-control-allow-origin"),
      cache: response.headers.get("cache-control"),
    }).toEqual({ allowOrigin: "*", cache: "no-store, no-transform" })
    expect(await readAnswer(response)).toEqual({
      status: 201,
      body: { ...metadata, ...GENERATED_CREDENTIALS },
    })
  })

  it("drops unknown fields and replaces credentials the client chose", async () => {
    const server = await startOAuthServer()

    const response = await server.send({
      path: "/register",
      json: {
        redirect_uris: [REDIRECT_URI],
        client_id: "chosen-id",
        client_id_issued_at: 1,
        client_secret: "chosen-secret",
        client_secret_expires_at: 1,
        approved_by: "someone",
      },
    })
    const answer = await readAnswer(response)
    const chosenClient = await server.send({
      path: "/token",
      form: { client_id: "chosen-id", client_secret: "chosen-secret" },
    })

    expect(answer).toEqual({
      status: 201,
      body: { redirect_uris: [REDIRECT_URI], ...GENERATED_CREDENTIALS },
    })
    expect(answer).not.toHaveProperty("body.client_id_issued_at", 1)
    expect(await readAnswer(chosenClient)).toEqual({
      status: 400,
      body: { error: "invalid_client", error_description: "Invalid client_id" },
    })
  })

  // Some clients send these two as empty strings instead of leaving them out.
  it("accepts an empty tos_uri and logo_uri and stores neither", async () => {
    const server = await startOAuthServer()

    const response = await server.send({
      path: "/register",
      json: { redirect_uris: [REDIRECT_URI], tos_uri: "", logo_uri: "" },
    })

    expect(await readAnswer(response)).toEqual({
      status: 201,
      body: { redirect_uris: [REDIRECT_URI], ...GENERATED_CREDENTIALS },
    })
  })

  it.each([
    { label: "no redirect_uris", json: {}, field: "redirect_uris" },
    {
      label: "redirect_uris that is not a list",
      json: { redirect_uris: REDIRECT_URI },
      field: "redirect_uris",
    },
    {
      label: "a redirect address that is not a URL",
      json: { redirect_uris: ["callback"] },
      field: "redirect_uris.0",
    },
    {
      label: "a javascript: redirect address beside a safe one",
      json: { redirect_uris: [REDIRECT_URI, "javascript:alert(1)"] },
      field: "redirect_uris.1",
    },
    {
      label: "a data: redirect address",
      json: { redirect_uris: ["data:text/html,<script>alert(1)</script>"] },
      field: "redirect_uris.0",
    },
    {
      label: "a vbscript: redirect address",
      json: { redirect_uris: ["vbscript:msgbox(1)"] },
      field: "redirect_uris.0",
    },
    {
      label: "a javascript: client_uri",
      json: { redirect_uris: [REDIRECT_URI], client_uri: "javascript:alert(1)" },
      field: "client_uri",
    },
    {
      label: "a javascript: logo_uri",
      json: { redirect_uris: [REDIRECT_URI], logo_uri: "javascript:alert(1)" },
      field: "logo_uri",
    },
    {
      label: "a javascript: tos_uri",
      json: { redirect_uris: [REDIRECT_URI], tos_uri: "javascript:alert(1)" },
      field: "tos_uri",
    },
    {
      label: "a javascript: jwks_uri",
      json: { redirect_uris: [REDIRECT_URI], jwks_uri: "javascript:alert(1)" },
      field: "jwks_uri",
    },
    {
      label: "a client_name that is not text",
      json: { redirect_uris: [REDIRECT_URI], client_name: 1 },
      field: "client_name",
    },
    {
      label: "an application_type that is not text",
      json: { redirect_uris: [REDIRECT_URI], application_type: 1 },
      field: "application_type",
    },
    { label: "a list in place of the metadata", json: [], field: "request body" },
  ])("refuses $label, naming $field", async ({ json, field }) => {
    const server = await startOAuthServer()

    const response = await server.send({ path: "/register", json })

    expect(await readAnswer(response)).toEqual(metadataRefusal(field))
  })

  it("names every metadata field it refuses", async () => {
    const server = await startOAuthServer()

    const response = await server.send({
      path: "/register",
      json: { redirect_uris: [REDIRECT_URI, "javascript:alert(1)"], client_name: 1 },
    })

    expect(await readAnswer(response)).toEqual(metadataRefusal("redirect_uris.1, client_name"))
  })

  it("refuses a registration sent as a form", async () => {
    const server = await startOAuthServer()

    const response = await server.send({
      path: "/register",
      form: { redirect_uris: REDIRECT_URI },
    })

    expect(await readAnswer(response)).toEqual(metadataRefusal("redirect_uris"))
  })

  it("answers a failed save with a 500 that says nothing about the cause", async () => {
    const server = await startOAuthServer()
    server.breakClientLookups()

    const response = await server.send({
      path: "/register",
      json: { redirect_uris: [REDIRECT_URI] },
    })

    expect(await readAnswer(response)).toEqual({
      status: 500,
      body: { error: "internal server error" },
    })
  })
})
