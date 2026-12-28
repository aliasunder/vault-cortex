import { describe, expect, it, vi } from "vitest"
import { DateTime } from "luxon"
import { OAuthTokensSchema } from "@modelcontextprotocol/core"
import {
  DOCUMENT_APP,
  DOCUMENT_URL,
  omitField,
  parameterRefusal,
  readAnswer,
  repeatField,
  serveAppDocument,
  startOAuthServer,
} from "./helpers/oauth-test-server.js"

vi.mock("../utils/fetch-public-json.js", { spy: true })

const WRONG_SECRET_REFUSAL = {
  status: 400,
  body: { error: "invalid_client", error_description: "Invalid client_secret" },
}

/** What a successful /token answer holds; both tokens are random. */
const ISSUED_TOKENS = {
  status: 200,
  body: {
    access_token: expect.stringMatching(/^[\w-]+\.[\w-]+\.[\w-]+$/),
    token_type: "Bearer",
    expires_in: 21600,
    refresh_token: expect.stringMatching(/^[a-f0-9]{64}$/),
    scope: "vault",
  },
}

/** Has the right form and belongs to no challenge a test sends. */
const WRONG_VERIFIER = "wrong-verifier".padEnd(43, "-")

const ENDPOINTS = [
  { path: "/token", limitedRequests: "token requests" },
  { path: "/revoke", limitedRequests: "token revocation requests" },
]

// What each endpoint answers a registered client whose form names an unknown
// grant type and an unknown token, which shows the form was read.
const READ_FORM_ANSWERS = [
  {
    path: "/token",
    answer: {
      status: 400,
      body: {
        error: "unsupported_grant_type",
        error_description: "The grant type is not supported by this authorization server.",
      },
    },
  },
  { path: "/revoke", answer: { status: 200, body: {} } },
]

describe("/token and /revoke methods, origins and limits", () => {
  it.each(ENDPOINTS)("refuses a GET of $path with a 405", async ({ path }) => {
    const server = await startOAuthServer()

    const response = await server.send({ path })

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

  it.each(ENDPOINTS)("answers a browser preflight for $path", async ({ path }) => {
    const server = await startOAuthServer()

    const response = await server.send({
      path,
      method: "OPTIONS",
      headers: {
        origin: "https://claude.ai",
        "access-control-request-method": "POST",
        "access-control-request-headers": "mcp-protocol-version",
      },
    })

    expect({
      status: response.status,
      allowOrigin: response.headers.get("access-control-allow-origin"),
      allowMethods: response.headers.get("access-control-allow-methods"),
      allowHeaders: response.headers.get("access-control-allow-headers"),
      cache: response.headers.get("cache-control"),
    }).toEqual({
      status: 204,
      allowOrigin: "*",
      allowMethods: "GET,HEAD,PUT,PATCH,POST,DELETE",
      allowHeaders: "mcp-protocol-version",
      cache: "no-store, no-transform",
    })
  })

  it.each(ENDPOINTS)(
    "answers the sixth $path request in a minute from one address with that endpoint's 429",
    async ({ path, limitedRequests }) => {
      const server = await startOAuthServer()
      const form = { client_id: "unknown-client" }

      for (let attempt = 0; attempt < 5; attempt++) {
        const allowed = await server.send({ path, form, clientIp: "192.0.2.1" })
        expect(allowed.status).toBe(400)
      }
      const limited = await server.send({ path, form, clientIp: "192.0.2.1" })

      expect({
        limit: limited.headers.get("ratelimit-limit"),
        remaining: limited.headers.get("ratelimit-remaining"),
        legacyLimit: limited.headers.get("x-ratelimit-limit"),
        allowOrigin: limited.headers.get("access-control-allow-origin"),
      }).toEqual({ limit: "5", remaining: "0", legacyLimit: null, allowOrigin: "*" })
      expect(await readAnswer(limited)).toEqual({
        status: 429,
        body: {
          error: "too_many_requests",
          error_description: `You have exceeded the rate limit for ${limitedRequests}`,
        },
      })
    },
  )

  it("counts /token and /revoke apart", async () => {
    const server = await startOAuthServer()
    const form = { client_id: "unknown-client" }

    for (let attempt = 0; attempt < 5; attempt++) {
      await server.send({ path: "/token", form, clientIp: "192.0.2.1" })
    }
    const token = await server.send({ path: "/token", form, clientIp: "192.0.2.1" })
    const revoke = await server.send({ path: "/revoke", form, clientIp: "192.0.2.1" })

    expect({ token: token.status, revoke: revoke.status }).toEqual({ token: 429, revoke: 400 })
  })

  it.each(READ_FORM_ANSWERS)("refuses a $path form over 100 KB", async ({ path, answer }) => {
    const server = await startOAuthServer()
    const client = await server.registerClient()
    const form = { ...client, grant_type: "other", token: "unknown", padding: "" }

    const small = await server.send({ path, form: { ...form, padding: "p".repeat(90 * 1024) } })
    const large = await server.send({ path, form: { ...form, padding: "p".repeat(100 * 1024) } })

    expect(await readAnswer(small)).toEqual(answer)
    expect(await readAnswer(large)).toEqual({
      status: 413,
      body: { error: "request body too large" },
    })
  })

  it.each(READ_FORM_ANSWERS)(
    "refuses a $path form of over 1,000 fields",
    async ({ path, answer }) => {
      const server = await startOAuthServer()
      const client = await server.registerClient()
      const fields = Object.entries({ ...client, grant_type: "other", token: "unknown" })
      const fillerFields = (count: number): string[][] => {
        return Array.from({ length: count }, (_, i) => [`f${i}`, "x"])
      }

      const allowed = await server.send({
        path,
        form: [...fields, ...fillerFields(1000 - fields.length)],
      })
      const refused = await server.send({
        path,
        form: [...fields, ...fillerFields(1001 - fields.length)],
      })

      expect(await readAnswer(allowed)).toEqual(answer)
      expect(await readAnswer(refused)).toEqual({
        status: 413,
        body: { error: "invalid request body" },
      })
    },
  )
})

describe("/token and /revoke client authentication", () => {
  it.each(ENDPOINTS)("refuses an unknown client at $path", async ({ path }) => {
    const server = await startOAuthServer()

    const response = await server.send({
      path,
      form: { client_id: "unknown-client", client_secret: "secret", token: "unknown" },
    })

    expect(await readAnswer(response)).toEqual({
      status: 400,
      body: { error: "invalid_client", error_description: "Invalid client_id" },
    })
  })

  it.each(ENDPOINTS)("refuses a missing and a wrong secret at $path", async ({ path }) => {
    const server = await startOAuthServer()
    const { client_id, client_secret } = await server.registerClient()
    const wrongSecret = client_secret.replace(/^./, (first) => (first === "a" ? "b" : "a"))

    const missing = await server.send({ path, form: { client_id, token: "unknown" } })
    const wrong = await server.send({
      path,
      form: { client_id, client_secret: wrongSecret, token: "unknown" },
    })

    expect(await readAnswer(missing)).toEqual({
      status: 400,
      body: { error: "invalid_client", error_description: "Client secret is required" },
    })
    expect(await readAnswer(wrong)).toEqual(WRONG_SECRET_REFUSAL)
  })

  it("refuses a secret past its expiry and accepts one before it", async () => {
    const server = await startOAuthServer()
    const client = await server.registerClient()
    const grant = await server.obtainRefreshGrant(client)

    server.setSecretExpiry(client, DateTime.now().minus({ minutes: 1 }).toUnixInteger())
    const expired = await server.send({ path: "/token", form: grant })
    server.setSecretExpiry(client, DateTime.now().plus({ minutes: 1 }).toUnixInteger())
    const current = await server.send({ path: "/token", form: grant })

    expect(await readAnswer(expired)).toEqual({
      status: 400,
      body: { error: "invalid_client", error_description: "Client secret has expired" },
    })
    expect(current.status).toBe(200)
  })

  it.each([{ name: "client_id" }, { name: "client_secret" }])(
    "refuses a repeated $name",
    async ({ name }) => {
      const server = await startOAuthServer()
      const grant = await server.obtainRefreshGrant(await server.registerClient())

      const sentTwice = await server.send({ path: "/token", form: repeatField(grant, name) })
      const sentOnce = await server.send({ path: "/token", form: grant })

      expect(await readAnswer(sentTwice)).toEqual(parameterRefusal(name))
      expect(sentOnce.status).toBe(200)
    },
  )

  it.each(ENDPOINTS)("refuses a $path form without a client_id", async ({ path }) => {
    const server = await startOAuthServer()

    const response = await server.send({ path, form: { client_secret: "secret" } })

    expect(await readAnswer(response)).toEqual(parameterRefusal("client_id"))
  })

  it("checks the client before the grant, so a wrong secret learns nothing about it", async () => {
    const server = await startOAuthServer()
    const { client_id } = await server.registerClient()

    const response = await server.send({
      path: "/token",
      form: { client_id, client_secret: "wrong", grant_type: "client_credentials" },
    })

    expect(await readAnswer(response)).toEqual(WRONG_SECRET_REFUSAL)
  })

  it.each(ENDPOINTS)(
    "answers a failed client lookup at $path with a 500 that says nothing about the cause",
    async ({ path }) => {
      const server = await startOAuthServer()
      const client = await server.registerClient()
      server.breakClientLookups()

      const response = await server.send({ path, form: { ...client, token: "unknown" } })

      expect(await readAnswer(response)).toEqual({
        status: 500,
        body: { error: "internal server error" },
      })
    },
  )
})

describe("/token grants", () => {
  it.each([{ grantType: "client_credentials" }, { grantType: "password" }])(
    "refuses the $grantType grant",
    async ({ grantType }) => {
      const server = await startOAuthServer()
      const client = await server.registerClient()

      const response = await server.send({
        path: "/token",
        form: { ...client, grant_type: grantType },
      })

      expect(await readAnswer(response)).toEqual({
        status: 400,
        body: {
          error: "unsupported_grant_type",
          error_description: "The grant type is not supported by this authorization server.",
        },
      })
    },
  )

  it.each([{ name: "grant_type" }, { name: "code" }, { name: "code_verifier" }])(
    "refuses a code exchange without $name or with it repeated, and keeps the code redeemable",
    async ({ name }) => {
      const server = await startOAuthServer()
      const grant = await server.obtainCodeGrant(await server.registerClient())

      const missing = await server.send({ path: "/token", form: omitField(grant, name) })
      const repeated = await server.send({ path: "/token", form: repeatField(grant, name) })
      const complete = await server.send({ path: "/token", form: grant })

      expect(await readAnswer(missing)).toEqual(parameterRefusal(name))
      expect(await readAnswer(repeated)).toEqual(parameterRefusal(name))
      expect(await readAnswer(complete)).toEqual(ISSUED_TOKENS)
    },
  )

  it("redeems a code whether or not the request names the redirect address, but not twice named", async () => {
    const server = await startOAuthServer()
    const client = await server.registerClient()
    const unnamed = await server.obtainCodeGrant(client)
    const named = {
      ...(await server.obtainCodeGrant(client)),
      redirect_uri: "http://localhost:9999/callback",
    }

    const withoutAddress = await server.send({ path: "/token", form: unnamed })
    const twiceNamed = await server.send({
      path: "/token",
      form: repeatField(named, "redirect_uri"),
    })
    const withAddress = await server.send({ path: "/token", form: named })

    expect(await readAnswer(withoutAddress)).toEqual(ISSUED_TOKENS)
    expect(await readAnswer(twiceNamed)).toEqual(parameterRefusal("redirect_uri"))
    expect(await readAnswer(withAddress)).toEqual(ISSUED_TOKENS)
  })

  it("refuses a wrong verifier, after which the client can still redeem its code once", async () => {
    const server = await startOAuthServer()
    const grant = await server.obtainCodeGrant(await server.registerClient())

    const wrongVerifier = await server.send({
      path: "/token",
      form: { ...grant, code_verifier: WRONG_VERIFIER },
    })
    const redeemed = await server.send({ path: "/token", form: grant })
    const redeemedAgain = await server.send({ path: "/token", form: grant })

    expect(await readAnswer(wrongVerifier)).toEqual({
      status: 400,
      body: {
        error: "invalid_grant",
        error_description: "code_verifier does not match the challenge",
      },
    })
    expect(await readAnswer(redeemed)).toEqual(ISSUED_TOKENS)
    expect(await readAnswer(redeemedAgain)).toEqual({
      status: 400,
      body: {
        error: "invalid_grant",
        error_description: "Authorization code expired or invalid",
      },
    })
  })

  it.each([
    { label: "42 characters", codeVerifier: "v".repeat(42) },
    { label: "129 characters", codeVerifier: "v".repeat(129) },
    { label: "a character no verifier may have", codeVerifier: `${"v".repeat(43)}+` },
    { label: "a line break at the end", codeVerifier: `${"v".repeat(43)}\n` },
  ])("refuses a verifier with $label, and keeps the code redeemable", async ({ codeVerifier }) => {
    const server = await startOAuthServer()
    const grant = await server.obtainCodeGrant(await server.registerClient())

    const refused = await server.send({
      path: "/token",
      form: { ...grant, code_verifier: codeVerifier },
    })
    const redeemed = await server.send({ path: "/token", form: grant })

    expect(await readAnswer(refused)).toEqual(parameterRefusal("code_verifier"))
    expect(await readAnswer(redeemed)).toEqual(ISSUED_TOKENS)
  })

  it.each([
    { label: "43 characters", codeVerifier: "v".repeat(43) },
    { label: "128 characters", codeVerifier: "v".repeat(128) },
    { label: "every kind of character", codeVerifier: `${"v".repeat(40)}Z0-._~` },
  ])("compares a verifier with $label to the challenge", async ({ codeVerifier }) => {
    const server = await startOAuthServer()
    const grant = await server.obtainCodeGrant(await server.registerClient())

    const compared = await server.send({
      path: "/token",
      form: { ...grant, code_verifier: codeVerifier },
    })

    expect(await readAnswer(compared)).toEqual({
      status: 400,
      body: {
        error: "invalid_grant",
        error_description: "code_verifier does not match the challenge",
      },
    })
  })

  it.each([
    { label: "the right verifier", changed: {} },
    { label: "a wrong verifier", changed: { code_verifier: WRONG_VERIFIER } },
    { label: "another server's resource", changed: { resource: "https://other.example/mcp" } },
  ])(
    "tells a client that presents another client's code with $label only that the code is invalid",
    async ({ changed }) => {
      const server = await startOAuthServer()
      const grant = await server.obtainCodeGrant(await server.registerClient())
      const otherClient = await server.registerClient()

      const stolen = await server.send({
        path: "/token",
        form: { ...grant, ...otherClient, ...changed },
      })
      const unknown = await server.send({
        path: "/token",
        form: { ...grant, ...otherClient, ...changed, code: "unknown-code" },
      })
      const redeemedByOwner = await server.send({ path: "/token", form: grant })

      const invalidCode = {
        status: 400,
        body: {
          error: "invalid_grant",
          error_description: "Authorization code expired or invalid",
        },
      }
      expect(await readAnswer(stolen)).toEqual(invalidCode)
      expect(await readAnswer(unknown)).toEqual(invalidCode)
      expect(await readAnswer(redeemedByOwner)).toEqual(ISSUED_TOKENS)
    },
  )

  it.each([{ grantName: "authorization code" }, { grantName: "refresh token" }])(
    "refuses a resource that is malformed, repeated or another server, and keeps the $grantName usable",
    async ({ grantName }) => {
      const server = await startOAuthServer()
      const client = await server.registerClient()
      const grant =
        grantName === "refresh token"
          ? await server.obtainRefreshGrant(client)
          : await server.obtainCodeGrant(client)
      const ownResource = { ...grant, resource: "http://localhost:8000/mcp" }

      const malformed = await server.send({ path: "/token", form: { ...grant, resource: "mcp" } })
      const repeated = await server.send({
        path: "/token",
        form: repeatField(ownResource, "resource"),
      })
      const foreign = await server.send({
        path: "/token",
        form: { ...grant, resource: "https://other.example/mcp" },
      })
      const own = await server.send({ path: "/token", form: ownResource })

      expect(await readAnswer(malformed)).toEqual(parameterRefusal("resource"))
      expect(await readAnswer(repeated)).toEqual(parameterRefusal("resource"))
      expect(await readAnswer(foreign)).toEqual({
        status: 400,
        body: {
          error: "invalid_target",
          error_description: "The resource parameter is not this server",
        },
      })
      expect(await readAnswer(own)).toEqual(ISSUED_TOKENS)
    },
  )

  it("refuses a refresh without its token or with a repeated token or scope", async () => {
    const server = await startOAuthServer()
    const grant = await server.obtainRefreshGrant(await server.registerClient())
    const scoped = { ...grant, scope: "vault" }

    const missing = await server.send({ path: "/token", form: omitField(grant, "refresh_token") })
    const repeatedToken = await server.send({
      path: "/token",
      form: repeatField(grant, "refresh_token"),
    })
    const repeatedScope = await server.send({ path: "/token", form: repeatField(scoped, "scope") })
    const complete = await server.send({ path: "/token", form: scoped })

    expect(await readAnswer(missing)).toEqual(parameterRefusal("refresh_token"))
    expect(await readAnswer(repeatedToken)).toEqual(parameterRefusal("refresh_token"))
    expect(await readAnswer(repeatedScope)).toEqual(parameterRefusal("scope"))
    expect(await readAnswer(complete)).toEqual(ISSUED_TOKENS)
  })

  it("keeps the granted scope when a refresh sends a blank one", async () => {
    const server = await startOAuthServer()
    const grant = await server.obtainRefreshGrant(await server.registerClient())

    const response = await server.send({ path: "/token", form: { ...grant, scope: "" } })

    expect(await readAnswer(response)).toEqual(ISSUED_TOKENS)
  })

  it("lets a browser client read issued tokens and keeps them out of caches", async () => {
    const server = await startOAuthServer()
    const grant = await server.obtainCodeGrant(await server.registerClient())

    const response = await server.send({ path: "/token", form: grant })

    expect({
      status: response.status,
      allowOrigin: response.headers.get("access-control-allow-origin"),
      cache: response.headers.get("cache-control"),
    }).toEqual({ status: 200, allowOrigin: "*", cache: "no-store, no-transform" })
  })

  it("issues tokens at /token/ and answers /token/x with a 404 that leaves the code unused", async () => {
    const server = await startOAuthServer()
    const grant = await server.obtainCodeGrant(await server.registerClient())

    const subPath = await server.send({ path: "/token/x", form: grant })
    const trailingSlash = await server.send({ path: "/token/", form: grant })

    expect(subPath.status).toBe(404)
    expect(await readAnswer(trailingSlash)).toEqual(ISSUED_TOKENS)
  })
})

describe("/revoke", () => {
  it.each([
    { label: "without a hint", hint: {} },
    { label: "with a hint", hint: { token_type_hint: "refresh_token" } },
  ])("ends a refresh token sent $label and answers with an empty object", async ({ hint }) => {
    const server = await startOAuthServer()
    const client = await server.registerClient()
    const grant = await server.obtainRefreshGrant(client)

    const revoked = await server.send({
      path: "/revoke",
      form: { ...client, token: grant.refresh_token, ...hint },
    })
    const refresh = await server.send({ path: "/token", form: grant })

    expect(revoked.headers.get("cache-control")).toBe("no-store, no-transform")
    expect(await readAnswer(revoked)).toEqual({ status: 200, body: {} })
    expect(await readAnswer(refresh)).toEqual({
      status: 400,
      body: { error: "invalid_grant", error_description: "Refresh token expired or invalid" },
    })
  })

  it("answers an unknown token like a revoked one", async () => {
    const server = await startOAuthServer()
    const client = await server.registerClient()

    const response = await server.send({ path: "/revoke", form: { ...client, token: "unknown" } })

    expect(await readAnswer(response)).toEqual({ status: 200, body: {} })
  })

  it("refuses a missing token and a repeated token or hint, and revokes nothing", async () => {
    const server = await startOAuthServer()
    const client = await server.registerClient()
    const grant = await server.obtainRefreshGrant(client)
    const form = {
      ...client,
      token: grant.refresh_token,
      token_type_hint: "refresh_token",
    }

    const missing = await server.send({ path: "/revoke", form: omitField(form, "token") })
    const repeatedToken = await server.send({ path: "/revoke", form: repeatField(form, "token") })
    const repeatedHint = await server.send({
      path: "/revoke",
      form: repeatField(form, "token_type_hint"),
    })
    const refresh = await server.send({ path: "/token", form: grant })

    expect(await readAnswer(missing)).toEqual(parameterRefusal("token"))
    expect(await readAnswer(repeatedToken)).toEqual(parameterRefusal("token"))
    expect(await readAnswer(repeatedHint)).toEqual(parameterRefusal("token_type_hint"))
    expect(await readAnswer(refresh)).toEqual(ISSUED_TOKENS)
  })

  it("checks the client before the token it names", async () => {
    const server = await startOAuthServer()
    const client = await server.registerClient()

    const rightSecret = await server.send({ path: "/revoke", form: client })
    const wrongSecret = await server.send({
      path: "/revoke",
      form: { ...client, client_secret: "wrong-secret" },
    })

    expect(await readAnswer(rightSecret)).toEqual(parameterRefusal("token"))
    expect(await readAnswer(wrongSecret)).toEqual(WRONG_SECRET_REFUSAL)
  })

  it("answers /revoke/x with a 404 that revokes nothing", async () => {
    const server = await startOAuthServer()
    const client = await server.registerClient()
    const grant = await server.obtainRefreshGrant(client)

    const subPath = await server.send({
      path: "/revoke/x",
      form: { ...client, token: grant.refresh_token },
    })
    const refresh = await server.send({ path: "/token", form: grant })

    expect(subPath.status).toBe(404)
    expect(await readAnswer(refresh)).toEqual(ISSUED_TOKENS)
  })
})

describe("/token after CIMD_ENABLED changes", () => {
  it("keeps refreshing a registered app's sign-in once documents are turned on", async () => {
    const firstServer = await startOAuthServer({ cimdEnabled: false })
    const client = await firstServer.registerClient()
    const refreshGrant = await firstServer.obtainRefreshGrant(client)
    const server = await startOAuthServer({ dbPath: firstServer.dbPath, cimdEnabled: true })

    const response = await server.send({ path: "/token", form: refreshGrant })

    expect(await readAnswer(response)).toEqual(ISSUED_TOKENS)
  })

  it("keeps refreshing a sign-in made with a document once documents are turned off", async () => {
    serveAppDocument()
    const firstServer = await startOAuthServer({ cimdEnabled: true })
    const refreshGrant = await firstServer.obtainRefreshGrant(DOCUMENT_APP)
    const server = await startOAuthServer({ dbPath: firstServer.dbPath, cimdEnabled: false })

    const response = await server.send({ path: "/token", form: refreshGrant })

    expect(await readAnswer(response)).toEqual(ISSUED_TOKENS)
  })
})

describe("/token and /revoke for an app with a metadata document", () => {
  const INVALID_REFRESH_TOKEN = {
    status: 400,
    body: {
      error: "invalid_grant",
      error_description: "Refresh token expired or invalid",
    },
  }

  it("redeems a code, refreshes and signs out without a secret", async () => {
    serveAppDocument()
    const server = await startOAuthServer()

    const refreshGrant = await server.obtainRefreshGrant(DOCUMENT_APP)
    const refreshed = await readAnswer(await server.send({ path: "/token", form: refreshGrant }))
    const { refresh_token: newRefreshToken } = OAuthTokensSchema.parse(refreshed.body)

    if (!newRefreshToken) throw new Error("the refresh returned no refresh token")
    const signOut = await server.send({
      path: "/revoke",
      form: { ...DOCUMENT_APP, token: newRefreshToken },
    })
    const afterSignOut = await server.send({
      path: "/token",
      form: { ...refreshGrant, refresh_token: newRefreshToken },
    })

    expect(refreshed).toEqual(ISSUED_TOKENS)
    expect(await readAnswer(signOut)).toEqual({ status: 200, body: {} })
    expect(await readAnswer(afterSignOut)).toEqual(INVALID_REFRESH_TOKEN)
  })

  const AUTHENTICATION_CASES = [
    { label: "a client_secret", fields: { client_secret: "secret" }, headers: {} },
    {
      label: "a client_assertion",
      fields: {
        client_assertion: "signed.client.assertion",
        client_assertion_type: "urn:ietf:params:oauth:client-assertion-type:jwt-bearer",
      },
      headers: {},
    },
    {
      label: "an Authorization header",
      fields: {},
      headers: { authorization: `Basic ${btoa(`${DOCUMENT_URL}:`)}` },
    },
  ]

  it.each(AUTHENTICATION_CASES)(
    "refuses $label at /token and /revoke, and the sign-in stays valid",
    async ({ fields, headers }) => {
      serveAppDocument()
      const server = await startOAuthServer()
      const refreshGrant = await server.obtainRefreshGrant(DOCUMENT_APP)
      const refusal = {
        status: 400,
        body: {
          error: "invalid_client",
          error_description: "A client with a metadata document must not authenticate here",
        },
      }

      const refresh = await server.send({
        path: "/token",
        form: { ...refreshGrant, ...fields },
        headers,
      })
      const signOut = await server.send({
        path: "/revoke",
        form: { ...DOCUMENT_APP, ...fields, token: refreshGrant.refresh_token },
        headers,
      })

      expect([await readAnswer(refresh), await readAnswer(signOut)]).toEqual([refusal, refusal])
      const stillValid = await server.send({ path: "/token", form: refreshGrant })
      expect(await readAnswer(stillValid)).toEqual(ISSUED_TOKENS)
    },
  )

  it("accepts an empty client_secret, which is no authentication", async () => {
    serveAppDocument()
    const server = await startOAuthServer()
    const refreshGrant = await server.obtainRefreshGrant(DOCUMENT_APP)

    const response = await server.send({
      path: "/token",
      form: { ...refreshGrant, client_secret: "" },
    })

    expect(await readAnswer(response)).toEqual(ISSUED_TOKENS)
  })

  it("refuses an address no sign-in was made with", async () => {
    const server = await startOAuthServer()

    const response = await server.send({
      path: "/token",
      form: { ...DOCUMENT_APP, grant_type: "refresh_token", refresh_token: "a".repeat(64) },
    })

    expect(await readAnswer(response)).toEqual(INVALID_REFRESH_TOKEN)
  })
})
