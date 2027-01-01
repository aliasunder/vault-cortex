/** Serves the OAuth routes over HTTP for the endpoint tests. The tests see only
 *  HTTP answers and the database file, so they hold whatever the routes are
 *  built from. */

import { createHash, randomBytes } from "node:crypto"
import { mkdtemp, rm } from "node:fs/promises"
import type { Server } from "node:http"
import { tmpdir } from "node:os"
import { join } from "node:path"
import Database from "better-sqlite3"
import express from "express"
import { onTestFinished, vi } from "vitest"
import { OAuthClientInformationFullSchema, OAuthTokensSchema } from "@modelcontextprotocol/core"
import { createClientIpResolver } from "../../../http/client-ip.js"
import { createErrorHandler } from "../../../http/middleware/error-handler.js"
import { logger } from "../../../../logger.js"
import type { InstallMethod, MemberAccessByName, MemberSecret } from "../../../config.js"
import { createOAuthProvider } from "../../oauth-provider.js"
import { createOAuthRoutes } from "../../oauth-routes.js"
import { fetchPublicJson } from "../../utils/fetch-public-json.js"

// The documented local-dev placeholder (.gitleaks.toml allowlist), never a
// real key.
const AUTH_TOKEN = "local-dev-token"
const LOCAL_SERVER_URL = new URL("http://localhost:8000")

export const REDIRECT_URI = "http://localhost:9999/callback"

/** What Firefox and Safari ask for when they open an address. */
export const BROWSER_ACCEPT = "text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8"

/** Pulls the hidden request_id out of the rendered consent HTML. */
const REQUEST_ID_PATTERN = /name="request_id"\s+value="([^"]+)"/

/** Form or query fields; pairs can repeat a name. */
type RequestFields = Record<string, string> | string[][]

type OAuthRequest = {
  path: string
  method?: string
  query?: RequestFields
  form?: RequestFields
  json?: unknown
  /** A raw body, for one the form and JSON fields cannot express. */
  body?: string
  headers?: Record<string, string>
  /** The address the rate limiters count. Each request gets its own by
   *  default, so no test meets the limit by accident. */
  clientIp?: string
}

export type RegisteredClient = { client_id: string; client_secret: string }

/** What an app sends to say who it is: a registered one its ID and secret, one
 *  with a metadata document only the document's address. */
type AppCredentials = { client_id: string; client_secret?: string }

export const DOCUMENT_URL = "https://app.example/oauth/client.json"
export const DOCUMENT_APP: AppCredentials = { client_id: DOCUMENT_URL }

/** Makes every document download return this app's document, with the given
 *  fields changed. The test file must mock the download module first:
 *  `vi.mock("../utils/fetch-public-json.js", { spy: true })`. */
export const serveAppDocument = (changedFields: Record<string, unknown> = {}): void => {
  vi.mocked(fetchPublicJson).mockResolvedValue({
    status: "loaded",
    json: {
      client_id: DOCUMENT_URL,
      client_name: "Example App",
      redirect_uris: ["http://localhost/callback"],
      token_endpoint_auth_method: "none",
      ...changedFields,
    },
  })
}

/** The parameters of a request /authorize accepts. */
export const authorizeParams = (client: AppCredentials): Record<string, string> => ({
  response_type: "code",
  client_id: client.client_id,
  redirect_uri: REDIRECT_URI,
  code_challenge: randomBytes(32).toString("base64url"),
  code_challenge_method: "S256",
})

/** The same parameters with a challenge whose verifier is known, so the code
 *  can be redeemed. */
export const startPkce = (
  client: AppCredentials,
): Record<string, string> & { code_verifier: string } => {
  const verifier = randomBytes(32).toString("base64url")
  return {
    ...authorizeParams(client),
    code_challenge: createHash("sha256").update(verifier).digest("base64url"),
    code_verifier: verifier,
  }
}

/** The same fields with `name` sent a second time. */
export const repeatField = (fields: Record<string, string>, name: string): string[][] => {
  const value = fields[name]

  if (value === undefined) throw new Error(`no field ${name} to repeat`)
  return [...Object.entries(fields), [name, value]]
}

export const omitField = (
  fields: Record<string, string>,
  omittedName: string,
): Record<string, string> => {
  return Object.fromEntries(Object.entries(fields).filter(([name]) => name !== omittedName))
}

export const readAnswer = async (
  response: Response,
): Promise<{ status: number; body: unknown }> => {
  return { status: response.status, body: await response.json() }
}

/** The answer to a request whose parameter is missing, repeated or
 *  malformed. */
export const parameterRefusal = (name: string): { status: number; body: unknown } => ({
  status: 400,
  body: {
    error: "invalid_request",
    error_description: `Invalid or missing parameter: ${name}`,
  },
})

export const startOAuthServer = async ({
  authToken = AUTH_TOKEN,
  serverUrl = LOCAL_SERVER_URL,
  memberSecrets = [],
  memberAccessByName = new Map(),
  serverIsReadOnly = false,
  cimdEnabled = true,
  signInsPageEnabled = true,
  installMethod,
  dbPath: existingDbPath,
}: {
  authToken?: string
  serverUrl?: URL
  memberSecrets?: ReadonlyArray<MemberSecret>
  memberAccessByName?: MemberAccessByName
  serverIsReadOnly?: boolean
  cimdEnabled?: boolean
  signInsPageEnabled?: boolean
  installMethod?: InstallMethod | undefined
  /** The database of a server started earlier in the test, to start again on
   *  what it stored. */
  dbPath?: string
} = {}) => {
  const dir = await mkdtemp(join(tmpdir(), "oauth-endpoint-test-"))
  // Vitest runs these callbacks newest first, so the server registered below
  // closes before its folder goes.
  onTestFinished(() => rm(dir, { recursive: true, force: true }))
  const dbPath = existingDbPath ?? join(dir, "oauth.db")
  const resolveClientIp = createClientIpResolver({
    trustForwardedHops: 1,
    trustCdnClientIpHeader: false,
  })
  const app = express()
  app.use(
    createOAuthRoutes({
      serverUrl,
      oauthProvider: createOAuthProvider({
        authToken,
        memberSecrets,
        dbPath,
        serverUrl,
        logger,
      }),
      serviceDocumentationUrl: "https://example.com",
      cimdEnabled,
      signInsPageEnabled,
      installMethod,
      memberAccessByName,
      serverIsReadOnly,
      resolveClientIp,
      logger,
    }),
  )
  app.use(createErrorHandler({ resolveClientIp }))
  const server = await new Promise<Server>((resolve) => {
    const listening = app.listen(0, () => resolve(listening))
  })
  onTestFinished(() => new Promise<void>((resolve) => server.close(() => resolve())))
  const serverAddress = server.address()

  if (!serverAddress || typeof serverAddress === "string") {
    throw new Error("expected a TCP address from a listening server")
  }
  const baseUrl = `http://localhost:${serverAddress.port}`
  // Counts the requests sent, so each one can get its own client IP.
  let requestsSent = 0

  const nextClientIp = (): string => {
    requestsSent += 1
    return `10.0.${Math.floor(requestsSent / 250)}.${(requestsSent % 250) + 1}`
  }

  const send = ({
    path,
    method,
    query,
    form,
    json,
    body,
    headers,
    clientIp = nextClientIp(),
  }: OAuthRequest): Promise<Response> => {
    const url = new URL(path, baseUrl)

    if (query) url.search = new URLSearchParams(query).toString()
    const hasBody = form !== undefined || json !== undefined
    return fetch(url, {
      method: method ?? (hasBody ? "POST" : "GET"),
      headers: {
        ...(form ? { "content-type": "application/x-www-form-urlencoded" } : {}),
        ...(json === undefined ? {} : { "content-type": "application/json" }),
        forwarded: `for=${clientIp}`,
        ...headers,
      },
      ...(form ? { body: new URLSearchParams(form).toString() } : {}),
      ...(json === undefined ? {} : { body: JSON.stringify(json) }),
      ...(body === undefined ? {} : { body }),
      redirect: "manual",
    })
  }

  const registerClient = async (
    redirectUris: ReadonlyArray<string> = [REDIRECT_URI],
    clientName?: string,
  ): Promise<RegisteredClient> => {
    const response = await send({
      path: "/register",
      json: { redirect_uris: redirectUris, client_name: clientName },
    })
    const { client_id, client_secret } = OAuthClientInformationFullSchema.parse(
      await response.json(),
    )

    if (!client_secret) throw new Error("registration returned no client_secret")
    return { client_id, client_secret }
  }

  /** Approves the consent page a successful /authorize answered, and returns
   *  the address the code was sent to. */
  const approveConsent = async (consentPage: Response): Promise<URL> => {
    const requestId = REQUEST_ID_PATTERN.exec(await consentPage.text())?.[1]

    if (!requestId) throw new Error("the answer is not a consent page")
    const decision = await send({
      path: "/oauth/decide",
      form: { request_id: requestId, token: authToken, action: "approve" },
    })
    const location = decision.headers.get("location")

    if (!location) throw new Error("the approval did not redirect")
    return new URL(location)
  }

  /** The fields that redeem a fresh authorization code at /token. */
  const obtainCodeGrant = async (client: AppCredentials): Promise<Record<string, string>> => {
    const { code_verifier, ...signIn } = startPkce(client)
    const consentPage = await send({ path: "/authorize", query: signIn })
    const code = (await approveConsent(consentPage)).searchParams.get("code")

    if (!code) throw new Error("the redirect carried no code")
    return { ...client, grant_type: "authorization_code", code, code_verifier }
  }

  /** The fields that use a fresh refresh token at /token. */
  const obtainRefreshGrant = async (
    client: AppCredentials,
  ): Promise<Record<string, string> & { refresh_token: string }> => {
    const response = await send({ path: "/token", form: await obtainCodeGrant(client) })
    const { refresh_token } = OAuthTokensSchema.parse(await response.json())

    if (!refresh_token) throw new Error("the code exchange returned no refresh token")
    return { ...client, grant_type: "refresh_token", refresh_token }
  }

  /** Opens the server's database file for one change. */
  const changeDatabase = (change: (db: Database.Database) => void): void => {
    const db = new Database(dbPath)
    change(db)
    db.close()
  }

  /** Makes every client lookup fail the way a damaged database would. */
  const breakClientLookups = (): void => {
    changeDatabase((db) => db.exec("DROP TABLE clients"))
  }

  const setSecretExpiry = (client: RegisteredClient, expiresAt: number): void => {
    changeDatabase((db) => {
      db.prepare(
        "UPDATE clients SET data = json_set(data, '$.client_secret_expires_at', ?) WHERE client_id = ?",
      ).run(expiresAt, client.client_id)
    })
  }

  return {
    baseUrl,
    dbPath,
    send,
    registerClient,
    approveConsent,
    obtainCodeGrant,
    obtainRefreshGrant,
    breakClientLookups,
    setSecretExpiry,
  }
}
