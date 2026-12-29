/** The upgrade tests also run these steps against the last released image.
 *  A change to the approval page's form must keep reading the released form for one release. */

import { createHash, randomBytes } from "node:crypto"

export const REDIRECT_URI = "http://127.0.0.1/callback"

export const base64Url = (buffer: Buffer): string =>
  buffer.toString("base64").replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "")

export type RegisteredClient = { client_id: string; client_secret: string }
export type IssuedTokens = { access_token: string; refresh_token: string; scope: string }

export const isRegisteredClient = (value: unknown): value is RegisteredClient =>
  typeof value === "object" && value !== null && "client_id" in value && "client_secret" in value

export const isIssuedTokens = (value: unknown): value is IssuedTokens =>
  typeof value === "object" &&
  value !== null &&
  "access_token" in value &&
  "refresh_token" in value &&
  "scope" in value

export const registerClient = async (port: number): Promise<RegisteredClient> => {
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

export const buildAuthorizeUrl = ({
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
export const approveConsent = async ({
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
export const authorize = async ({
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

export const refresh = ({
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
