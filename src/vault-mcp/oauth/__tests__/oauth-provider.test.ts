import { describe, it, expect, onTestFinished, vi } from "vitest"
import { mkdtemp, rm } from "node:fs/promises"
import { join } from "node:path"
import { tmpdir } from "node:os"
import { createHmac } from "node:crypto"
import { setFlagsFromString } from "node:v8"
import { runInNewContext } from "node:vm"
import Database from "better-sqlite3"
import { DateTime } from "luxon"
import { OAuthError as SdkOAuthError, OAuthErrorCode } from "@modelcontextprotocol/server"
import { signJwt } from "../../../jwt.js"
import { OAuthError } from "../utils/oauth-error.js"
import { createOAuthProvider } from "../oauth-provider.js"
import type { RegisteredClient } from "../db/registrations-store.js"
import type { OAuthProvider } from "../oauth-provider.js"
import type { SignInApp } from "../sign-ins/pending-sign-ins.js"
import type { OAuthTokens } from "@modelcontextprotocol/server"
import { logger, type Logger } from "../../../logger.js"
import { recordingLogger, type LogCall } from "../../../__tests__/helpers/recording-logger.js"

const AUTH_TOKEN = "test-static-token"
const OTHER_AUTH_TOKEN = "rotated-static-token"
const TEST_URLS = { serverUrl: new URL("http://localhost:8000") }
// The claim values the provider is expected to mint and check for
// TEST_URLS — spelled out so a change to either derivation shows up here.
const TEST_ISSUER = "http://localhost:8000/"
const TEST_AUDIENCE = "http://localhost:8000/mcp"

// Mirrors the provider's storage-key derivation so tests can seed and
// inspect rows without importing production as its own oracle.
const refreshTokenKey = (token: string, secret = AUTH_TOKEN): string => {
  return (
    "hmac-sha256:" + createHmac("sha256", secret).update(`refresh-token:${token}`).digest("hex")
  )
}

const storedRefreshTokenKeys = (db: Database.Database): string[] => {
  return db
    .prepare<[], { token: string }>("SELECT token FROM refresh_tokens ORDER BY token")
    .all()
    .map((refreshTokenRow) => refreshTokenRow.token)
}

const storedRevokedTokens = (db: Database.Database): string[] => {
  return db
    .prepare<[], { token: string }>("SELECT token FROM revoked_tokens ORDER BY token")
    .all()
    .map((revokedTokenRow) => revokedTokenRow.token)
}

// The verifier and challenge pair of RFC 7636 appendix B. Every test sign-in
// starts with the challenge, so every code is redeemed with the verifier.
const TEST_VERIFIER = "dBjftJeZ4CVP-mB92K27uhbUJU1p1r_wW1gFWFOEjXk"
const TEST_CHALLENGE = "E9Melhoa2OwvFrEMTJguCHaoeK1t8URWbuGJSstw-cM"

/** What every test sign-in asks for, unless the test is about one part. */
const SIGN_IN_REQUEST = {
  redirectUri: "https://example.com/cb",
  codeChallenge: TEST_CHALLENGE,
  state: undefined,
  resource: undefined,
}

const decodeJwtPayload = (token: string): Record<string, unknown> => {
  const [, body] = token.split(".")

  if (!body) throw new Error("token has no payload segment")
  const decoded: unknown = JSON.parse(Buffer.from(body, "base64url").toString())

  if (typeof decoded !== "object" || decoded === null) {
    throw new Error("token payload is not an object")
  }
  return { ...decoded }
}

/** The ID of the sign-in an access token was issued for. */
const decodeSignInId = (accessToken: string): string => {
  const { sub } = decodeJwtPayload(accessToken)

  if (typeof sub !== "string") throw new Error("token names no sign-in")
  return sub
}

/** An app with a metadata document. Nothing is stored for it before it signs in. */
const DOCUMENT_APP: SignInApp = {
  id: "https://app.example/client.json",
  name: "Example App",
  publishedBy: "app.example",
}

/** The app a person approves when `client` starts a sign-in. */
const toApp = (client: RegisteredClient): SignInApp => {
  return { id: client.client_id, name: client.client_name, publishedBy: undefined }
}

const exchangeRefreshToken = (
  oauth: OAuthProvider,
  client: RegisteredClient,
  refreshToken: string,
  { scopes, resource }: { scopes?: string[]; resource?: URL } = {},
): OAuthTokens => {
  return oauth.exchangeRefreshToken({ appId: client.client_id, refreshToken, scopes, resource })
}

const exchangeAuthorizationCode = (
  oauth: OAuthProvider,
  client: RegisteredClient,
  code: string,
  { codeVerifier = TEST_VERIFIER, resource }: { codeVerifier?: string; resource?: URL } = {},
): OAuthTokens => {
  return oauth.exchangeAuthorizationCode({
    appId: client.client_id,
    code,
    codeVerifier,
    resource,
  })
}

/** Approves a pending request, with MCP_AUTH_TOKEN by default, and returns
 *  the code it issues. */
const approveConsent = (
  oauth: OAuthProvider,
  requestId: string,
  {
    submittedToken = AUTH_TOKEN,
    reqLogger = logger,
  }: { submittedToken?: string; reqLogger?: Logger } = {},
): string => {
  const outcome = oauth.approveRequest({ requestId, submittedToken }, reqLogger)

  if (outcome.status !== "approved") throw new Error("the submitted token was refused")
  return outcome.code
}

/** Runs the real consent → code → token flow and returns the issued tokens. */
const issueTokens = (oauth: OAuthProvider, client: RegisteredClient): OAuthTokens => {
  const code = approveConsent(oauth, startAuthFlow(oauth, client))
  return exchangeAuthorizationCode(oauth, client, code)
}

const issuedRefreshToken = (oauth: OAuthProvider, client: RegisteredClient): string => {
  const tokens = issueTokens(oauth, client)

  if (!tokens.refresh_token) throw new Error("no refresh token issued")
  return tokens.refresh_token
}

const seedClient = (db: Database.Database, clientId = "test-client"): RegisteredClient => {
  const client: RegisteredClient = {
    client_id: clientId,
    client_id_issued_at: DateTime.now().toUnixInteger(),
    client_secret: "test-secret",
    client_secret_expires_at: 0,
    redirect_uris: ["https://example.com/cb"],
    token_endpoint_auth_method: "none",
    grant_types: ["authorization_code", "refresh_token"],
    response_types: ["code"],
  }
  db.prepare("INSERT INTO clients (client_id, data) VALUES (?, ?)").run(
    client.client_id,
    JSON.stringify(client),
  )
  return client
}

const seedRevokedToken = (
  db: Database.Database,
  token: string,
  revokedAt = DateTime.now().toUnixInteger(),
): void => {
  db.prepare("INSERT INTO revoked_tokens (token, revoked_at) VALUES (?, ?)").run(token, revokedAt)
}

const seedRefreshToken = (
  db: Database.Database,
  token: string,
  clientId: string,
  scopes: string[],
  expiresAt: number,
): void => {
  db.prepare(
    "INSERT INTO refresh_tokens (token, client_id, scopes, expires_at) VALUES (?, ?, ?, ?)",
  ).run(refreshTokenKey(token), clientId, scopes.join(" "), expiresAt)
}

const seedConsumedToken = (
  db: Database.Database,
  token: string,
  clientId: string,
  expiresAt: number,
): void => {
  db.prepare(
    "INSERT INTO consumed_refresh_tokens (token, client_id, expires_at) VALUES (?, ?, ?)",
  ).run(refreshTokenKey(token), clientId, expiresAt)
}

const storedRevokedClients = (
  db: Database.Database,
): { client_id: string; revoked_at: number }[] => {
  return db
    .prepare<[], { client_id: string; revoked_at: number }>(
      "SELECT client_id, revoked_at FROM revoked_clients ORDER BY client_id",
    )
    .all()
}

describe("OAuth client authentication metadata", () => {
  const createClientTest = async () => {
    const dir = await mkdtemp(join(tmpdir(), "oauth-client-metadata-"))
    const dbPath = join(dir, "oauth.db")
    const oauth = createOAuthProvider({
      ...TEST_URLS,
      memberSecrets: [],
      authToken: AUTH_TOKEN,
      dbPath,
      logger,
    })
    const db = new Database(dbPath)
    onTestFinished(async () => {
      db.close()
      await rm(dir, { recursive: true, force: true })
    })
    return { oauth, db }
  }

  it.each([
    { label: "none", method: "none" },
    { label: "client_secret_post", method: "client_secret_post" },
    { label: "absent", method: undefined },
  ])(
    "returns and persists client_secret_post when the requested method is $label",
    async ({ method }) => {
      const { oauth, db } = await createClientTest()
      const client = oauth.registerClient({
        redirect_uris: ["https://example.com/cb"],
        ...(method ? { token_endpoint_auth_method: method } : {}),
      })

      expect(client.token_endpoint_auth_method).toBe("client_secret_post")
      expect(client.client_secret).toMatch(/^[a-f0-9]{64}$/)
      expect(client.client_secret_expires_at).toBe(0)
      expect(
        db.prepare("SELECT data FROM clients WHERE client_id = ?").get(client.client_id),
      ).toEqual({
        data: JSON.stringify(client),
      })
      expect(oauth.getClient(client.client_id)).toEqual(client)
    },
  )

  it("rejects a secretless client row as not found", async () => {
    const { oauth, db } = await createClientTest()
    const secretless = {
      client_id: "no-secret-client",
      client_id_issued_at: DateTime.now().toUnixInteger(),
      redirect_uris: ["https://example.com/cb"],
      token_endpoint_auth_method: "none",
      grant_types: ["authorization_code"],
      response_types: ["code"],
    }
    db.prepare("INSERT INTO clients (client_id, data) VALUES (?, ?)").run(
      secretless.client_id,
      JSON.stringify(secretless),
    )

    expect(oauth.getClient(secretless.client_id)).toBeUndefined()
  })

  it("reads a client whose registration names no sign-in method, and rewrites neither it nor its tokens", async () => {
    const { oauth, db } = await createClientTest()
    const legacy = seedClient(db)
    seedRefreshToken(db, "existing-refresh", legacy.client_id, ["vault"], 9_999_999_999)
    const storedTokens = db.prepare("SELECT * FROM refresh_tokens").all()

    expect(oauth.getClient(legacy.client_id)).toEqual(legacy)
    expect(
      db.prepare("SELECT data FROM clients WHERE client_id = ?").get(legacy.client_id),
    ).toEqual({
      data: JSON.stringify(legacy),
    })
    expect(db.prepare("SELECT * FROM refresh_tokens").all()).toEqual(storedTokens)
  })
})

describe("OAuth refresh token sliding expiry", () => {
  // Matches production's REFRESH_TOKEN_TTL_S — test-owned so the test
  // catches a production change and avoids calendar-vs-seconds DST drift.
  const REFRESH_TOKEN_TTL_S = 60 * 24 * 60 * 60

  const createSlidingExpiryTest = async () => {
    const dir = await mkdtemp(join(tmpdir(), "oauth-test-"))
    const dbPath = join(dir, "oauth.db")
    const oauth = createOAuthProvider({
      ...TEST_URLS,
      memberSecrets: [],
      authToken: AUTH_TOKEN,
      dbPath,
      logger,
    })
    const db = new Database(dbPath)
    const client = seedClient(db)
    onTestFinished(async () => {
      db.close()
      await rm(dir, { recursive: true, force: true })
    })
    return { oauth, db, client }
  }

  it("accepts a refresh token used within the 60-day window", async () => {
    const { oauth, db, client } = await createSlidingExpiryTest()
    seedRefreshToken(
      db,
      "fresh-token",
      client.client_id,
      ["vault"],
      DateTime.now().plus({ days: 60 }).toUnixInteger(),
    )

    const tokens = exchangeRefreshToken(oauth, client, "fresh-token")

    if (!tokens.refresh_token) throw new Error("no refresh token issued")
    expect(tokens.refresh_token).not.toBe("fresh-token")
    expect(tokens.scope).toBe("vault")
  })

  it("rejects a refresh token past its expires_at", async () => {
    const { oauth, db, client } = await createSlidingExpiryTest()
    seedRefreshToken(
      db,
      "expired-token",
      client.client_id,
      ["vault"],
      DateTime.now().minus({ seconds: 1 }).toUnixInteger(),
    )

    expect(() => exchangeRefreshToken(oauth, client, "expired-token")).toThrow(
      new OAuthError("invalid_grant", "Refresh token expired or invalid"),
    )
  })

  it("removes an expired token from the DB on read", async () => {
    const { oauth, db, client } = await createSlidingExpiryTest()
    seedRefreshToken(
      db,
      "expired-token",
      client.client_id,
      ["vault"],
      DateTime.now().minus({ seconds: 1 }).toUnixInteger(),
    )

    expect(() => exchangeRefreshToken(oauth, client, "expired-token")).toThrow(
      new OAuthError("invalid_grant", "Refresh token expired or invalid"),
    )

    expect(storedRefreshTokenKeys(db)).toEqual([])
  })

  it("rotates to a new token with a fresh 60-day window on use", async () => {
    const { oauth, db, client } = await createSlidingExpiryTest()
    // Seeded far from a fresh window so a rotated token that inherited
    // this expiry would miss the assertion below by ~59 days.
    seedRefreshToken(
      db,
      "first-token",
      client.client_id,
      ["vault"],
      DateTime.now().plus({ days: 1 }).toUnixInteger(),
    )

    const tokens = exchangeRefreshToken(oauth, client, "first-token")
    const newToken = tokens.refresh_token

    if (!newToken) throw new Error("no refresh token issued")

    const row = db
      .prepare<[string], { expires_at: number }>(
        "SELECT expires_at FROM refresh_tokens WHERE token = ?",
      )
      .get(refreshTokenKey(newToken))

    if (!row) throw new Error("rotated refresh token was not stored")

    // The new token's expires_at should be ~60 days from "now" — i.e.
    // a fresh window, not inherited from the old token's expires_at.
    const expected = DateTime.now().plus({ seconds: REFRESH_TOKEN_TTL_S }).toUnixInteger()
    expect(row.expires_at).toBeGreaterThanOrEqual(expected - 5)
    expect(row.expires_at).toBeLessThanOrEqual(expected + 5)
  })

  it("invalidates the old token after rotation (single-use)", async () => {
    const { oauth, db, client } = await createSlidingExpiryTest()
    seedRefreshToken(
      db,
      "first-token",
      client.client_id,
      ["vault"],
      DateTime.now().plus({ days: 60 }).toUnixInteger(),
    )

    exchangeRefreshToken(oauth, client, "first-token")

    expect(() => exchangeRefreshToken(oauth, client, "first-token")).toThrow(
      new OAuthError("invalid_grant", "Refresh token expired or invalid"),
    )
  })

  it("treats a row with expires_at=0 as expired (migration default)", async () => {
    const { oauth, db, client } = await createSlidingExpiryTest()
    seedRefreshToken(db, "pre-migration-token", client.client_id, ["vault"], 0)

    expect(() => exchangeRefreshToken(oauth, client, "pre-migration-token")).toThrow(
      new OAuthError("invalid_grant", "Refresh token expired or invalid"),
    )
  })

  it("rejects a non-existent refresh token", async () => {
    const { oauth, client } = await createSlidingExpiryTest()
    expect(() => exchangeRefreshToken(oauth, client, "never-existed")).toThrow(
      new OAuthError("invalid_grant", "Refresh token expired or invalid"),
    )
  })
})

describe("OAuth refresh token schema migration", () => {
  const createMigrationTest = async () => {
    const dir = await mkdtemp(join(tmpdir(), "oauth-migration-test-"))
    const dbPath = join(dir, "oauth.db")
    onTestFinished(async () => {
      await rm(dir, { recursive: true, force: true })
    })
    return { dbPath }
  }

  it("adds expires_at to a pre-sliding-expiry refresh_tokens table", async () => {
    const { dbPath } = await createMigrationTest()
    const oldDb = new Database(dbPath)
    oldDb.exec(`
      CREATE TABLE refresh_tokens (
        token TEXT PRIMARY KEY,
        client_id TEXT NOT NULL,
        scopes TEXT NOT NULL
      );
    `)
    oldDb.close()

    createOAuthProvider({
      ...TEST_URLS,
      memberSecrets: [],
      authToken: AUTH_TOKEN,
      dbPath,
      logger,
    })

    const db = new Database(dbPath)
    onTestFinished(() => {
      db.close()
    })
    const columns = db
      .prepare<[], { name: string }>("SELECT name FROM pragma_table_info('refresh_tokens')")
      .all()
    expect(columns.map((column) => column.name)).toEqual([
      "token",
      "client_id",
      "scopes",
      "expires_at",
      "server_token_fingerprint",
    ])
  })

  it("clears raw refresh tokens written by a version that stored them in plaintext", async () => {
    const { dbPath } = await createMigrationTest()
    const oldDb = new Database(dbPath)
    oldDb.exec(`
      CREATE TABLE refresh_tokens (
        token TEXT PRIMARY KEY,
        client_id TEXT NOT NULL,
        scopes TEXT NOT NULL,
        expires_at INTEGER NOT NULL
      );
    `)
    oldDb
      .prepare(
        "INSERT INTO refresh_tokens (token, client_id, scopes, expires_at) VALUES (?, ?, ?, ?)",
      )
      .run(
        "legacy-token",
        "legacy-client",
        "vault",
        DateTime.now().plus({ days: 60 }).toUnixInteger(),
      )
    oldDb.close()

    createOAuthProvider({
      ...TEST_URLS,
      memberSecrets: [],
      authToken: AUTH_TOKEN,
      dbPath,
      logger,
    })

    const db = new Database(dbPath)
    onTestFinished(() => {
      db.close()
    })
    expect(storedRefreshTokenKeys(db)).toEqual([])
  })

  it("clears raw refresh tokens written after a rollback beside keyed rows it keeps", async () => {
    const { dbPath } = await createMigrationTest()
    createOAuthProvider({
      ...TEST_URLS,
      memberSecrets: [],
      authToken: AUTH_TOKEN,
      dbPath,
      logger,
    })
    const db = new Database(dbPath)
    onTestFinished(() => {
      db.close()
    })
    const client = seedClient(db)
    seedRefreshToken(
      db,
      "keyed-token",
      client.client_id,
      ["vault"],
      DateTime.now().plus({ days: 60 }).toUnixInteger(),
    )
    db.prepare(
      "INSERT INTO refresh_tokens (token, client_id, scopes, expires_at) VALUES (?, ?, ?, ?)",
    ).run(
      "raw-token-from-rollback",
      client.client_id,
      "vault",
      DateTime.now().plus({ days: 60 }).toUnixInteger(),
    )

    const reopened = createOAuthProvider({
      ...TEST_URLS,
      memberSecrets: [],
      authToken: AUTH_TOKEN,
      dbPath,
      logger,
    })

    expect(storedRefreshTokenKeys(db)).toEqual([refreshTokenKey("keyed-token")])
    const tokens = exchangeRefreshToken(reopened, client, "keyed-token")
    expect(tokens.scope).toBe("vault")
  })

  it("logs oauth_refresh_tokens_cleared when clearing raw tokens", async () => {
    const { dbPath } = await createMigrationTest()
    const oldDb = new Database(dbPath)
    oldDb.exec(`
      CREATE TABLE refresh_tokens (
        token TEXT PRIMARY KEY,
        client_id TEXT NOT NULL,
        scopes TEXT NOT NULL,
        expires_at INTEGER NOT NULL
      );
    `)
    oldDb
      .prepare(
        "INSERT INTO refresh_tokens (token, client_id, scopes, expires_at) VALUES (?, ?, ?, ?)",
      )
      .run(
        "legacy-token",
        "legacy-client",
        "vault",
        DateTime.now().plus({ days: 60 }).toUnixInteger(),
      )
    oldDb.close()

    const logs: LogCall[] = []
    const testLogger = recordingLogger(logs)
    createOAuthProvider({
      ...TEST_URLS,
      memberSecrets: [],
      authToken: AUTH_TOKEN,
      dbPath,
      logger: testLogger,
    })

    const event = logs.find((log) => log.message === "oauth_refresh_tokens_cleared")
    expect(event).toEqual({
      level: "info",
      message: "oauth_refresh_tokens_cleared",
      data: { component: "oauth", reason: "plaintext_rows", rows: 1 },
    })
  })

  it("keeps keyed refresh tokens when the provider is re-opened", async () => {
    const { dbPath } = await createMigrationTest()
    createOAuthProvider({
      ...TEST_URLS,
      memberSecrets: [],
      authToken: AUTH_TOKEN,
      dbPath,
      logger,
    })
    const db = new Database(dbPath)
    onTestFinished(() => {
      db.close()
    })
    const client = seedClient(db)
    seedRefreshToken(
      db,
      "live-token",
      client.client_id,
      ["vault"],
      DateTime.now().plus({ days: 60 }).toUnixInteger(),
    )

    const reopened = createOAuthProvider({
      ...TEST_URLS,
      memberSecrets: [],
      authToken: AUTH_TOKEN,
      dbPath,
      logger,
    })

    expect(storedRefreshTokenKeys(db)).toEqual([refreshTokenKey("live-token")])
    const tokens = exchangeRefreshToken(reopened, client, "live-token")
    expect(tokens.scope).toBe("vault")
  })
})

// The second DB connection (`db`) is for seeding test state (revoked tokens)
// without going through the provider's API — isolating what we're testing.
describe("verifyAccessToken", () => {
  const createVerifyTokenTest = async () => {
    const dir = await mkdtemp(join(tmpdir(), "verify-token-test-"))
    const dbPath = join(dir, "oauth.db")
    const oauth = createOAuthProvider({
      ...TEST_URLS,
      memberSecrets: [],
      authToken: AUTH_TOKEN,
      dbPath,
      logger,
    })
    const db = new Database(dbPath)
    onTestFinished(async () => {
      db.close()
      await rm(dir, { recursive: true, force: true })
    })
    return { oauth, db }
  }

  it("accepts the static auth token", async () => {
    const { oauth } = await createVerifyTokenTest()
    const result = await oauth.verifyAccessToken(AUTH_TOKEN)
    expect(result).toEqual({
      token: AUTH_TOKEN,
      clientId: "static",
      scopes: ["vault"],
      expiresAt: expect.any(Number),
    })
  })

  it("gives the static token a future expiresAt so requireBearerAuth accepts it", async () => {
    const { oauth } = await createVerifyTokenTest()
    const result = await oauth.verifyAccessToken(AUTH_TOKEN)

    // requireBearerAuth rejects any AuthInfo where expiresAt is not a number,
    // or is in the past. The static token must carry a future numeric expiry.
    if (!result.expiresAt) throw new Error("expiresAt missing")
    expect(result.expiresAt).toBeGreaterThan(DateTime.now().toUnixInteger())
  })

  it("returns correct auth info for a valid JWT", async () => {
    const { oauth, db } = await createVerifyTokenTest()
    seedClient(db, "client-123")
    const expiresAt = DateTime.now().plus({ hours: 1 }).toUnixInteger()
    const token = signJwt(
      {
        sub: "client-123",
        scope: "vault",
        exp: expiresAt,
        iss: TEST_ISSUER,
        aud: TEST_AUDIENCE,
      },
      AUTH_TOKEN,
    )

    expect(await oauth.verifyAccessToken(token)).toEqual({
      token,
      clientId: "client-123",
      scopes: ["vault"],
      expiresAt,
    })
  })

  it("parses multiple scopes from JWT scope claim", async () => {
    const { oauth, db } = await createVerifyTokenTest()
    seedClient(db, "client-456")
    const token = signJwt(
      {
        sub: "client-456",
        scope: "vault read write",
        exp: DateTime.now().plus({ hours: 1 }).toUnixInteger(),
        iss: TEST_ISSUER,
        aud: TEST_AUDIENCE,
      },
      AUTH_TOKEN,
    )

    const result = await oauth.verifyAccessToken(token)
    expect(result.scopes).toEqual(["vault", "read", "write"])
  })

  it("returns empty scopes when JWT scope claim is empty", async () => {
    const { oauth, db } = await createVerifyTokenTest()
    seedClient(db, "client-789")
    const token = signJwt(
      {
        sub: "client-789",
        scope: "",
        exp: DateTime.now().plus({ hours: 1 }).toUnixInteger(),
        iss: TEST_ISSUER,
        aud: TEST_AUDIENCE,
      },
      AUTH_TOKEN,
    )

    const result = await oauth.verifyAccessToken(token)
    expect(result.scopes).toEqual([])
  })

  it("rejects a revoked JWT", async () => {
    const { oauth, db } = await createVerifyTokenTest()
    const token = signJwt(
      {
        sub: "client-123",
        scope: "vault",
        exp: DateTime.now().plus({ hours: 1 }).toUnixInteger(),
        iss: TEST_ISSUER,
        aud: TEST_AUDIENCE,
      },
      AUTH_TOKEN,
    )
    seedRevokedToken(db, token)

    await expect(oauth.verifyAccessToken(token)).rejects.toThrow(
      new SdkOAuthError(OAuthErrorCode.InvalidToken, "Token has been revoked"),
    )
  })

  it("rejects a revoked JWT re-sent with padding appended to its signature", async () => {
    const { oauth, db } = await createVerifyTokenTest()
    const token = signJwt(
      {
        sub: "client-123",
        scope: "vault",
        exp: DateTime.now().plus({ hours: 1 }).toUnixInteger(),
        iss: TEST_ISSUER,
        aud: TEST_AUDIENCE,
      },
      AUTH_TOKEN,
    )
    seedRevokedToken(db, token)

    // The padded copy is a string the revocation list does not hold, so the
    // signature check is what must reject it.
    await expect(oauth.verifyAccessToken(`${token}=`)).rejects.toThrow(
      new SdkOAuthError(OAuthErrorCode.InvalidToken, "Token expired or invalid"),
    )
  })

  it("rejects an expired JWT", async () => {
    const { oauth } = await createVerifyTokenTest()
    const token = signJwt(
      {
        sub: "client-123",
        scope: "vault",
        exp: DateTime.now().minus({ seconds: 10 }).toUnixInteger(),
        iss: TEST_ISSUER,
        aud: TEST_AUDIENCE,
      },
      AUTH_TOKEN,
    )

    await expect(oauth.verifyAccessToken(token)).rejects.toThrow(
      new SdkOAuthError(OAuthErrorCode.InvalidToken, "Token expired or invalid"),
    )
  })

  it("rejects a garbage token", async () => {
    const { oauth } = await createVerifyTokenTest()
    await expect(oauth.verifyAccessToken("not-a-jwt-not-the-static-token")).rejects.toThrow(
      new SdkOAuthError(OAuthErrorCode.InvalidToken, "Token expired or invalid"),
    )
  })
})

const setupAuditTest = async (
  serverUrl = TEST_URLS.serverUrl,
): Promise<{
  logs: LogCall[]
  testLogger: Logger
  oauth: OAuthProvider
  db: Database.Database
  client: RegisteredClient
}> => {
  const dir = await mkdtemp(join(tmpdir(), "oauth-audit-test-"))
  const dbPath = join(dir, "oauth.db")
  const logs: LogCall[] = []
  const testLogger = recordingLogger(logs)
  const oauth = createOAuthProvider({
    serverUrl,
    memberSecrets: [],
    authToken: AUTH_TOKEN,
    dbPath,
    logger: testLogger,
  })
  const db = new Database(dbPath)
  const client = seedClient(db)
  onTestFinished(async () => {
    db.close()
    await rm(dir, { recursive: true, force: true })
  })
  return { logs, testLogger, oauth, db, client }
}

describe("OAuth audit logging", () => {
  it("caps repeated refresh scopes in logs without truncating the grant", async () => {
    const { logs, oauth, client } = await setupAuditTest()
    const refreshToken = issuedRefreshToken(oauth, client)
    const scopes = Array.from({ length: 1_000 }, () => "vault")
    logs.length = 0

    const tokens = exchangeRefreshToken(oauth, client, refreshToken, { scopes })

    expect(tokens.scope).toBe(scopes.join(" "))
    expect(logs).toEqual([
      {
        level: "info",
        message: "oauth_token_refreshed",
        data: {
          component: "oauth",
          clientId: client.client_id,
          signInId: decodeSignInId(tokens.access_token),
          scopes: "vault ".repeat(42) + "vau…",
        },
      },
    ])
  })
  it("logs oauth_client_registered on dynamic client registration", async () => {
    const { logs, oauth } = await setupAuditTest()

    const registered = oauth.registerClient({
      client_name: "Audit Test Client",
      redirect_uris: ["https://example.com/cb"],
      grant_types: ["authorization_code"],
      response_types: ["code"],
      token_endpoint_auth_method: "none",
    })

    const event = logs.find((log) => log.message === "oauth_client_registered")

    if (!event) throw new Error("expected oauth_client_registered log event")
    expect(event).toEqual({
      level: "info",
      message: "oauth_client_registered",
      data: {
        component: "oauth",
        clientId: registered.client_id,
        clientName: "Audit Test Client",
      },
    })
  })

  it("logs oauth_code_exchanged on successful authorization code exchange", async () => {
    const { logs, testLogger, oauth, client } = await setupAuditTest()
    const requestId = startAuthFlow(oauth, client)
    const code = approveConsent(oauth, requestId, {
      reqLogger: testLogger.child({ clientId: client.client_id }),
    })
    logs.length = 0

    const tokens = exchangeAuthorizationCode(oauth, client, code)

    const event = logs.find((log) => log.message === "oauth_code_exchanged")

    if (!event) throw new Error("expected oauth_code_exchanged log event")
    expect(event).toEqual({
      level: "info",
      message: "oauth_code_exchanged",
      data: {
        component: "oauth",
        clientId: client.client_id,
        signInId: decodeSignInId(tokens.access_token),
        clientName: null,
        scopes: "vault",
      },
    })
  })

  it("logs oauth_code_exchange_failed when auth code is invalid", async () => {
    const { logs, oauth, client } = await setupAuditTest()

    expect(() => exchangeAuthorizationCode(oauth, client, "bogus-code")).toThrow(
      new OAuthError("invalid_grant", "Authorization code expired or invalid"),
    )

    const event = logs.find((log) => log.message === "oauth_code_exchange_failed")

    if (!event) throw new Error("expected oauth_code_exchange_failed log event")
    expect(event).toEqual({
      level: "warn",
      message: "oauth_code_exchange_failed",
      data: { component: "oauth", reason: "expired_or_invalid" },
    })
  })

  it("logs oauth_code_exchange_failed when another client redeems the code", async () => {
    const { logs, testLogger, oauth, db, client } = await setupAuditTest()
    const otherClient = seedClient(db, "other-client")
    const requestId = startAuthFlow(oauth, client)
    const code = approveConsent(oauth, requestId, { reqLogger: testLogger })
    logs.length = 0

    expect(() => exchangeAuthorizationCode(oauth, otherClient, code)).toThrow(
      new OAuthError("invalid_grant", "Authorization code expired or invalid"),
    )

    expect(logs).toEqual([
      {
        level: "warn",
        message: "oauth_code_exchange_failed",
        data: {
          component: "oauth",
          reason: "issued_to_another_client",
          clientId: "test-client",
          presenterClientId: "other-client",
        },
      },
    ])
  })

  it("logs oauth_code_exchange_failed when the verifier does not match", async () => {
    const { logs, oauth, client } = await setupAuditTest()
    const code = approveConsent(oauth, startAuthFlow(oauth, client))
    logs.length = 0

    expect(() => {
      return exchangeAuthorizationCode(oauth, client, code, { codeVerifier: "wrong-verifier" })
    }).toThrow(new OAuthError("invalid_grant", "code_verifier does not match the challenge"))

    expect(logs).toEqual([
      {
        level: "warn",
        message: "oauth_code_exchange_failed",
        data: { component: "oauth", reason: "wrong_verifier", clientId: client.client_id },
      },
    ])
  })

  it("saves no refresh token when the sign-in's row disappears during a renewal", async () => {
    const { logs, oauth, db, client } = await setupAuditTest()
    const tokens = issueTokens(oauth, client)

    if (!tokens.refresh_token) throw new Error("no refresh token issued")
    const { refresh_token: refreshToken } = tokens
    // Deletes the row after the renewal has found it, which only another process
    // with the database open could do.
    db.exec(`
      CREATE TRIGGER delete_sign_in AFTER INSERT ON refresh_tokens
      BEGIN DELETE FROM clients WHERE client_id = NEW.client_id; END;
    `)
    logs.length = 0

    expect(() => exchangeRefreshToken(oauth, client, refreshToken)).toThrow(
      new OAuthError("invalid_grant", "The sign-in no longer exists"),
    )

    expect(db.prepare("SELECT * FROM refresh_tokens").all()).toEqual([])
    expect(logs).toEqual([
      {
        level: "warn",
        message: "oauth_token_not_saved",
        data: {
          component: "oauth",
          reason: "sign_in_removed",
          signInId: decodeSignInId(tokens.access_token),
        },
      },
    ])
  })

  it("logs oauth_token_refreshed on successful refresh", async () => {
    const { logs, oauth, db, client } = await setupAuditTest()
    seedRefreshToken(
      db,
      "audit-refresh",
      client.client_id,
      ["vault"],
      DateTime.now().plus({ days: 60 }).toUnixInteger(),
    )
    logs.length = 0

    const tokens = exchangeRefreshToken(oauth, client, "audit-refresh")

    const event = logs.find((log) => log.message === "oauth_token_refreshed")

    if (!event) throw new Error("expected oauth_token_refreshed log event")
    expect(event).toEqual({
      level: "info",
      message: "oauth_token_refreshed",
      data: {
        component: "oauth",
        clientId: client.client_id,
        signInId: decodeSignInId(tokens.access_token),
        scopes: "vault",
      },
    })
  })

  it("logs oauth_token_refresh_failed when refresh token is invalid", async () => {
    const { logs, oauth, client } = await setupAuditTest()

    expect(() => exchangeRefreshToken(oauth, client, "nonexistent")).toThrow(
      new OAuthError("invalid_grant", "Refresh token expired or invalid"),
    )

    const event = logs.find((log) => log.message === "oauth_token_refresh_failed")

    if (!event) throw new Error("expected oauth_token_refresh_failed log event")
    expect(event).toEqual({
      level: "warn",
      message: "oauth_token_refresh_failed",
      data: {
        component: "oauth",
        reason: "expired_or_invalid",
        clientId: client.client_id,
      },
    })
  })

  it("logs oauth_token_revoked with the client and an unknown token type when nothing matched", async () => {
    const { logs, oauth, client } = await setupAuditTest()

    oauth.revokeToken({ appId: client.client_id, token: "some-token" })

    expect(logs.filter((log) => log.message === "oauth_token_revoked")).toEqual([
      {
        level: "info",
        message: "oauth_token_revoked",
        data: {
          component: "oauth",
          clientId: client.client_id,
          tokenType: "unknown",
        },
      },
    ])
  })

  it("logs oauth_token_rejected when a revoked token is verified", async () => {
    const { logs, oauth, db, client } = await setupAuditTest()
    const validJwt = signJwt(
      {
        sub: client.client_id,
        scope: "vault",
        exp: DateTime.now().plus({ hours: 1 }).toUnixInteger(),
        iss: TEST_ISSUER,
        aud: TEST_AUDIENCE,
      },
      AUTH_TOKEN,
    )
    seedRevokedToken(db, validJwt)

    await expect(oauth.verifyAccessToken(validJwt)).rejects.toThrow(
      new SdkOAuthError(OAuthErrorCode.InvalidToken, "Token has been revoked"),
    )

    const event = logs.find((log) => log.message === "oauth_token_rejected")

    if (!event) throw new Error("expected oauth_token_rejected log event")
    expect(event).toEqual({
      level: "warn",
      message: "oauth_token_rejected",
      data: { component: "oauth", reason: "revoked" },
    })
  })

  it("logs oauth_token_rejected when a token's sign-in is not stored", async () => {
    const { logs, oauth } = await setupAuditTest()
    const validJwt = signJwt(
      {
        sub: "sign-in-of-a-deleted-database",
        scope: "vault",
        exp: DateTime.now().plus({ hours: 1 }).toUnixInteger(),
        iss: TEST_ISSUER,
        aud: TEST_AUDIENCE,
      },
      AUTH_TOKEN,
    )

    await expect(oauth.verifyAccessToken(validJwt)).rejects.toStrictEqual(
      new SdkOAuthError(OAuthErrorCode.InvalidToken, "Token expired or invalid"),
    )

    expect(logs.filter(({ message }) => message === "oauth_token_rejected")).toEqual([
      {
        level: "warn",
        message: "oauth_token_rejected",
        data: {
          component: "oauth",
          reason: "sign_in_not_stored",
          signInId: "sign-in-of-a-deleted-database",
        },
      },
    ])
  })

  it("logs oauth_consent_approved on consent approval", async () => {
    const { logs, testLogger, oauth, client } = await setupAuditTest()
    const requestId = startAuthFlow(oauth, client)
    const consentLogger = testLogger.child({
      clientIp: "127.0.0.1",
      requestId,
      clientId: client.client_id,
    })

    approveConsent(oauth, requestId, { reqLogger: consentLogger })

    const event = logs.find((log) => log.message === "oauth_consent_approved")

    if (!event) throw new Error("expected oauth_consent_approved log event")
    expect(event).toEqual({
      level: "info",
      message: "oauth_consent_approved",
      data: {
        clientIp: "127.0.0.1",
        requestId,
        clientId: client.client_id,
      },
    })
  })

  it("logs oauth_consent_approve_failed when no pending request exists", async () => {
    const { logs, testLogger, oauth } = await setupAuditTest()
    const reqLogger = testLogger.child({ requestId: "nonexistent" })

    expect(() => {
      oauth.approveRequest({ requestId: "nonexistent", submittedToken: AUTH_TOKEN }, reqLogger)
    }).toThrow(new Error("No pending request"))

    const event = logs.find((log) => log.message === "oauth_consent_approve_failed")

    if (!event) throw new Error("expected oauth_consent_approve_failed log event")
    expect(event).toEqual({
      level: "warn",
      message: "oauth_consent_approve_failed",
      data: { requestId: "nonexistent", reason: "no_pending_request" },
    })
  })
})

/** Starts an authorization flow and returns its request ID. */
const startAuthFlow = (oauth: OAuthProvider, client: RegisteredClient): string => {
  return oauth.startAuthorization({ app: toApp(client), request: SIGN_IN_REQUEST })
}

describe("OAuth authorization code client binding", () => {
  it("leaves a code another client presented redeemable by the client it was issued to", async () => {
    const { testLogger, oauth, db, client } = await setupAuditTest()
    const otherClient = seedClient(db, "other-client")
    const requestId = startAuthFlow(oauth, client)
    const code = approveConsent(oauth, requestId, { reqLogger: testLogger })
    expect(() => exchangeAuthorizationCode(oauth, otherClient, code)).toThrow(
      new OAuthError("invalid_grant", "Authorization code expired or invalid"),
    )

    const ownerTokens = exchangeAuthorizationCode(oauth, client, code)

    expect(await oauth.verifyAccessToken(ownerTokens.access_token)).toEqual({
      token: ownerTokens.access_token,
      clientId: decodeSignInId(ownerTokens.access_token),
      scopes: ["vault"],
      expiresAt: expect.any(Number),
    })
  })
})

const FIVE_MINUTES_MS = 5 * 60 * 1000
const TEN_MINUTES_MS = 10 * 60 * 1000

/** Freezes the clock at the returned start time; Luxon reads Date.now. */
const freezeClock = (startIso = "2026-11-02T12:00:00Z"): number => {
  vi.useFakeTimers({ toFake: ["Date"] })
  onTestFinished(() => {
    vi.useRealTimers()
  })
  const startedAt = DateTime.fromISO(startIso).toMillis()
  vi.setSystemTime(startedAt)
  return startedAt
}

describe("OAuth authorization code check order", () => {
  it("tells another app with a wrong verifier only that the code is invalid", async () => {
    const { logs, oauth, db, client } = await setupAuditTest()
    const otherClient = seedClient(db, "other-client")
    const code = approveConsent(oauth, startAuthFlow(oauth, client))
    logs.length = 0

    expect(() => {
      return exchangeAuthorizationCode(oauth, otherClient, code, { codeVerifier: "wrong-verifier" })
    }).toThrow(new OAuthError("invalid_grant", "Authorization code expired or invalid"))

    // An unknown code gets the same error, so the log shows this one was found.
    expect(logs).toEqual([
      {
        level: "warn",
        message: "oauth_code_exchange_failed",
        data: {
          component: "oauth",
          reason: "issued_to_another_client",
          clientId: "test-client",
          presenterClientId: "other-client",
        },
      },
    ])
  })

  it("leaves a code redeemable by its app after a wrong verifier", async () => {
    const startedAt = freezeClock()
    const { oauth, client } = await setupAuditTest()
    const code = approveConsent(oauth, startAuthFlow(oauth, client))
    expect(() => {
      return exchangeAuthorizationCode(oauth, client, code, { codeVerifier: "wrong-verifier" })
    }).toThrow(new OAuthError("invalid_grant", "code_verifier does not match the challenge"))

    const tokens = exchangeAuthorizationCode(oauth, client, code)

    const sixHoursInSeconds = 6 * 60 * 60
    expect(await oauth.verifyAccessToken(tokens.access_token)).toEqual({
      token: tokens.access_token,
      clientId: decodeSignInId(tokens.access_token),
      scopes: ["vault"],
      expiresAt: startedAt / 1000 + sixHoursInSeconds,
    })
  })

  it("refuses a wrong verifier before a resource that names another server", async () => {
    const { oauth, client } = await setupAuditTest()
    const code = approveConsent(oauth, startAuthFlow(oauth, client))

    expect(() => {
      return exchangeAuthorizationCode(oauth, client, code, {
        codeVerifier: "wrong-verifier",
        resource: new URL("https://other.example/mcp"),
      })
    }).toThrow(new OAuthError("invalid_grant", "code_verifier does not match the challenge"))
  })
})

describe("OAuth pending consent request storage", () => {
  const HELD_REQUEST_CAP_BYTES = 8192
  // What the server keeps for SIGN_IN_REQUEST: the app's ID, the request and the
  // scope it was granted.
  const HELD_REQUEST = {
    app: { id: "test-client" },
    params: { ...SIGN_IN_REQUEST, scopes: ["vault"] },
  }

  /** A `state` that makes what the server keeps exactly `totalBytes` long. */
  const stateForHeldRequestBytes = (totalBytes: number): string => {
    const emptyStateBytes = Buffer.byteLength(
      JSON.stringify({ ...HELD_REQUEST, params: { ...HELD_REQUEST.params, state: "" } }),
    )
    return "s".repeat(totalBytes - emptyStateBytes)
  }

  it("accepts a consent request that takes exactly 8 KB to hold", async () => {
    const { testLogger, oauth, client } = await setupAuditTest()
    const state = stateForHeldRequestBytes(HELD_REQUEST_CAP_BYTES)

    const requestId = oauth.startAuthorization({
      app: toApp(client),
      request: { ...SIGN_IN_REQUEST, state },
    })

    expect(oauth.getPendingRequest(requestId, testLogger)?.params.state).toBe(state)
  })

  it("rejects a consent request that takes over 8 KB to hold", async () => {
    const { logs, oauth, client } = await setupAuditTest()
    const request = {
      ...SIGN_IN_REQUEST,
      state: stateForHeldRequestBytes(HELD_REQUEST_CAP_BYTES + 1),
    }

    expect(() => oauth.startAuthorization({ app: toApp(client), request })).toThrow(
      new OAuthError("invalid_request", "Authorization request parameters are too large"),
    )

    const authorizeLogs = logs.filter((log) => log.message.startsWith("oauth_authorize"))
    expect(authorizeLogs).toEqual([
      {
        level: "warn",
        message: "oauth_authorize_rejected",
        data: {
          component: "oauth",
          clientId: "test-client",
          reason: "params_too_large",
          requestBytes: HELD_REQUEST_CAP_BYTES + 1,
        },
      },
    ])
  })

  it("holds nothing for a consent request rejected as too large", async () => {
    const { logs, oauth, client } = await setupAuditTest()
    const startedAt = freezeClock()
    startAuthFlow(oauth, client)
    const request = {
      ...SIGN_IN_REQUEST,
      state: stateForHeldRequestBytes(HELD_REQUEST_CAP_BYTES + 1),
    }
    expect(() => oauth.startAuthorization({ app: toApp(client), request })).toThrow(
      new OAuthError("invalid_request", "Authorization request parameters are too large"),
    )

    // Both requests arrived at startedAt and are expired by now. The next
    // request purges only the valid one, because the rejected one was never held.
    vi.setSystemTime(startedAt + TEN_MINUTES_MS + 1000)
    startAuthFlow(oauth, client)

    const purgeLogs = logs.filter((log) => log.message === "oauth_pending_requests_purged")
    expect(purgeLogs).toEqual([
      {
        level: "info",
        message: "oauth_pending_requests_purged",
        data: { component: "oauth", purgedRequestCount: 1 },
      },
    ])
  })

  it("holds the app and only the fields of the request it needs again", async () => {
    const { testLogger, oauth } = await setupAuditTest()
    const request = {
      redirectUri: "https://example.com/cb",
      codeChallenge: TEST_CHALLENGE,
      state: "client-state",
      resource: new URL("http://localhost:8000/mcp"),
    }

    const requestId = oauth.startAuthorization({ app: DOCUMENT_APP, request })

    expect(oauth.getPendingRequest(requestId, testLogger)).toStrictEqual({
      app: DOCUMENT_APP,
      params: {
        redirectUri: "https://example.com/cb",
        codeChallenge: TEST_CHALLENGE,
        state: "client-state",
        scopes: ["vault"],
      },
      expiresAt: expect.any(DateTime),
    })
  })

  it("keeps its own copy of what it holds", async () => {
    const { testLogger, oauth } = await setupAuditTest()
    const app = { ...DOCUMENT_APP }
    const requestId = oauth.startAuthorization({ app, request: SIGN_IN_REQUEST })

    app.name = "Changed after the request"

    expect(oauth.getPendingRequest(requestId, testLogger)?.app).toEqual(DOCUMENT_APP)
  })

  it("keeps none of the request body a parameter was read from", async () => {
    const { testLogger, oauth, client } = await setupAuditTest()
    const REQUEST_COUNT = 200
    const BODY_BYTES = 100_000
    setFlagsFromString("--expose-gc")
    const collectGarbage: unknown = runInNewContext("gc")

    if (typeof collectGarbage !== "function") throw new Error("V8 exposed no garbage collector")
    collectGarbage()
    const heapBytesBefore = process.memoryUsage().heapUsed

    const requestIds = Array.from({ length: REQUEST_COUNT }, () => {
      // V8 stores this `state` as a slice that points into the whole body.
      const state = Buffer.alloc(BODY_BYTES, "s").toString("latin1").slice(0, 40)
      return oauth.startAuthorization({
        app: toApp(client),
        request: { ...SIGN_IN_REQUEST, state },
      })
    })

    collectGarbage()
    const heapGrowthBytes = process.memoryUsage().heapUsed - heapBytesBefore
    // The bodies add up to 20 MB. What the server keeps of them is under 1 MB.
    expect(heapGrowthBytes).toBeLessThan((REQUEST_COUNT * BODY_BYTES) / 4)
    const heldStates = requestIds.map((requestId) => {
      return oauth.getPendingRequest(requestId, testLogger)?.params.state
    })
    expect(heldStates).toEqual(requestIds.map(() => "s".repeat(40)))
  })

  it("counts every field of the app toward the cap", async () => {
    const { logs, oauth } = await setupAuditTest()
    // Over the cap only together: each part alone is well under 8 KB.
    const app = { ...DOCUMENT_APP, name: "n".repeat(4500) }
    const request = { ...SIGN_IN_REQUEST, state: "s".repeat(3600) }

    expect(() => oauth.startAuthorization({ app, request })).toThrow(
      new OAuthError("invalid_request", "Authorization request parameters are too large"),
    )

    const heldRequest = { app, params: { ...request, scopes: ["vault"] } }
    expect(logs.map((log) => log.data.requestBytes)).toEqual([
      Buffer.byteLength(JSON.stringify(heldRequest)),
    ])
    expect(oauth.startAuthorization({ app: DOCUMENT_APP, request })).toEqual(expect.any(String))
  })
})

describe("OAuth pending consent request expiry", () => {
  it("keeps a consent request pending for ten minutes", async () => {
    const { logs, testLogger, oauth, client } = await setupAuditTest()
    const startedAt = freezeClock()
    const requestId = startAuthFlow(oauth, client)

    vi.setSystemTime(startedAt + TEN_MINUTES_MS)
    const pending = oauth.getPendingRequest(requestId, testLogger)

    expect(pending?.app).toEqual(toApp(client))
    const expiryLogs = logs.filter((log) => log.message === "oauth_request_expired")
    expect(expiryLogs).toEqual([])
  })

  it("expires a consent request older than ten minutes and logs oauth_request_expired", async () => {
    const { logs, testLogger, oauth, client } = await setupAuditTest()
    const startedAt = freezeClock()
    const requestId = startAuthFlow(oauth, client)

    vi.setSystemTime(startedAt + TEN_MINUTES_MS + 1000)
    const pending = oauth.getPendingRequest(requestId, testLogger)

    expect(pending).toBeUndefined()
    const expiryLogs = logs.filter((log) => log.message === "oauth_request_expired")
    expect(expiryLogs).toEqual([{ level: "info", message: "oauth_request_expired", data: {} }])
    // Expiry deletes the request, so a later approval finds nothing.
    expect(() => approveConsent(oauth, requestId, { reqLogger: testLogger })).toThrow(
      new Error("No pending request"),
    )
  })

  it("refuses to approve a consent request older than ten minutes", async () => {
    const { logs, testLogger, oauth, client } = await setupAuditTest()
    const startedAt = freezeClock()
    const requestId = startAuthFlow(oauth, client)

    vi.setSystemTime(startedAt + TEN_MINUTES_MS + 1000)

    expect(() => approveConsent(oauth, requestId, { reqLogger: testLogger })).toThrow(
      new Error("No pending request"),
    )
    const expiryLogs = logs.filter((log) => log.message === "oauth_request_expired")
    expect(expiryLogs).toEqual([{ level: "info", message: "oauth_request_expired", data: {} }])
  })

  it("purges consent requests older than ten minutes when a new one starts, keeping younger ones", async () => {
    const { logs, testLogger, oauth, client } = await setupAuditTest()
    const startedAt = freezeClock()
    const abandonedRequestId = startAuthFlow(oauth, client)
    vi.setSystemTime(startedAt + FIVE_MINUTES_MS)
    const liveRequestId = startAuthFlow(oauth, client)

    vi.setSystemTime(startedAt + TEN_MINUTES_MS + 1000)
    startAuthFlow(oauth, client)

    const purgeLogs = logs.filter((log) => log.message === "oauth_pending_requests_purged")
    expect(purgeLogs).toEqual([
      {
        level: "info",
        message: "oauth_pending_requests_purged",
        data: { component: "oauth", purgedRequestCount: 1 },
      },
    ])
    expect(oauth.getPendingRequest(liveRequestId, testLogger)?.app).toEqual(toApp(client))
    // The purge already removed the abandoned request, so this lookup finds
    // nothing to expire and logs no oauth_request_expired.
    expect(oauth.getPendingRequest(abandonedRequestId, testLogger)).toBeUndefined()
    const expiryLogs = logs.filter((log) => log.message === "oauth_request_expired")
    expect(expiryLogs).toEqual([])
  })

  it("purges a consent request older than ten minutes even when the new one is refused", async () => {
    const { logs, oauth, client } = await setupAuditTest()
    const startedAt = freezeClock()
    startAuthFlow(oauth, client)

    vi.setSystemTime(startedAt + TEN_MINUTES_MS + 1000)
    const request = { ...SIGN_IN_REQUEST, resource: new URL("https://other.example/mcp") }
    expect(() => oauth.startAuthorization({ app: toApp(client), request })).toThrow(
      new OAuthError("invalid_target", "The resource parameter is not this server"),
    )

    const purgeLogs = logs.filter((log) => log.message === "oauth_pending_requests_purged")
    expect(purgeLogs).toEqual([
      {
        level: "info",
        message: "oauth_pending_requests_purged",
        data: { component: "oauth", purgedRequestCount: 1 },
      },
    ])
  })

  it("purges nothing when a new consent request starts while the others are ten minutes old or younger", async () => {
    const { logs, testLogger, oauth, client } = await setupAuditTest()
    const startedAt = freezeClock()
    const firstRequestId = startAuthFlow(oauth, client)

    vi.setSystemTime(startedAt + TEN_MINUTES_MS)
    startAuthFlow(oauth, client)

    const purgeLogs = logs.filter((log) => log.message === "oauth_pending_requests_purged")
    expect(purgeLogs).toEqual([])
    expect(oauth.getPendingRequest(firstRequestId, testLogger)?.app).toEqual(toApp(client))
  })
})

describe("OAuth pending consent request limit", () => {
  const MAX_HELD_REQUESTS = 20_000
  // Starting 20,000 sign-ins takes about a second, and longer on a busy machine.
  const FULL_STORE_TEST = { timeout: 30_000 }

  /** Starts `count` sign-ins and returns their request IDs, oldest first. */
  const startAuthFlows = (
    oauth: OAuthProvider,
    client: RegisteredClient,
    count: number,
  ): string[] => {
    return Array.from({ length: count }, () => startAuthFlow(oauth, client))
  }

  const findDropLogs = (logs: ReadonlyArray<LogCall>): LogCall[] => {
    return logs.filter((log) => log.message === "oauth_pending_request_dropped")
  }

  it("holds 20,000 consent requests without dropping one", FULL_STORE_TEST, async () => {
    const { logs, testLogger, oauth, client } = await setupAuditTest()

    const [oldestRequestId = ""] = startAuthFlows(oauth, client, MAX_HELD_REQUESTS)

    expect(findDropLogs(logs)).toEqual([])
    expect(oauth.getPendingRequest(oldestRequestId, testLogger)?.app).toEqual(toApp(client))
  })

  it("drops the oldest consent request for each one past 20,000", FULL_STORE_TEST, async () => {
    const { logs, testLogger, oauth, client } = await setupAuditTest()

    const requestIds = startAuthFlows(oauth, client, MAX_HELD_REQUESTS + 3)

    const droppedRequestIds = requestIds.slice(0, 3)
    expect(findDropLogs(logs)).toEqual(
      droppedRequestIds.map((requestId) => {
        return {
          level: "warn",
          message: "oauth_pending_request_dropped",
          data: { component: "oauth", requestId },
        }
      }),
    )
    const heldRequestIds = requestIds.filter((requestId) => {
      return oauth.getPendingRequest(requestId, testLogger) !== undefined
    })
    expect(heldRequestIds).toEqual(requestIds.slice(3))
  })

  it("signs in with a consent request that started at the limit", FULL_STORE_TEST, async () => {
    const { oauth, client } = await setupAuditTest()
    startAuthFlows(oauth, client, MAX_HELD_REQUESTS)

    const code = approveConsent(oauth, startAuthFlow(oauth, client))

    expect(exchangeAuthorizationCode(oauth, client, code).scope).toBe("vault")
  })

  it("drops nothing for a consent request refused at the limit", FULL_STORE_TEST, async () => {
    const { logs, testLogger, oauth, client } = await setupAuditTest()
    const [oldestRequestId = ""] = startAuthFlows(oauth, client, MAX_HELD_REQUESTS)
    const request = { ...SIGN_IN_REQUEST, state: "s".repeat(8192) }

    expect(() => oauth.startAuthorization({ app: toApp(client), request })).toThrow(
      new OAuthError("invalid_request", "Authorization request parameters are too large"),
    )

    expect(findDropLogs(logs)).toEqual([])
    expect(oauth.getPendingRequest(oldestRequestId, testLogger)?.app).toEqual(toApp(client))
  })

  it(
    "makes room by purging an expired consent request before dropping a live one",
    FULL_STORE_TEST,
    async () => {
      const { logs, testLogger, oauth, client } = await setupAuditTest()
      const startedAt = freezeClock()
      startAuthFlow(oauth, client)
      vi.setSystemTime(startedAt + FIVE_MINUTES_MS)
      const [oldestLiveRequestId = ""] = startAuthFlows(oauth, client, MAX_HELD_REQUESTS - 1)

      vi.setSystemTime(startedAt + TEN_MINUTES_MS + 1000)
      startAuthFlow(oauth, client)

      const removalLogs = logs.filter((log) => log.message.startsWith("oauth_pending_request"))
      expect(removalLogs).toEqual([
        {
          level: "info",
          message: "oauth_pending_requests_purged",
          data: { component: "oauth", purgedRequestCount: 1 },
        },
      ])
      expect(oauth.getPendingRequest(oldestLiveRequestId, testLogger)?.app).toEqual(toApp(client))
    },
  )
})

describe("OAuth authorization code expiry", () => {
  it("redeems a code ten minutes after its approval", async () => {
    const { oauth, client } = await setupAuditTest()
    const startedAt = freezeClock()
    const code = approveConsent(oauth, startAuthFlow(oauth, client))

    vi.setSystemTime(startedAt + TEN_MINUTES_MS)

    expect(exchangeAuthorizationCode(oauth, client, code).scope).toBe("vault")
  })

  it("refuses a code older than ten minutes and saves no token", async () => {
    const { logs, oauth, db, client } = await setupAuditTest()
    const startedAt = freezeClock()
    const code = approveConsent(oauth, startAuthFlow(oauth, client))
    logs.length = 0

    vi.setSystemTime(startedAt + TEN_MINUTES_MS + 1000)

    expect(() => exchangeAuthorizationCode(oauth, client, code)).toThrow(
      new OAuthError("invalid_grant", "Authorization code expired or invalid"),
    )
    expect(storedRefreshTokenKeys(db)).toEqual([])
    expect(logs).toEqual([
      {
        level: "warn",
        message: "oauth_code_exchange_failed",
        data: { component: "oauth", reason: "expired_or_invalid" },
      },
    ])
  })

  it("purges codes older than ten minutes at the next approval, keeping younger ones", async () => {
    const { logs, oauth, client } = await setupAuditTest()
    const startedAt = freezeClock()
    approveConsent(oauth, startAuthFlow(oauth, client))
    vi.setSystemTime(startedAt + FIVE_MINUTES_MS)
    const liveCode = approveConsent(oauth, startAuthFlow(oauth, client))

    vi.setSystemTime(startedAt + TEN_MINUTES_MS + 1000)
    approveConsent(oauth, startAuthFlow(oauth, client))

    const purgeLogs = logs.filter((log) => log.message === "oauth_auth_codes_purged")
    expect(purgeLogs).toEqual([
      {
        level: "info",
        message: "oauth_auth_codes_purged",
        data: { component: "oauth", purgedCodeCount: 1 },
      },
    ])
    expect(exchangeAuthorizationCode(oauth, client, liveCode).scope).toBe("vault")
  })

  it("keeps a code exactly ten minutes old at the next approval", async () => {
    const { logs, oauth, client } = await setupAuditTest()
    const startedAt = freezeClock()
    const firstCode = approveConsent(oauth, startAuthFlow(oauth, client))

    vi.setSystemTime(startedAt + TEN_MINUTES_MS)
    approveConsent(oauth, startAuthFlow(oauth, client))

    const purgeLogs = logs.filter((log) => log.message === "oauth_auth_codes_purged")
    expect(purgeLogs).toEqual([])
    expect(exchangeAuthorizationCode(oauth, client, firstCode).scope).toBe("vault")
  })
})

describe("OAuth token audience and issuer", () => {
  // Test-owned copy of the production TTL — a TTL change must fail here
  // and be updated deliberately.
  const ACCESS_TOKEN_TTL_S = 6 * 60 * 60

  it("mints access tokens with exactly the bound claim set", async () => {
    const { oauth, db, client } = await setupAuditTest()

    const issuedAtLowerBound = DateTime.now().toUnixInteger()
    const issued = issueTokens(oauth, client)
    const issuedAtUpperBound = DateTime.now().toUnixInteger()
    const payload = decodeJwtPayload(issued.access_token)

    const signInRow = db
      .prepare<[], { client_id: string }>(
        "SELECT client_id FROM clients WHERE client_id <> 'test-client'",
      )
      .get()
    expect(payload).toEqual({
      sub: signInRow?.client_id,
      scope: "vault",
      iat: expect.any(Number),
      exp: expect.any(Number),
      iss: TEST_ISSUER,
      aud: TEST_AUDIENCE,
    })
    // Bounded rather than exact because the clock ticks during issuance.
    expect(payload.iat).toBeGreaterThanOrEqual(issuedAtLowerBound)
    expect(payload.iat).toBeLessThanOrEqual(issuedAtUpperBound)
    expect(payload.exp).toBeGreaterThanOrEqual(issuedAtLowerBound + ACCESS_TOKEN_TTL_S)
    expect(payload.exp).toBeLessThanOrEqual(issuedAtUpperBound + ACCESS_TOKEN_TTL_S)
    // The lifetime told to the client and the exp the server enforces must
    // move together — both assert against the same test-owned TTL.
    expect(issued.expires_in).toBe(ACCESS_TOKEN_TTL_S)
  })

  it("keeps a subpath prefix in the minted issuer but not the audience", async () => {
    const { oauth, client } = await setupAuditTest(new URL("http://localhost:8000/vault/"))

    const issued = issueTokens(oauth, client)
    const payload = decodeJwtPayload(issued.access_token)

    expect(payload).toEqual({
      sub: expect.any(String),
      scope: "vault",
      iat: expect.any(Number),
      exp: expect.any(Number),
      iss: "http://localhost:8000/vault/",
      aud: "http://localhost:8000/mcp",
    })
  })

  it("rejects a same-secret token minted for another audience", async () => {
    const { logs, oauth } = await setupAuditTest()
    const foreignAudience = signJwt(
      {
        sub: "other-deployment-client",
        scope: "vault",
        exp: DateTime.now().plus({ hours: 1 }).toUnixInteger(),
        iss: TEST_ISSUER,
        aud: "https://other.example/mcp",
      },
      AUTH_TOKEN,
    )

    await expect(oauth.verifyAccessToken(foreignAudience)).rejects.toThrow(
      new SdkOAuthError(OAuthErrorCode.InvalidToken, "Token expired or invalid"),
    )
    const rejected = logs.find((log) => log.message === "oauth_token_rejected")
    expect(rejected?.data.reason).toBe("invalid_or_expired")
  })

  it("rejects a same-secret token from another issuer", async () => {
    const { oauth } = await setupAuditTest()
    const foreignIssuer = signJwt(
      {
        sub: "other-deployment-client",
        scope: "vault",
        exp: DateTime.now().plus({ hours: 1 }).toUnixInteger(),
        iss: "https://other.example/",
        aud: TEST_AUDIENCE,
      },
      AUTH_TOKEN,
    )

    await expect(oauth.verifyAccessToken(foreignIssuer)).rejects.toThrow(
      new SdkOAuthError(OAuthErrorCode.InvalidToken, "Token expired or invalid"),
    )
  })

  it("does not record a foreign-audience token as a revoked access token", async () => {
    const { oauth, db, client } = await setupAuditTest()
    const foreignAudience = signJwt(
      {
        sub: client.client_id,
        scope: "vault",
        exp: DateTime.now().plus({ hours: 1 }).toUnixInteger(),
        iss: TEST_ISSUER,
        aud: "https://other.example/mcp",
      },
      AUTH_TOKEN,
    )

    oauth.revokeToken({ appId: client.client_id, token: foreignAudience })

    expect(storedRevokedTokens(db)).toEqual([])
  })
})

describe("OAuth refresh token reuse revocation", () => {
  const requireRefreshToken = (tokens: OAuthTokens): string => {
    if (!tokens.refresh_token) throw new Error("no refresh token issued")
    return tokens.refresh_token
  }

  it("ends the whole sign-in when a rotated refresh token is presented again", async () => {
    const { logs, oauth, db, client } = await setupAuditTest()
    const original = issueTokens(oauth, client)
    const rotated = exchangeRefreshToken(oauth, client, requireRefreshToken(original))

    expect(() => exchangeRefreshToken(oauth, client, requireRefreshToken(original))).toThrow(
      new OAuthError("invalid_grant", "Refresh token expired or invalid"),
    )

    const signInId = decodeSignInId(original.access_token)
    const reuseLogs = logs.filter((log) => log.message === "oauth_refresh_token_reuse")
    expect(reuseLogs).toEqual([
      {
        level: "warn",
        message: "oauth_refresh_token_reuse",
        data: { component: "oauth", clientId: "test-client", signInId },
      },
    ])
    expect(storedRefreshTokenKeys(db)).toEqual([])
    expect(() => exchangeRefreshToken(oauth, client, requireRefreshToken(rotated))).toThrow(
      new OAuthError("invalid_grant", "Refresh token expired or invalid"),
    )

    await expect(oauth.verifyAccessToken(rotated.access_token)).rejects.toStrictEqual(
      new SdkOAuthError(OAuthErrorCode.InvalidToken, "Token has been revoked"),
    )
    const rejectedLogs = logs.filter((log) => log.message === "oauth_token_rejected")
    expect(rejectedLogs).toEqual([
      {
        level: "warn",
        message: "oauth_token_rejected",
        data: { component: "oauth", reason: "sign_in_ended", signInId },
      },
    ])
  })

  it("records the consumed key with the parent row's expiry when a refresh token rotates", async () => {
    const { oauth, db, client } = await setupAuditTest()
    const original = issueTokens(oauth, client)
    const originalRefreshToken = requireRefreshToken(original)
    const parentRow = db
      .prepare<[string], { expires_at: number }>(
        "SELECT expires_at FROM refresh_tokens WHERE token = ?",
      )
      .get(refreshTokenKey(originalRefreshToken))

    if (!parentRow) throw new Error("parent row not found")

    exchangeRefreshToken(oauth, client, originalRefreshToken)

    const consumedRows = db
      .prepare<[], { token: string; client_id: string; expires_at: number }>(
        "SELECT token, client_id, expires_at FROM consumed_refresh_tokens",
      )
      .all()
    expect(consumedRows).toEqual([
      {
        token: refreshTokenKey(originalRefreshToken),
        client_id: decodeSignInId(original.access_token),
        expires_at: parentRow.expires_at,
      },
    ])
  })

  it("treats a replay of an expired consumed token as a plain miss", async () => {
    const { logs, oauth, db, client } = await setupAuditTest()
    seedConsumedToken(
      db,
      "stale-token",
      client.client_id,
      DateTime.now().minus({ days: 1 }).toUnixInteger(),
    )
    seedRefreshToken(
      db,
      "live-token",
      client.client_id,
      ["vault"],
      DateTime.now().plus({ days: 60 }).toUnixInteger(),
    )

    expect(() => exchangeRefreshToken(oauth, client, "stale-token")).toThrow(
      new OAuthError("invalid_grant", "Refresh token expired or invalid"),
    )

    expect(logs.filter((log) => log.message === "oauth_refresh_token_reuse")).toEqual([])
    expect(storedRevokedClients(db)).toEqual([])
    expect(storedRefreshTokenKeys(db)).toEqual([refreshTokenKey("live-token")])
  })

  it("makes a second replay after re-consent a plain miss, not another revocation", async () => {
    const { logs, oauth, db, client } = await setupAuditTest()
    const original = issueTokens(oauth, client)
    const originalRefreshToken = requireRefreshToken(original)
    exchangeRefreshToken(oauth, client, originalRefreshToken)
    expect(() => exchangeRefreshToken(oauth, client, originalRefreshToken)).toThrow(
      new OAuthError("invalid_grant", "Refresh token expired or invalid"),
    )
    const revokedAfterReuse = storedRevokedClients(db)

    const reissued = issueTokens(oauth, client)
    expect(() => exchangeRefreshToken(oauth, client, originalRefreshToken)).toThrow(
      new OAuthError("invalid_grant", "Refresh token expired or invalid"),
    )

    expect(logs.filter((log) => log.message === "oauth_refresh_token_reuse")).toEqual([
      {
        level: "warn",
        message: "oauth_refresh_token_reuse",
        data: {
          component: "oauth",
          clientId: client.client_id,
          signInId: decodeSignInId(original.access_token),
        },
      },
    ])
    expect(storedRevokedClients(db)).toEqual(revokedAfterReuse)
    // The new sign-in survives the second replay: its refresh token still
    // rotates.
    const refreshedAfter = exchangeRefreshToken(oauth, client, requireRefreshToken(reissued))
    expect(decodeSignInId(refreshedAfter.access_token)).toBe(decodeSignInId(reissued.access_token))
  })

  it("ends the recorded owner's sign-in when another client replays its token", async () => {
    const { logs, oauth, db, client } = await setupAuditTest()
    const otherClient = seedClient(db, "other-client")
    const original = issueTokens(oauth, client)
    const originalRefreshToken = requireRefreshToken(original)
    const signInId = decodeSignInId(original.access_token)
    exchangeRefreshToken(oauth, client, originalRefreshToken)

    expect(() => exchangeRefreshToken(oauth, otherClient, originalRefreshToken)).toThrow(
      new OAuthError("invalid_grant", "Refresh token expired or invalid"),
    )

    const reuseLogs = logs.filter((log) => log.message === "oauth_refresh_token_reuse")
    expect(reuseLogs).toEqual([
      {
        level: "warn",
        message: "oauth_refresh_token_reuse",
        data: {
          component: "oauth",
          clientId: "test-client",
          signInId,
          presenterClientId: "other-client",
        },
      },
    ])
    expect(storedRevokedClients(db)).toEqual([
      { client_id: signInId, revoked_at: expect.any(Number) },
    ])
    expect(storedRefreshTokenKeys(db)).toEqual([])
  })

  it("accepts a token minted in the cutoff's own second", async () => {
    const { oauth, db, client } = await setupAuditTest()
    const cutoff = DateTime.now().toUnixInteger()
    db.prepare("INSERT INTO revoked_clients (client_id, revoked_at) VALUES (?, ?)").run(
      client.client_id,
      cutoff,
    )
    const sameSecondToken = signJwt(
      {
        sub: client.client_id,
        scope: "vault",
        iat: cutoff,
        exp: DateTime.now().plus({ hours: 1 }).toUnixInteger(),
        iss: TEST_ISSUER,
        aud: TEST_AUDIENCE,
      },
      AUTH_TOKEN,
    )

    // Earlier versions ended one sign-in and started the next under the same ID,
    // and could do both within one second.
    const authInfo = await oauth.verifyAccessToken(sameSecondToken)
    expect(authInfo.clientId).toBe(client.client_id)
  })

  it("rejects a token minted one second before the cutoff", async () => {
    const { oauth, db, client } = await setupAuditTest()
    const revokedAt = DateTime.now().toUnixInteger()
    db.prepare("INSERT INTO revoked_clients (client_id, revoked_at) VALUES (?, ?)").run(
      client.client_id,
      revokedAt,
    )
    const preRevocationToken = signJwt(
      {
        sub: client.client_id,
        scope: "vault",
        iat: revokedAt - 1,
        exp: DateTime.now().plus({ hours: 1 }).toUnixInteger(),
        iss: TEST_ISSUER,
        aud: TEST_AUDIENCE,
      },
      AUTH_TOKEN,
    )

    await expect(oauth.verifyAccessToken(preRevocationToken)).rejects.toStrictEqual(
      new SdkOAuthError(OAuthErrorCode.InvalidToken, "Token has been revoked"),
    )
  })

  it("rejects an ended sign-in's token that carries no iat", async () => {
    const { oauth, db, client } = await setupAuditTest()
    db.prepare("INSERT INTO revoked_clients (client_id, revoked_at) VALUES (?, ?)").run(
      client.client_id,
      DateTime.now().toUnixInteger(),
    )
    const preUpgradeToken = signJwt(
      {
        sub: client.client_id,
        scope: "vault",
        exp: DateTime.now().plus({ hours: 1 }).toUnixInteger(),
        iss: TEST_ISSUER,
        aud: TEST_AUDIENCE,
      },
      AUTH_TOKEN,
    )

    await expect(oauth.verifyAccessToken(preUpgradeToken)).rejects.toStrictEqual(
      new SdkOAuthError(OAuthErrorCode.InvalidToken, "Token has been revoked"),
    )
  })

  it("sweeps a consumed record once its token's own expiry passes", async () => {
    const { oauth, db, client } = await setupAuditTest()
    seedConsumedToken(
      db,
      "long-gone-token",
      client.client_id,
      DateTime.now().minus({ days: 1 }).toUnixInteger(),
    )

    // Minting any refresh token runs the sweep.
    issueTokens(oauth, client)

    const consumedRows = db
      .prepare<[], { token: string }>("SELECT token FROM consumed_refresh_tokens")
      .all()
    expect(consumedRows).toEqual([])
  })
})

describe("OAuth resource parameter (RFC 8707)", () => {
  /** Starts a sign-in that names `resource` and returns its request ID. */
  const authorizeWithResource = (
    oauth: OAuthProvider,
    client: RegisteredClient,
    resource: URL | undefined,
  ): string => {
    return oauth.startAuthorization({
      app: toApp(client),
      request: { ...SIGN_IN_REQUEST, resource },
    })
  }

  it("caps the rejected resource URL in audit logs", async () => {
    const { logs, oauth, client } = await setupAuditTest()
    const resource = new URL("https://other.example/" + "x".repeat(1_000))

    expect(() => authorizeWithResource(oauth, client, resource)).toThrow(
      new OAuthError("invalid_target", "The resource parameter is not this server"),
    )

    expect(logs.filter((log) => log.message === "oauth_resource_rejected")).toEqual([
      {
        level: "warn",
        message: "oauth_resource_rejected",
        data: {
          component: "oauth",
          clientId: client.client_id,
          resource: "https://other.example/" + "x".repeat(233) + "…",
        },
      },
    ])
  })

  it("caps a registered client's name without changing the stored name", async () => {
    const { logs, oauth } = await setupAuditTest()
    const client = oauth.registerClient({
      client_name: "🎉".repeat(1_000),
      redirect_uris: ["https://example.com/cb"],
    })

    expect(client.client_name).toBe("🎉".repeat(1_000))
    expect(logs.filter((log) => log.message === "oauth_client_registered").at(-1)).toEqual({
      level: "info",
      message: "oauth_client_registered",
      data: { component: "oauth", clientId: client.client_id, clientName: "🎉".repeat(255) + "…" },
    })
  })
  it("accepts an authorization request that names this server", async () => {
    const { testLogger, oauth, client } = await setupAuditTest()
    const resource = new URL("http://localhost:8000/mcp")

    const requestId = authorizeWithResource(oauth, client, resource)

    expect(oauth.getPendingRequest(requestId, testLogger)?.app).toEqual(toApp(client))
  })

  it("accepts a resource that differs only by a trailing slash", async () => {
    const { testLogger, oauth, client } = await setupAuditTest()
    const resource = new URL("http://localhost:8000/mcp/")

    const requestId = authorizeWithResource(oauth, client, resource)

    expect(oauth.getPendingRequest(requestId, testLogger)?.app).toEqual(toApp(client))
  })

  it("accepts an authorization request that names no resource", async () => {
    const { testLogger, oauth, client } = await setupAuditTest()

    const requestId = authorizeWithResource(oauth, client, undefined)

    expect(oauth.getPendingRequest(requestId, testLogger)?.app).toEqual(toApp(client))
  })

  it("accepts the root discovery document's resource identifier", async () => {
    // The root /.well-known/oauth-protected-resource document advertises the
    // server URL itself; a client that discovers there sends it verbatim.
    const { testLogger, oauth, client } = await setupAuditTest()
    const resource = new URL("http://localhost:8000/")

    const requestId = authorizeWithResource(oauth, client, resource)

    expect(oauth.getPendingRequest(requestId, testLogger)?.app).toEqual(toApp(client))
  })

  it("rejects a resource on this server's host with any other path", async () => {
    const { oauth, client } = await setupAuditTest()

    expect(() =>
      authorizeWithResource(oauth, client, new URL("http://localhost:8000/other")),
    ).toThrow(new OAuthError("invalid_target", "The resource parameter is not this server"))
  })

  it("rejects an authorization request for another server with invalid_target", async () => {
    const { logs, oauth, client } = await setupAuditTest()
    const resource = new URL("https://other.example/mcp")

    expect(() => authorizeWithResource(oauth, client, resource)).toThrow(
      new OAuthError("invalid_target", "The resource parameter is not this server"),
    )
    const rejected = logs.find((log) => log.message === "oauth_resource_rejected")
    expect(rejected?.data).toEqual({
      component: "oauth",
      clientId: client.client_id,
      resource: "https://other.example/mcp",
    })
  })

  it("rejects a code exchange for another server and leaves the code redeemable", async () => {
    const { oauth, testLogger, client } = await setupAuditTest()
    const requestId = startAuthFlow(oauth, client)
    const code = approveConsent(oauth, requestId, { reqLogger: testLogger })

    expect(() =>
      exchangeAuthorizationCode(oauth, client, code, {
        resource: new URL("https://other.example/mcp"),
      }),
    ).toThrow(new OAuthError("invalid_target", "The resource parameter is not this server"))

    const issued = exchangeAuthorizationCode(oauth, client, code, {
      resource: new URL("http://localhost:8000/mcp"),
    })
    expect(issued.token_type).toBe("Bearer")
  })

  it("rejects a refresh for another server and leaves the refresh token usable", async () => {
    const { oauth, client } = await setupAuditTest()
    const refreshToken = issuedRefreshToken(oauth, client)

    expect(() =>
      exchangeRefreshToken(oauth, client, refreshToken, {
        resource: new URL("https://other.example/mcp"),
      }),
    ).toThrow(new OAuthError("invalid_target", "The resource parameter is not this server"))

    const refreshed = exchangeRefreshToken(oauth, client, refreshToken, {
      resource: new URL("http://localhost:8000/mcp"),
    })
    expect(refreshed.token_type).toBe("Bearer")
  })
})

describe("OAuth vault scope", () => {
  it("grants vault at sign-in and on the access and refresh tokens that follow", async () => {
    const { logs, oauth, client } = await setupAuditTest()

    const requestId = startAuthFlow(oauth, client)
    const issued = exchangeAuthorizationCode(oauth, client, approveConsent(oauth, requestId))

    expect(logs.find((log) => log.message === "oauth_authorize_started")).toEqual({
      level: "info",
      message: "oauth_authorize_started",
      data: { component: "oauth", clientId: "test-client", requestId, scopes: "vault" },
    })
    expect(issued.scope).toBe("vault")
    const verified = await oauth.verifyAccessToken(issued.access_token)
    expect(verified.scopes).toEqual(["vault"])

    if (!issued.refresh_token) throw new Error("no refresh token issued")
    expect(exchangeRefreshToken(oauth, client, issued.refresh_token).scope).toBe("vault")
  })
})

describe("OAuth refresh token storage keyed by the auth token", () => {
  const createKeyedStorageTest = async (): Promise<{
    dbPath: string
    oauth: OAuthProvider
    db: Database.Database
    client: RegisteredClient
  }> => {
    const dir = await mkdtemp(join(tmpdir(), "oauth-keyed-test-"))
    const dbPath = join(dir, "oauth.db")
    const oauth = createOAuthProvider({
      ...TEST_URLS,
      memberSecrets: [],
      authToken: AUTH_TOKEN,
      dbPath,
      logger,
    })
    const db = new Database(dbPath)
    onTestFinished(async () => {
      db.close()
      await rm(dir, { recursive: true, force: true })
    })
    const client = seedClient(db)
    return { dbPath, oauth, db, client }
  }

  it("stores an issued refresh token only under its HMAC key", async () => {
    const { oauth, db, client } = await createKeyedStorageTest()

    const refreshToken = issuedRefreshToken(oauth, client)

    expect(storedRefreshTokenKeys(db)).toEqual([refreshTokenKey(refreshToken)])
  })

  it("rejects a refresh token issued under a different auth token and leaves its row in place", async () => {
    const { dbPath, oauth, db, client } = await createKeyedStorageTest()
    const firstToken = issuedRefreshToken(oauth, client)
    const secondToken = issuedRefreshToken(oauth, client)
    const rotated = createOAuthProvider({
      ...TEST_URLS,
      memberSecrets: [],
      authToken: OTHER_AUTH_TOKEN,
      dbPath,
      logger,
    })

    expect(() => exchangeRefreshToken(rotated, client, firstToken)).toThrow(
      new OAuthError("invalid_grant", "Refresh token expired or invalid"),
    )

    expect(storedRefreshTokenKeys(db)).toEqual(
      [refreshTokenKey(firstToken), refreshTokenKey(secondToken)].toSorted(),
    )
    const tokens = exchangeRefreshToken(oauth, client, secondToken)
    expect(tokens.scope).toBe("vault")
  })

  it("purges expired rows when a refresh token is issued", async () => {
    const { oauth, db, client } = await createKeyedStorageTest()
    seedRefreshToken(
      db,
      "expired-token",
      client.client_id,
      ["vault"],
      DateTime.now().minus({ seconds: 1 }).toUnixInteger(),
    )
    seedRefreshToken(
      db,
      "live-token",
      client.client_id,
      ["vault"],
      DateTime.now().plus({ days: 60 }).toUnixInteger(),
    )

    const issued = issuedRefreshToken(oauth, client)

    expect(storedRefreshTokenKeys(db)).toEqual(
      [refreshTokenKey("live-token"), refreshTokenKey(issued)].toSorted(),
    )
  })

  it("revoking a refresh token removes its row without recording it in revoked_tokens", async () => {
    const { oauth, db, client } = await createKeyedStorageTest()
    const refreshToken = issuedRefreshToken(oauth, client)

    oauth.revokeToken({ appId: client.client_id, token: refreshToken })

    expect(storedRefreshTokenKeys(db)).toEqual([])
    expect(storedRevokedTokens(db)).toEqual([])
    expect(() => exchangeRefreshToken(oauth, client, refreshToken)).toThrow(
      new OAuthError("invalid_grant", "Refresh token expired or invalid"),
    )
  })

  it("purges revoked_tokens rows older than the access-token lifetime at boot", async () => {
    const { db, dbPath } = await createKeyedStorageTest()
    seedRevokedToken(db, "revoked-7h-ago", DateTime.now().minus({ hours: 7 }).toUnixInteger())
    seedRevokedToken(db, "revoked-5h-ago", DateTime.now().minus({ hours: 5 }).toUnixInteger())
    const logs: LogCall[] = []

    createOAuthProvider({
      ...TEST_URLS,
      memberSecrets: [],
      authToken: AUTH_TOKEN,
      dbPath,
      logger: recordingLogger(logs),
    })

    expect(storedRevokedTokens(db)).toEqual(["revoked-5h-ago"])
    const purge = logs.find((log) => log.message === "oauth_revoked_tokens_purged")
    expect(purge).toEqual({
      level: "info",
      message: "oauth_revoked_tokens_purged",
      data: { component: "oauth", purgedTokenCount: 1, maxAgeSeconds: 21_600 },
    })
  })

  it("does not log a purge when no revoked_tokens rows are expired", async () => {
    const { db, dbPath } = await createKeyedStorageTest()
    seedRevokedToken(db, "revoked-5h-ago", DateTime.now().minus({ hours: 5 }).toUnixInteger())
    const logs: LogCall[] = []

    createOAuthProvider({
      ...TEST_URLS,
      memberSecrets: [],
      authToken: AUTH_TOKEN,
      dbPath,
      logger: recordingLogger(logs),
    })

    expect(storedRevokedTokens(db)).toEqual(["revoked-5h-ago"])
    expect(logs.map((log) => log.message)).not.toContain("oauth_revoked_tokens_purged")
  })

  it("purges revoked_tokens rows older than the access-token lifetime on revocation", async () => {
    const { oauth, db, client } = await createKeyedStorageTest()
    // Seeded after the boot in createKeyedStorageTest, so only the
    // revocation below can purge them.
    seedRevokedToken(db, "revoked-7h-ago", DateTime.now().minus({ hours: 7 }).toUnixInteger())
    seedRevokedToken(db, "revoked-5h-ago", DateTime.now().minus({ hours: 5 }).toUnixInteger())
    const { access_token: accessToken } = issueTokens(oauth, client)

    oauth.revokeToken({ appId: client.client_id, token: accessToken })

    expect(storedRevokedTokens(db)).toEqual([accessToken, "revoked-5h-ago"].toSorted())
  })

  it("purges revoked_clients rows older than the access-token lifetime at boot", async () => {
    const { db, dbPath } = await createKeyedStorageTest()
    db.prepare("INSERT INTO revoked_clients (client_id, revoked_at) VALUES (?, ?)").run(
      "old-client",
      DateTime.now().minus({ hours: 7 }).toUnixInteger(),
    )
    db.prepare("INSERT INTO revoked_clients (client_id, revoked_at) VALUES (?, ?)").run(
      "recent-client",
      DateTime.now().minus({ hours: 5 }).toUnixInteger(),
    )
    const logs: LogCall[] = []

    createOAuthProvider({
      ...TEST_URLS,
      memberSecrets: [],
      authToken: AUTH_TOKEN,
      dbPath,
      logger: recordingLogger(logs),
    })

    expect(storedRevokedClients(db)).toEqual([
      {
        client_id: "recent-client",
        revoked_at: expect.any(Number),
      },
    ])
    const purge = logs.find((log) => log.message === "oauth_revoked_clients_purged")
    expect(purge).toEqual({
      level: "info",
      message: "oauth_revoked_clients_purged",
      data: { component: "oauth", purgedClientCount: 1, maxAgeSeconds: 21_600 },
    })
  })

  it("revoking an access token records it in revoked_tokens and rejects it afterwards", async () => {
    const { oauth, db, client } = await createKeyedStorageTest()
    const { access_token: accessToken } = issueTokens(oauth, client)

    oauth.revokeToken({ appId: client.client_id, token: accessToken })

    expect(storedRevokedTokens(db)).toEqual([accessToken])
    await expect(oauth.verifyAccessToken(accessToken)).rejects.toThrow(
      new SdkOAuthError(OAuthErrorCode.InvalidToken, "Token has been revoked"),
    )
  })

  it("accepts a second revocation of the same access token", async () => {
    const { oauth, db, client } = await createKeyedStorageTest()
    const { access_token: accessToken } = issueTokens(oauth, client)
    oauth.revokeToken({ appId: client.client_id, token: accessToken })

    oauth.revokeToken({ appId: client.client_id, token: accessToken })

    expect(storedRevokedTokens(db)).toEqual([accessToken])
  })

  it("keeps refusing a revoked access token after another one is revoked", async () => {
    const { oauth, client } = await createKeyedStorageTest()
    const { access_token: revokedFirst } = issueTokens(oauth, client)
    const { access_token: revokedSecond } = issueTokens(oauth, client)
    oauth.revokeToken({ appId: client.client_id, token: revokedFirst })

    // Each revocation purges the old records, which must not include the first.
    oauth.revokeToken({ appId: client.client_id, token: revokedSecond })

    await expect(oauth.verifyAccessToken(revokedFirst)).rejects.toStrictEqual(
      new SdkOAuthError(OAuthErrorCode.InvalidToken, "Token has been revoked"),
    )
  })

  it("rejects a refresh token presented by a client other than the one it was issued to and leaves its row in place", async () => {
    const { oauth, db, client } = await createKeyedStorageTest()
    const refreshToken = issuedRefreshToken(oauth, client)
    const otherClient: RegisteredClient = {
      ...client,
      client_id: "other-client",
    }

    expect(() => exchangeRefreshToken(oauth, otherClient, refreshToken)).toThrow(
      new OAuthError("invalid_grant", "Refresh token expired or invalid"),
    )

    expect(storedRefreshTokenKeys(db)).toEqual([refreshTokenKey(refreshToken)])
    const tokens = exchangeRefreshToken(oauth, client, refreshToken)
    expect(tokens.scope).toBe("vault")
  })

  it("rejects a refresh that requests a scope outside the granted scope", async () => {
    const { oauth, client } = await createKeyedStorageTest()
    const refreshToken = issuedRefreshToken(oauth, client)

    expect(() =>
      exchangeRefreshToken(oauth, client, refreshToken, { scopes: ["vault", "admin"] }),
    ).toThrow(new OAuthError("invalid_scope", "Requested scope exceeds the granted scope"))
  })

  it("ends the sign-in on scope widening, so a retry is a plain miss", async () => {
    const { oauth, db, client } = await createKeyedStorageTest()
    const { access_token: accessToken, refresh_token: refreshToken } = issueTokens(oauth, client)

    if (!refreshToken) throw new Error("no refresh token issued")

    expect(() =>
      exchangeRefreshToken(oauth, client, refreshToken, { scopes: ["vault", "admin"] }),
    ).toThrow(new OAuthError("invalid_scope", "Requested scope exceeds the granted scope"))

    await expect(oauth.verifyAccessToken(accessToken)).rejects.toStrictEqual(
      new SdkOAuthError(OAuthErrorCode.InvalidToken, "Token has been revoked"),
    )
    expect(storedRefreshTokenKeys(db)).toEqual([])
    expect(() => exchangeRefreshToken(oauth, client, refreshToken)).toThrow(
      new OAuthError("invalid_grant", "Refresh token expired or invalid"),
    )
  })

  it("issues the stored scope when a refresh requests none", async () => {
    const { oauth, db, client } = await createKeyedStorageTest()
    seedRefreshToken(
      db,
      "two-scope-token",
      client.client_id,
      ["vault", "extra"],
      DateTime.now().plus({ days: 60 }).toUnixInteger(),
    )

    const tokens = exchangeRefreshToken(oauth, client, "two-scope-token")

    expect(tokens.scope).toBe("vault extra")
  })

  it("narrows the issued scope when a refresh requests a subset", async () => {
    const { oauth, db, client } = await createKeyedStorageTest()
    seedRefreshToken(
      db,
      "two-scope-token",
      client.client_id,
      ["vault", "extra"],
      DateTime.now().plus({ days: 60 }).toUnixInteger(),
    )

    const tokens = exchangeRefreshToken(oauth, client, "two-scope-token", { scopes: ["vault"] })

    expect(tokens.scope).toBe("vault")
  })

  it("gives the access token only the narrowed scope", async () => {
    const { oauth, db, client } = await createKeyedStorageTest()
    seedRefreshToken(
      db,
      "two-scope-token",
      client.client_id,
      ["vault", "extra"],
      DateTime.now().plus({ days: 60 }).toUnixInteger(),
    )

    const tokens = exchangeRefreshToken(oauth, client, "two-scope-token", { scopes: ["vault"] })

    expect(decodeJwtPayload(tokens.access_token).scope).toBe("vault")
  })

  it("keeps a narrowed scope on the rotated refresh token", async () => {
    const { oauth, db, client } = await createKeyedStorageTest()
    seedRefreshToken(
      db,
      "two-scope-token",
      client.client_id,
      ["vault", "extra"],
      DateTime.now().plus({ days: 60 }).toUnixInteger(),
    )
    const narrowed = exchangeRefreshToken(oauth, client, "two-scope-token", { scopes: ["vault"] })

    if (!narrowed.refresh_token) throw new Error("no refresh token issued")

    const tokens = exchangeRefreshToken(oauth, client, narrowed.refresh_token)

    expect(tokens.scope).toBe("vault")
  })

  it("issues the stored scope when a refresh sends a blank scope", async () => {
    const { oauth, client } = await createKeyedStorageTest()
    const refreshToken = issuedRefreshToken(oauth, client)

    const tokens = exchangeRefreshToken(oauth, client, refreshToken, { scopes: [""] })

    expect(tokens.scope).toBe("vault")
  })

  it("revoking an unknown string records nothing", async () => {
    const { oauth, db, client } = await createKeyedStorageTest()

    oauth.revokeToken({ appId: client.client_id, token: "not-a-token" })

    expect(storedRevokedTokens(db)).toEqual([])
    expect(storedRefreshTokenKeys(db)).toEqual([])
  })

  it("logs scope_exceeds_grant reason when a refresh widens scope", async () => {
    const dir = await mkdtemp(join(tmpdir(), "oauth-keyed-log-test-"))
    const dbPath = join(dir, "oauth.db")
    const logs: LogCall[] = []
    const testLogger = recordingLogger(logs)
    const oauth = createOAuthProvider({
      ...TEST_URLS,
      memberSecrets: [],
      authToken: AUTH_TOKEN,
      dbPath,
      logger: testLogger,
    })
    const db = new Database(dbPath)
    onTestFinished(async () => {
      db.close()
      await rm(dir, { recursive: true, force: true })
    })
    const client = seedClient(db)
    const tokens = issueTokens(oauth, client)

    if (!tokens.refresh_token) throw new Error("no refresh token issued")
    const { refresh_token: refreshToken } = tokens
    logs.length = 0

    expect(() =>
      exchangeRefreshToken(oauth, client, refreshToken, { scopes: ["vault", "admin"] }),
    ).toThrow(new OAuthError("invalid_scope", "Requested scope exceeds the granted scope"))

    const event = logs.find((log) => log.message === "oauth_token_refresh_failed")
    expect(event).toEqual({
      level: "warn",
      message: "oauth_token_refresh_failed",
      data: {
        component: "oauth",
        reason: "scope_exceeds_grant",
        clientId: client.client_id,
        signInId: decodeSignInId(tokens.access_token),
      },
    })
  })
})

const EIGHT_DAYS_AGO = DateTime.now().minus({ days: 8 }).toUnixInteger()
const SIX_DAYS_AGO = DateTime.now().minus({ days: 6 }).toUnixInteger()
// Either side of the never-signed-in sweep's one-hour age. Read at seeding
// time: a value fixed when the file loads would leave the younger one only a
// minute before it ages past the sweep.
const sixtyOneMinutesAgo = (): number => DateTime.now().minus({ minutes: 61 }).toUnixInteger()
const fiftyNineMinutesAgo = (): number => DateTime.now().minus({ minutes: 59 }).toUnixInteger()
const SIXTY_DAYS_AHEAD = DateTime.now().plus({ days: 60 }).toUnixInteger()

const createOAuthDbPath = async (): Promise<string> => {
  const dir = await mkdtemp(join(tmpdir(), "oauth-clients-test-"))
  onTestFinished(async () => {
    await rm(dir, { recursive: true, force: true })
  })
  return join(dir, "oauth.db")
}

const openDb = (dbPath: string): Database.Database => {
  const db = new Database(dbPath)
  onTestFinished(() => {
    db.close()
  })
  return db
}

const seedClientIssuedAt = (db: Database.Database, clientId: string, issuedAt: number): void => {
  const client = {
    client_id: clientId,
    client_id_issued_at: issuedAt,
    client_secret: "test-secret",
    client_secret_expires_at: 0,
    redirect_uris: ["https://example.com/cb"],
    token_endpoint_auth_method: "none",
    grant_types: ["authorization_code", "refresh_token"],
    response_types: ["code"],
  }
  db.prepare("INSERT INTO clients (client_id, data) VALUES (?, ?)").run(
    clientId,
    JSON.stringify(client),
  )
}

const stampSignedIn = (db: Database.Database, clientId: string, signedInAt: number): void => {
  db.prepare("UPDATE clients SET signed_in_at = ? WHERE client_id = ?").run(signedInAt, clientId)
}

/** Each client's ID mapped to whether its row is stamped as signed in. */
const signInStates = (db: Database.Database): Record<string, boolean> => {
  const clientRows = db
    .prepare<[], { client_id: string; signed_in_at: number | null }>(
      "SELECT client_id, signed_in_at FROM clients",
    )
    .all()
  return Object.fromEntries(
    clientRows.map((clientRow) => [clientRow.client_id, clientRow.signed_in_at !== null]),
  )
}

/** The clients table as a version without signed_in_at created it, beside
 *  the refresh_tokens table of that version. */
const createDbWithoutSignedInAt = (dbPath: string): Database.Database => {
  const oldDb = new Database(dbPath)
  oldDb.exec(`
    CREATE TABLE clients (
      client_id TEXT PRIMARY KEY,
      data TEXT NOT NULL
    );
    CREATE TABLE refresh_tokens (
      token TEXT PRIMARY KEY,
      client_id TEXT NOT NULL,
      scopes TEXT NOT NULL,
      expires_at INTEGER NOT NULL
    );
  `)
  return oldDb
}

describe("OAuth client sign-in stamp", () => {
  const createStampTest = async (): Promise<{ oauth: OAuthProvider; db: Database.Database }> => {
    const dbPath = await createOAuthDbPath()
    const oauth = createOAuthProvider({
      ...TEST_URLS,
      memberSecrets: [],
      authToken: AUTH_TOKEN,
      dbPath,
      logger,
    })
    return { oauth, db: openDb(dbPath) }
  }

  it("stamps the client a code exchange issues tokens to, and no other client", async () => {
    const { oauth, db } = await createStampTest()
    const signingIn = oauth.registerClient({
      client_name: "signing-in",
      redirect_uris: ["https://example.com/cb"],
    })
    const bystander = oauth.registerClient({
      client_name: "bystander",
      redirect_uris: ["https://example.com/cb"],
    })

    const tokens = issueTokens(oauth, signingIn)

    expect(signInStates(db)).toEqual({
      [signingIn.client_id]: true,
      [bystander.client_id]: false,
      [decodeSignInId(tokens.access_token)]: true,
    })
  })

  it("stamps every row of a database created before the stamp existed, and logs the count", async () => {
    const dbPath = await createOAuthDbPath()
    const oldDb = createDbWithoutSignedInAt(dbPath)
    seedClientIssuedAt(oldDb, "holds-refresh-token", EIGHT_DAYS_AGO)
    oldDb
      .prepare(
        "INSERT INTO refresh_tokens (token, client_id, scopes, expires_at) VALUES (?, ?, ?, ?)",
      )
      .run(refreshTokenKey("live-token"), "holds-refresh-token", "vault", SIXTY_DAYS_AHEAD)
    // No token rows left, the state of a client whose tokens were revoked
    // or expired and then purged before the upgrade.
    seedClientIssuedAt(oldDb, "old-without-tokens", EIGHT_DAYS_AGO)
    seedClientIssuedAt(oldDb, "recent-without-tokens", SIX_DAYS_AGO)
    oldDb.close()
    const logs: LogCall[] = []

    createOAuthProvider({
      ...TEST_URLS,
      memberSecrets: [],
      authToken: AUTH_TOKEN,
      dbPath,
      logger: recordingLogger(logs),
    })

    expect(signInStates(openDb(dbPath))).toEqual({
      "holds-refresh-token": true,
      "old-without-tokens": true,
      "recent-without-tokens": true,
    })
    const markedLogs = logs.filter((log) => log.message === "oauth_clients_marked_signed_in")
    expect(markedLogs).toEqual([
      {
        level: "info",
        message: "oauth_clients_marked_signed_in",
        data: { component: "oauth", markedClientCount: 3 },
      },
    ])
  })

  it("stamps existing rows only on the boot that adds the column", async () => {
    const dbPath = await createOAuthDbPath()
    const oldDb = createDbWithoutSignedInAt(dbPath)
    seedClientIssuedAt(oldDb, "present-at-upgrade", SIX_DAYS_AGO)
    oldDb.close()
    createOAuthProvider({
      ...TEST_URLS,
      memberSecrets: [],
      authToken: AUTH_TOKEN,
      dbPath,
      logger,
    })
    const db = openDb(dbPath)
    // Young enough that the second boot's sweep keeps it
    seedClientIssuedAt(db, "registered-after-upgrade", fiftyNineMinutesAgo())
    const logs: LogCall[] = []

    createOAuthProvider({
      ...TEST_URLS,
      memberSecrets: [],
      authToken: AUTH_TOKEN,
      dbPath,
      logger: recordingLogger(logs),
    })

    expect(signInStates(db)).toEqual({
      "present-at-upgrade": true,
      "registered-after-upgrade": false,
    })
    const markedLogs = logs.filter((log) => log.message === "oauth_clients_marked_signed_in")
    expect(markedLogs).toEqual([])
  })

  it("adds no column when stamping the existing rows fails, so the next boot upgrades again", async () => {
    const dbPath = await createOAuthDbPath()
    const oldDb = createDbWithoutSignedInAt(dbPath)
    seedClientIssuedAt(oldDb, "present-at-upgrade", EIGHT_DAYS_AGO)
    oldDb.exec(`
      CREATE TRIGGER block_stamp BEFORE UPDATE ON clients
      BEGIN SELECT RAISE(ABORT, 'stamp blocked'); END;
    `)
    oldDb.close()

    const bootOnBlockedStamp = (): void => {
      createOAuthProvider({
        ...TEST_URLS,
        memberSecrets: [],
        authToken: AUTH_TOKEN,
        dbPath,
        logger,
      })
    }

    expect(bootOnBlockedStamp).toThrow(
      new Database.SqliteError("stamp blocked", "SQLITE_CONSTRAINT_TRIGGER"),
    )
    const db = openDb(dbPath)
    const columns = db
      .prepare<[], { name: string }>("SELECT name FROM pragma_table_info('clients')")
      .all()
    expect(columns.map((column) => column.name)).toEqual(["client_id", "data"])

    db.exec("DROP TRIGGER block_stamp")
    createOAuthProvider({
      ...TEST_URLS,
      memberSecrets: [],
      authToken: AUTH_TOKEN,
      dbPath,
      logger,
    })

    expect(signInStates(db)).toEqual({ "present-at-upgrade": true })
  })
})

const storedClientIds = (db: Database.Database): string[] => {
  return db
    .prepare<[], { client_id: string }>("SELECT client_id FROM clients ORDER BY client_id")
    .all()
    .map((clientRow) => clientRow.client_id)
}

describe("OAuth never-signed-in client sweep", () => {
  const createSweepTest = async (): Promise<{
    dbPath: string
    logs: LogCall[]
  }> => {
    const dbPath = await createOAuthDbPath()
    // A first boot creates the schema so clients can be seeded before the
    // boot under test.
    createOAuthProvider({
      ...TEST_URLS,
      memberSecrets: [],
      authToken: AUTH_TOKEN,
      dbPath,
      logger,
    })
    return { dbPath, logs: [] }
  }

  it("sweeps a client older than an hour that never signed in, at boot", async () => {
    const { dbPath, logs } = await createSweepTest()
    const db = openDb(dbPath)
    seedClientIssuedAt(db, "old-never-signed-in", sixtyOneMinutesAgo())

    createOAuthProvider({
      ...TEST_URLS,
      memberSecrets: [],
      authToken: AUTH_TOKEN,
      dbPath,
      logger: recordingLogger(logs),
    })

    expect(storedClientIds(db)).toEqual([])
    const sweep = logs.find((log) => log.message === "oauth_clients_swept")
    expect(sweep).toEqual({
      level: "info",
      message: "oauth_clients_swept",
      data: { component: "oauth", sweptClientCount: 1, maxAgeSeconds: 3600 },
    })
  })

  it("keeps a client younger than an hour that never signed in", async () => {
    const { dbPath, logs } = await createSweepTest()
    const db = openDb(dbPath)
    seedClientIssuedAt(db, "recent-never-signed-in", fiftyNineMinutesAgo())

    createOAuthProvider({
      ...TEST_URLS,
      memberSecrets: [],
      authToken: AUTH_TOKEN,
      dbPath,
      logger: recordingLogger(logs),
    })

    expect(storedClientIds(db)).toEqual(["recent-never-signed-in"])
    const sweepLogs = logs.filter((log) => log.message === "oauth_clients_swept")
    expect(sweepLogs).toEqual([])
  })

  it("keeps an old client that signed in but holds no tokens", async () => {
    const { dbPath } = await createSweepTest()
    const db = openDb(dbPath)
    // It has no token rows, as after its grant was revoked and its
    // revocation record purged.
    seedClientIssuedAt(db, "signed-in-without-tokens", EIGHT_DAYS_AGO)
    stampSignedIn(db, "signed-in-without-tokens", EIGHT_DAYS_AGO)
    // The same boot must sweep this one, which proves the sweep ran.
    seedClientIssuedAt(db, "old-never-signed-in", sixtyOneMinutesAgo())

    createOAuthProvider({
      ...TEST_URLS,
      memberSecrets: [],
      authToken: AUTH_TOKEN,
      dbPath,
      logger,
    })

    expect(storedClientIds(db)).toEqual(["signed-in-without-tokens"])
  })

  it("keeps an old registration that a sign-in was made with, and that sign-in", async () => {
    const { dbPath } = await createSweepTest()
    const db = openDb(dbPath)
    const oauth = createOAuthProvider({
      ...TEST_URLS,
      memberSecrets: [],
      authToken: AUTH_TOKEN,
      dbPath,
      logger,
    })
    seedClientIssuedAt(db, "old-signed-in", sixtyOneMinutesAgo())
    seedClientIssuedAt(db, "old-never-signed-in", sixtyOneMinutesAgo())
    const signingIn = oauth.getClient("old-signed-in")

    if (!signingIn) throw new Error("the seeded registration was not found")
    const tokens = issueTokens(oauth, signingIn)

    createOAuthProvider({
      ...TEST_URLS,
      memberSecrets: [],
      authToken: AUTH_TOKEN,
      dbPath,
      logger,
    })

    expect(storedClientIds(db)).toEqual(
      ["old-signed-in", decodeSignInId(tokens.access_token)].toSorted(),
    )
  })

  it("sweeps before each registration so the table does not wait for a reboot", async () => {
    const { dbPath } = await createSweepTest()
    const db = openDb(dbPath)
    const oauth = createOAuthProvider({
      ...TEST_URLS,
      memberSecrets: [],
      authToken: AUTH_TOKEN,
      dbPath,
      logger,
    })
    // Seeded after the boot so the registration itself has to sweep it.
    seedClientIssuedAt(db, "old-never-signed-in", sixtyOneMinutesAgo())

    const registered = oauth.registerClient({
      client_name: "fresh",
      redirect_uris: ["https://example.com/cb"],
    })

    expect(storedClientIds(db)).toEqual([registered.client_id])
  })

  // The sweep's range test, written out here so that a sweep no longer built on
  // the indexed expression matches no prepared statement and fails the test.
  const SWEEP_RANGE_TEST = "json_extract(data, '$.client_id_issued_at') < ?"

  /** The detail text of each row of `sql`'s query plan. The sweep binds one
   *  integer, the cutoff, which the plan does not depend on. */
  const queryPlanDetails = (db: Database.Database, sql: string): string[] => {
    return db
      .prepare<[number], { detail: string }>(`EXPLAIN QUERY PLAN ${sql}`)
      .all(0)
      .map((planRow) => planRow.detail)
  }

  it.each([
    { label: "a database this version creates", createPriorSchema: (): void => undefined },
    {
      label: "a database created before signed_in_at existed",
      createPriorSchema: (dbPath: string): void => {
        createDbWithoutSignedInAt(dbPath).close()
      },
    },
  ])(
    "reads only the rows it deletes, through the never-signed-in index, on $label",
    async ({ createPriorSchema }) => {
      const dbPath = await createOAuthDbPath()
      createPriorSchema(dbPath)
      const prepareSpy = vi.spyOn(Database.prototype, "prepare")
      onTestFinished(() => {
        prepareSpy.mockRestore()
      })

      createOAuthProvider({
        ...TEST_URLS,
        memberSecrets: [],
        authToken: AUTH_TOKEN,
        dbPath,
        logger,
      })

      const preparedSql = prepareSpy.mock.calls.map(([sql]) => sql.replace(/\s+/g, " ").trim())
      prepareSpy.mockRestore()
      const sweepSql = preparedSql.filter((sql) => sql.includes(SWEEP_RANGE_TEST))
      const db = openDb(dbPath)
      const queryPlans = sweepSql.map((sql) => queryPlanDetails(db, sql))
      expect(queryPlans).toEqual([
        ["SEARCH clients USING INDEX clients_never_signed_in_by_issued_at (<expr><?)"],
      ])
    },
  )
})

/** A JSON value of `depth` nested arrays, the shape of the crafted jwks. SQLite
 *  counts the registration object around it as one more level. */
const nestedArrays = (depth: number): unknown => {
  return JSON.parse(`${"[".repeat(depth)}${"]".repeat(depth)}`)
}

/** The clients table as a version with signed_in_at, but before the
 *  readability check and the sweep index, created it. Only such a table can
 *  store a row SQLite cannot read. */
const createDbWithoutSweepIndex = (dbPath: string): Database.Database => {
  const oldDb = new Database(dbPath)
  oldDb.exec(`
    CREATE TABLE clients (
      client_id TEXT PRIMARY KEY,
      data TEXT NOT NULL,
      signed_in_at INTEGER
    );
  `)
  return oldDb
}

const seedClientData = (db: Database.Database, clientId: string, client: object): void => {
  db.prepare("INSERT INTO clients (client_id, data) VALUES (?, ?)").run(
    clientId,
    JSON.stringify(client),
  )
}

describe("OAuth registrations SQLite cannot read", () => {
  it("refuses a registration whose jwks nests 1,000 arrays deep, stores nothing and warns", async () => {
    const dbPath = await createOAuthDbPath()
    const logs: LogCall[] = []
    const oauth = createOAuthProvider({
      ...TEST_URLS,
      memberSecrets: [],
      authToken: AUTH_TOKEN,
      dbPath,
      logger: recordingLogger(logs),
    })

    const register = (): RegisteredClient => {
      return oauth.registerClient({
        redirect_uris: ["https://example.com/cb"],
        jwks: nestedArrays(1000),
      })
    }

    expect(register).toThrow(
      new OAuthError("invalid_client_metadata", "Client metadata is nested too deeply to store"),
    )
    expect(storedClientIds(openDb(dbPath))).toEqual([])
    const refusedLogs = logs.filter((log) => log.message === "oauth_client_registration_refused")
    expect(refusedLogs).toEqual([
      {
        level: "warn",
        message: "oauth_client_registration_refused",
        data: { component: "oauth", reason: "unreadable_json" },
      },
    ])
  })

  it("stores a registration whose jwks nests 999 arrays deep", async () => {
    const dbPath = await createOAuthDbPath()
    const oauth = createOAuthProvider({
      ...TEST_URLS,
      memberSecrets: [],
      authToken: AUTH_TOKEN,
      dbPath,
      logger,
    })

    const registered = oauth.registerClient({
      redirect_uris: ["https://example.com/cb"],
      jwks: nestedArrays(999),
    })

    expect(storedClientIds(openDb(dbPath))).toEqual([registered.client_id])
  })

  it("deletes at boot a never-signed-in registration SQLite cannot read, and keeps the others", async () => {
    const dbPath = await createOAuthDbPath()
    const oldDb = createDbWithoutSweepIndex(dbPath)
    // All three are young enough that the boot's sweep keeps them by age.
    seedClientData(oldDb, "unreadable-never-signed-in", {
      client_id_issued_at: fiftyNineMinutesAgo(),
      jwks: nestedArrays(1000),
    })
    seedClientIssuedAt(oldDb, "readable-never-signed-in", fiftyNineMinutesAgo())
    seedClientData(oldDb, "unreadable-signed-in", {
      client_id_issued_at: fiftyNineMinutesAgo(),
      jwks: nestedArrays(1000),
    })
    stampSignedIn(oldDb, "unreadable-signed-in", fiftyNineMinutesAgo())
    oldDb.close()
    const logs: LogCall[] = []

    createOAuthProvider({
      ...TEST_URLS,
      memberSecrets: [],
      authToken: AUTH_TOKEN,
      dbPath,
      logger: recordingLogger(logs),
    })

    expect(storedClientIds(openDb(dbPath))).toEqual([
      "readable-never-signed-in",
      "unreadable-signed-in",
    ])
    const deletedLogs = logs.filter((log) => log.message === "oauth_unreadable_clients_deleted")
    expect(deletedLogs).toEqual([
      {
        level: "warn",
        message: "oauth_unreadable_clients_deleted",
        data: { component: "oauth", deletedUnreadableClientCount: 1 },
      },
    ])
  })

  it("logs no deletion on a boot whose only unreadable registration signed in", async () => {
    const dbPath = await createOAuthDbPath()
    const oldDb = createDbWithoutSweepIndex(dbPath)
    // The boot's delete must pass over this row, so it finds nothing to delete.
    seedClientData(oldDb, "unreadable-signed-in", {
      client_id_issued_at: fiftyNineMinutesAgo(),
      jwks: nestedArrays(1000),
    })
    stampSignedIn(oldDb, "unreadable-signed-in", fiftyNineMinutesAgo())
    oldDb.close()
    const logs: LogCall[] = []

    createOAuthProvider({
      ...TEST_URLS,
      memberSecrets: [],
      authToken: AUTH_TOKEN,
      dbPath,
      logger: recordingLogger(logs),
    })

    expect(storedClientIds(openDb(dbPath))).toEqual(["unreadable-signed-in"])
    const deletedLogs = logs.filter((log) => log.message === "oauth_unreadable_clients_deleted")
    expect(deletedLogs).toEqual([])
  })
})

const SIZE_TEST_REDIRECT_URI = "https://example.com/cb"

const storedDataBytes = (db: Database.Database, clientId: string): number => {
  const storedRow = db
    .prepare<[string], { data: string }>("SELECT data FROM clients WHERE client_id = ?")
    .get(clientId)

  if (!storedRow) throw new Error(`no stored registration for ${clientId}`)
  return Buffer.byteLength(storedRow.data)
}

/** The stored size of a registration whose client_name is empty, measured in
 *  a scratch database. The credentials the server adds have fixed lengths, so
 *  each byte added to the name adds one stored byte. */
const storedBytesWithEmptyName = async (): Promise<number> => {
  const dbPath = await createOAuthDbPath()
  const oauth = createOAuthProvider({
    ...TEST_URLS,
    memberSecrets: [],
    authToken: AUTH_TOKEN,
    dbPath,
    logger,
  })
  const registered = oauth.registerClient({
    client_name: "",
    redirect_uris: [SIZE_TEST_REDIRECT_URI],
  })
  return storedDataBytes(openDb(dbPath), registered.client_id)
}

describe("OAuth registration stored-size cap", () => {
  it("stores a registration whose stored JSON is exactly 9,216 bytes", async () => {
    const emptyNameBytes = await storedBytesWithEmptyName()
    const dbPath = await createOAuthDbPath()
    const oauth = createOAuthProvider({
      ...TEST_URLS,
      memberSecrets: [],
      authToken: AUTH_TOKEN,
      dbPath,
      logger,
    })

    const registered = oauth.registerClient({
      client_name: "n".repeat(9216 - emptyNameBytes),
      redirect_uris: [SIZE_TEST_REDIRECT_URI],
    })

    const db = openDb(dbPath)
    expect(storedClientIds(db)).toEqual([registered.client_id])
    expect(storedDataBytes(db, registered.client_id)).toBe(9216)
  })

  it("refuses a registration whose stored JSON is 9,217 bytes, counting a two-byte character as two, stores nothing and warns", async () => {
    const emptyNameBytes = await storedBytesWithEmptyName()
    const dbPath = await createOAuthDbPath()
    const logs: LogCall[] = []
    const oauth = createOAuthProvider({
      ...TEST_URLS,
      memberSecrets: [],
      authToken: AUTH_TOKEN,
      dbPath,
      logger: recordingLogger(logs),
    })
    // "é" is two UTF-8 bytes but one UTF-16 unit, so the stored JSON is 9,217
    // bytes long but only 9,216 units: a cap on string length would store it.
    const clientName = `${"n".repeat(9217 - emptyNameBytes - 2)}é`

    const register = (): RegisteredClient => {
      return oauth.registerClient({
        client_name: clientName,
        redirect_uris: [SIZE_TEST_REDIRECT_URI],
      })
    }

    expect(register).toThrow(
      new OAuthError("invalid_client_metadata", "Client metadata is too large to store"),
    )
    expect(storedClientIds(openDb(dbPath))).toEqual([])
    const refusedLogs = logs.filter((log) => log.message === "oauth_client_registration_refused")
    expect(refusedLogs).toEqual([
      {
        level: "warn",
        message: "oauth_client_registration_refused",
        data: { component: "oauth", reason: "too_large", storedBytes: 9217 },
      },
    ])
  })
})

// Fake fixtures, long enough to pass the length check.
const ALICE = { name: "alice", secret: "alice".repeat(8) }
const BOB = { name: "bob", secret: "bob".repeat(12) }

// Mirrors the provider's fingerprint derivation, so tests read the stored value
// without importing production as its own oracle.
const memberApprovalKey = (secret: string, authToken = AUTH_TOKEN): string => {
  return createHmac("sha256", authToken).update(`member-secret:${secret}`).digest("hex")
}

describe("OAuth member secrets", () => {
  type StoredApproval = {
    app_id: string
    approved_by: string | null
    approved_key: string | null
  }

  /** Every sign-in's app and approval, in the order they were made. */
  const storedApprovals = (db: Database.Database): StoredApproval[] => {
    return db
      .prepare<[], StoredApproval>(
        `SELECT json_extract(data, '$.app_id') AS app_id, approved_by, approved_key
         FROM clients WHERE app_id IS NOT NULL ORDER BY rowid`,
      )
      .all()
  }

  const bootProvider = (params: {
    dbPath: string
    memberSecrets: ReadonlyArray<{ name: string; secret: string }>
    authToken?: string
    logger?: Logger
  }): OAuthProvider => {
    return createOAuthProvider({
      ...TEST_URLS,
      memberSecrets: params.memberSecrets,
      authToken: params.authToken ?? AUTH_TOKEN,
      dbPath: params.dbPath,
      logger: params.logger ?? logger,
    })
  }

  type SignInParams = {
    oauth: OAuthProvider
    client: RegisteredClient
    /** MCP_AUTH_TOKEN or a member's secret, typed on the consent page. */
    submittedToken: string
  }

  /** Runs consent with the given token, then the code exchange. */
  const signInForTokens = ({ oauth, client, submittedToken }: SignInParams): OAuthTokens => {
    const code = approveConsent(oauth, startAuthFlow(oauth, client), { submittedToken })
    return exchangeAuthorizationCode(oauth, client, code)
  }

  /** Signs in as signInForTokens does and returns the refresh token. */
  const signIn = (params: SignInParams): string => {
    const tokens = signInForTokens(params)

    if (!tokens.refresh_token) throw new Error("no refresh token issued")
    return tokens.refresh_token
  }

  it("adds empty approval columns to a database created before them", async () => {
    const dbPath = await createOAuthDbPath()
    const oldDb = createDbWithoutSignedInAt(dbPath)
    seedClientIssuedAt(oldDb, "present-at-upgrade", SIX_DAYS_AGO)
    oldDb.close()

    bootProvider({ dbPath, memberSecrets: [ALICE] })

    const db = openDb(dbPath)
    const columns = db
      .prepare<[], { name: string }>("SELECT name FROM pragma_table_info('clients')")
      .all()
    expect(columns.map((column) => column.name)).toEqual([
      "client_id",
      "data",
      "signed_in_at",
      "approved_by",
      "approved_key",
    ])
    expect(db.prepare("SELECT client_id, approved_by, approved_key FROM clients").all()).toEqual([
      { client_id: "present-at-upgrade", approved_by: null, approved_key: null },
    ])
  })

  it("records who approved each sign-in, and ends none when someone else approves the same app", async () => {
    const dbPath = await createOAuthDbPath()
    const oauth = bootProvider({ dbPath, memberSecrets: [ALICE, BOB] })
    const db = openDb(dbPath)
    const client = seedClient(db)

    const refreshTokens = [ALICE.secret, BOB.secret, AUTH_TOKEN, ALICE.secret].map(
      (submittedToken) => signIn({ oauth, client, submittedToken }),
    )

    const aliceKey = memberApprovalKey(ALICE.secret)
    expect(storedApprovals(db)).toEqual([
      { app_id: "test-client", approved_by: "alice", approved_key: aliceKey },
      { app_id: "test-client", approved_by: "bob", approved_key: memberApprovalKey(BOB.secret) },
      { app_id: "test-client", approved_by: null, approved_key: null },
      { app_id: "test-client", approved_by: "alice", approved_key: aliceKey },
    ])
    expect(storedRefreshTokenKeys(db)).toEqual(
      refreshTokens.map((token) => refreshTokenKey(token)).toSorted(),
    )
    expect(storedRevokedClients(db)).toEqual([])
  })

  it("records a name only when the client redeems the approved code", async () => {
    const dbPath = await createOAuthDbPath()
    const oauth = bootProvider({ dbPath, memberSecrets: [ALICE, BOB] })
    const db = openDb(dbPath)
    const client = seedClient(db)
    signIn({ oauth, client, submittedToken: ALICE.secret })

    // Bob approves a consent for Alice's client, but the code goes to her
    // client's callback, which never redeems it.
    const requestId = startAuthFlow(oauth, client)
    approveConsent(oauth, requestId, { submittedToken: BOB.secret })

    expect(storedApprovals(db)).toEqual([
      {
        app_id: "test-client",
        approved_by: "alice",
        approved_key: memberApprovalKey(ALICE.secret),
      },
    ])
  })

  it("resolves the member's name for a sign-in a member approved and none for any other", async () => {
    const dbPath = await createOAuthDbPath()
    const oauth = bootProvider({ dbPath, memberSecrets: [ALICE] })
    const client = seedClient(openDb(dbPath))
    const aliceTokens = signInForTokens({ oauth, client, submittedToken: ALICE.secret })
    const ownerTokens = signInForTokens({ oauth, client, submittedToken: AUTH_TOKEN })

    expect({
      alice: oauth.resolveApprovedBy(decodeSignInId(aliceTokens.access_token)),
      owner: oauth.resolveApprovedBy(decodeSignInId(ownerTokens.access_token)),
      staticBearer: oauth.resolveApprovedBy("static"),
    }).toEqual({ alice: "alice", owner: undefined, staticBearer: undefined })
  })

  // The row of an app that MCP_AUTH_TOKEN approved holds no name, so a check for a
  // name in place of the row would sign the owner's own apps out.
  it.each([
    { label: "a member", submittedToken: ALICE.secret },
    { label: "MCP_AUTH_TOKEN", submittedToken: AUTH_TOKEN },
  ])(
    "accepts an access token $label approved until its sign-in is gone from the database",
    async ({ submittedToken }) => {
      const dbPath = await createOAuthDbPath()
      const oauth = bootProvider({ dbPath, memberSecrets: [ALICE] })
      const db = openDb(dbPath)
      const { access_token: accessToken } = signInForTokens({
        oauth,
        client: seedClient(db),
        submittedToken,
      })
      const signInId = decodeSignInId(accessToken)

      const acceptedAuthInfo = await oauth.verifyAccessToken(accessToken)
      db.prepare("DELETE FROM clients WHERE client_id = ?").run(signInId)

      expect(acceptedAuthInfo.clientId).toBe(signInId)
      await expect(oauth.verifyAccessToken(accessToken)).rejects.toStrictEqual(
        new SdkOAuthError(OAuthErrorCode.InvalidToken, "Token expired or invalid"),
      )
    },
  )

  /** Signs in three clients (alice's, bob's and the owner's) on a first boot
   *  that lists both names. */
  const signInThreeClients = async () => {
    const dbPath = await createOAuthDbPath()
    const oauth = bootProvider({ dbPath, memberSecrets: [ALICE, BOB] })
    const db = openDb(dbPath)
    const signInClient = (clientId: string, submittedToken: string) => {
      const tokens = signInForTokens({ oauth, client: seedClient(db, clientId), submittedToken })

      if (!tokens.refresh_token) throw new Error("no refresh token issued")
      return {
        accessToken: tokens.access_token,
        refreshToken: tokens.refresh_token,
        signInId: decodeSignInId(tokens.access_token),
      }
    }
    const alice = signInClient("alice-client", ALICE.secret)
    const bob = signInClient("bob-client", BOB.secret)
    const owner = signInClient("owner-client", AUTH_TOKEN)
    return { dbPath, db, alice, bob, owner }
  }

  it("ends a removed name's sign-ins at boot and keeps everyone else's", async () => {
    const { dbPath, db, alice, bob, owner } = await signInThreeClients()
    const logs: LogCall[] = []

    const secondBoot = bootProvider({
      dbPath,
      memberSecrets: [BOB],
      logger: recordingLogger(logs),
    })

    expect(storedRefreshTokenKeys(db)).toEqual(
      [refreshTokenKey(bob.refreshToken), refreshTokenKey(owner.refreshToken)].toSorted(),
    )
    await expect(secondBoot.verifyAccessToken(alice.accessToken)).rejects.toStrictEqual(
      new SdkOAuthError(OAuthErrorCode.InvalidToken, "Token has been revoked"),
    )
    const keptSignIns = await Promise.all([
      secondBoot.verifyAccessToken(bob.accessToken),
      secondBoot.verifyAccessToken(owner.accessToken),
    ])
    expect(keptSignIns.map((authInfo) => authInfo.clientId)).toEqual([bob.signInId, owner.signInId])
    expect(storedApprovals(db)).toEqual([
      { app_id: "alice-client", approved_by: null, approved_key: null },
      { app_id: "bob-client", approved_by: "bob", approved_key: memberApprovalKey(BOB.secret) },
      { app_id: "owner-client", approved_by: null, approved_key: null },
    ])
    expect(logs.filter((log) => log.message === "oauth_member_grants_revoked")).toEqual([
      {
        level: "info",
        message: "oauth_member_grants_revoked",
        data: { component: "oauth", names: ["alice"], endedSignInCount: 1 },
      },
    ])
  })

  it("ends nothing more on a later boot with the same list", async () => {
    const { dbPath, db, alice } = await signInThreeClients()
    bootProvider({ dbPath, memberSecrets: [BOB] })
    const approvalsAfterRemoval = storedApprovals(db)
    const cutoffsAfterRemoval = storedRevokedClients(db)
    expect(cutoffsAfterRemoval.map((cutoff) => cutoff.client_id)).toEqual([alice.signInId])
    const logs: LogCall[] = []

    bootProvider({ dbPath, memberSecrets: [BOB], logger: recordingLogger(logs) })

    expect(storedApprovals(db)).toEqual(approvalsAfterRemoval)
    expect(storedRevokedClients(db)).toEqual(cutoffsAfterRemoval)
    expect(logs.filter((log) => log.message === "oauth_member_grants_revoked")).toEqual([])
  })

  it("ends nothing when every approving member secret is still listed", async () => {
    const { dbPath, db, alice, bob, owner } = await signInThreeClients()
    const logs: LogCall[] = []

    bootProvider({ dbPath, memberSecrets: [ALICE, BOB], logger: recordingLogger(logs) })

    expect(storedRefreshTokenKeys(db)).toEqual(
      [alice, bob, owner].map(({ refreshToken }) => refreshTokenKey(refreshToken)).toSorted(),
    )
    expect(storedRevokedClients(db)).toEqual([])
    expect(logs.filter((log) => log.message === "oauth_member_grants_revoked")).toEqual([])
  })

  it("ends a name's sign-ins when its secret changed", async () => {
    const { dbPath, db, alice, bob, owner } = await signInThreeClients()
    const logs: LogCall[] = []
    const replacedAlice = { name: "alice", secret: "replaced".repeat(5) }

    bootProvider({
      dbPath,
      memberSecrets: [replacedAlice, BOB],
      logger: recordingLogger(logs),
    })

    expect(storedRefreshTokenKeys(db)).toEqual(
      [refreshTokenKey(bob.refreshToken), refreshTokenKey(owner.refreshToken)].toSorted(),
    )
    expect(storedRevokedClients(db).map((cutoff) => cutoff.client_id)).toEqual([alice.signInId])
    expect(logs.filter((log) => log.message === "oauth_member_grants_revoked")).toEqual([
      {
        level: "info",
        message: "oauth_member_grants_revoked",
        data: { component: "oauth", names: ["alice"], endedSignInCount: 1 },
      },
    ])
  })

  it("ends a renamed entry's sign-ins though its secret is unchanged", async () => {
    const { dbPath, db, alice, bob, owner } = await signInThreeClients()
    const logs: LogCall[] = []
    const renamedAlice = { name: "alicia", secret: ALICE.secret }

    bootProvider({
      dbPath,
      memberSecrets: [renamedAlice, BOB],
      logger: recordingLogger(logs),
    })

    expect(storedRefreshTokenKeys(db)).toEqual(
      [refreshTokenKey(bob.refreshToken), refreshTokenKey(owner.refreshToken)].toSorted(),
    )
    expect(storedRevokedClients(db).map((cutoff) => cutoff.client_id)).toEqual([alice.signInId])
    expect(storedApprovals(db)).toEqual([
      { app_id: "alice-client", approved_by: null, approved_key: null },
      { app_id: "bob-client", approved_by: "bob", approved_key: memberApprovalKey(BOB.secret) },
      { app_id: "owner-client", approved_by: null, approved_key: null },
    ])
    expect(logs.filter((log) => log.message === "oauth_member_grants_revoked")).toEqual([
      {
        level: "info",
        message: "oauth_member_grants_revoked",
        data: { component: "oauth", names: ["alice"], endedSignInCount: 1 },
      },
    ])
  })

  it("ends only the sign-ins still open when a member is removed after signing out", async () => {
    const dbPath = await createOAuthDbPath()
    const firstBoot = bootProvider({ dbPath, memberSecrets: [ALICE] })
    const client = seedClient(openDb(dbPath))
    const signedOutToken = signIn({ oauth: firstBoot, client, submittedToken: ALICE.secret })
    signIn({ oauth: firstBoot, client, submittedToken: ALICE.secret })
    firstBoot.revokeToken({ appId: client.client_id, token: signedOutToken })
    const logs: LogCall[] = []

    bootProvider({ dbPath, memberSecrets: [], logger: recordingLogger(logs) })

    const endedLogs = logs.filter((log) => log.message === "oauth_member_grants_revoked")
    expect(endedLogs.map((log) => log.data)).toEqual([
      { component: "oauth", names: ["alice"], endedSignInCount: 1 },
    ])
  })

  it("names a removed member once in the log however many of their sign-ins it ends", async () => {
    const dbPath = await createOAuthDbPath()
    const firstBoot = bootProvider({ dbPath, memberSecrets: [ALICE] })
    const db = openDb(dbPath)
    const signInIds = ["alice-desktop", "alice-phone"].map((clientId) => {
      const tokens = signInForTokens({
        oauth: firstBoot,
        client: seedClient(db, clientId),
        submittedToken: ALICE.secret,
      })
      return decodeSignInId(tokens.access_token)
    })
    const logs: LogCall[] = []

    bootProvider({ dbPath, memberSecrets: [], logger: recordingLogger(logs) })

    expect(storedRevokedClients(db).map((cutoff) => cutoff.client_id)).toEqual(signInIds.toSorted())
    expect(logs.filter((log) => log.message === "oauth_member_grants_revoked")).toEqual([
      {
        level: "info",
        message: "oauth_member_grants_revoked",
        data: { component: "oauth", names: ["alice"], endedSignInCount: 2 },
      },
    ])
  })

  it("ends every member's sign-in when MCP_AUTH_TOKEN changes", async () => {
    const { dbPath, db, alice, bob, owner } = await signInThreeClients()
    const logs: LogCall[] = []

    bootProvider({
      dbPath,
      memberSecrets: [ALICE, BOB],
      authToken: OTHER_AUTH_TOKEN,
      logger: recordingLogger(logs),
    })

    // The owner's refresh token stays stored, unreachable under the new key, as
    // after any rotation. Ending the members' sign-ins deletes theirs.
    expect(storedRefreshTokenKeys(db)).toEqual([refreshTokenKey(owner.refreshToken)])
    expect(storedRevokedClients(db).map((cutoff) => cutoff.client_id)).toEqual(
      [alice.signInId, bob.signInId].toSorted(),
    )
    expect(storedApprovals(db)).toEqual([
      { app_id: "alice-client", approved_by: null, approved_key: null },
      { app_id: "bob-client", approved_by: null, approved_key: null },
      { app_id: "owner-client", approved_by: null, approved_key: null },
    ])
    expect(logs.filter((log) => log.message === "oauth_member_grants_revoked")).toEqual([
      {
        level: "info",
        message: "oauth_member_grants_revoked",
        data: { component: "oauth", names: ["alice", "bob"], endedSignInCount: 2 },
      },
    ])
  })
})

describe("OAuth sign-ins", () => {
  const OTHER_DOCUMENT_APP: SignInApp = {
    id: "https://other.example/client.json",
    name: "Other App",
    publishedBy: "other.example",
  }

  type SignIn = { app: SignInApp; signInId: string; accessToken: string; refreshToken: string }

  const INVALID_REFRESH_TOKEN = new OAuthError("invalid_grant", "Refresh token expired or invalid")
  const TOKEN_REVOKED = new SdkOAuthError(OAuthErrorCode.InvalidToken, "Token has been revoked")

  const bootProvider = (
    dbPath: string,
    {
      memberSecrets = [ALICE, BOB],
      authToken = AUTH_TOKEN,
      providerLogger = logger,
    }: {
      memberSecrets?: ReadonlyArray<typeof ALICE>
      authToken?: string
      providerLogger?: Logger
    } = {},
  ): OAuthProvider => {
    return createOAuthProvider({
      ...TEST_URLS,
      memberSecrets,
      authToken,
      dbPath,
      logger: providerLogger,
    })
  }

  const registerApp = (oauth: OAuthProvider): SignInApp => {
    return toApp(
      oauth.registerClient({
        client_name: "Registered App",
        redirect_uris: ["https://example.com/cb"],
      }),
    )
  }

  /** Runs consent with MCP_AUTH_TOKEN, or with a member's secret. */
  const approveSignIn = (
    oauth: OAuthProvider,
    app: SignInApp,
    submittedToken = AUTH_TOKEN,
  ): string => {
    const requestId = oauth.startAuthorization({ app, request: SIGN_IN_REQUEST })
    return approveConsent(oauth, requestId, { submittedToken })
  }

  const toSignIn = (app: SignInApp, tokens: OAuthTokens): SignIn => {
    if (!tokens.refresh_token) throw new Error("no refresh token issued")
    return {
      app,
      signInId: decodeSignInId(tokens.access_token),
      accessToken: tokens.access_token,
      refreshToken: tokens.refresh_token,
    }
  }

  const redeem = (oauth: OAuthProvider, app: SignInApp, code: string): SignIn => {
    const tokens = oauth.exchangeAuthorizationCode({
      appId: app.id,
      code,
      codeVerifier: TEST_VERIFIER,
      resource: undefined,
    })
    return toSignIn(app, tokens)
  }

  const signIn = (oauth: OAuthProvider, app: SignInApp, submittedToken = AUTH_TOKEN): SignIn => {
    return redeem(oauth, app, approveSignIn(oauth, app, submittedToken))
  }

  /** The sign-in's tokens after one refresh, which uses up its old one. */
  const refreshSignIn = (
    oauth: OAuthProvider,
    { app, refreshToken }: Pick<SignIn, "app" | "refreshToken">,
  ): SignIn => {
    const tokens = oauth.exchangeRefreshToken({
      appId: app.id,
      refreshToken,
      scopes: undefined,
      resource: undefined,
    })
    return toSignIn(app, tokens)
  }

  const accessTokenWorks = async (oauth: OAuthProvider, accessToken: string): Promise<boolean> => {
    try {
      await oauth.verifyAccessToken(accessToken)
      return true
    } catch (error) {
      if (error instanceof SdkOAuthError && error.code === OAuthErrorCode.InvalidToken) return false
      throw error
    }
  }

  /** Uses up the refresh token. */
  const refreshTokenWorks = (oauth: OAuthProvider, probed: SignIn): boolean => {
    try {
      refreshSignIn(oauth, probed)
      return true
    } catch (error) {
      if (error instanceof OAuthError && error.code === "invalid_grant") return false
      throw error
    }
  }

  /** What still works of a sign-in. Uses up its refresh token. */
  const probeSignIn = async (
    oauth: OAuthProvider,
    probed: SignIn,
  ): Promise<{ access: boolean; refresh: boolean }> => {
    return {
      access: await accessTokenWorks(oauth, probed.accessToken),
      refresh: refreshTokenWorks(oauth, probed),
    }
  }

  const probeAll = async (
    oauth: OAuthProvider,
    signIns: Readonly<Record<string, SignIn>>,
  ): Promise<Record<string, { access: boolean; refresh: boolean }>> => {
    const probes = Object.entries(signIns).map(async ([label, probed]) => {
      return [label, await probeSignIn(oauth, probed)] as const
    })
    return Object.fromEntries(await Promise.all(probes))
  }

  // 32 characters, the shortest token that gets a fingerprint.
  const LONG_AUTH_TOKEN = "long-token".padEnd(32, "x")
  const OTHER_LONG_AUTH_TOKEN = "other-token".padEnd(32, "x")

  // Mirrors the provider's derivation, so a change to what is stored shows up here.
  const serverTokenFingerprint = (authToken: string): string => {
    return createHmac("sha256", authToken).update("server-token").digest("hex")
  }

  /** The list with each date as an ISO string in UTC. */
  const readList = (oauth: OAuthProvider): unknown[] => {
    return oauth.listSignIns().map(({ lastRenewedAt, ...signedIn }) => ({
      ...signedIn,
      lastRenewedAt: lastRenewedAt.toUTC().toISO(),
    }))
  }

  const WORKS = { access: true, refresh: true }
  const ENDED = { access: false, refresh: false }

  const storedClientRows = (db: Database.Database): unknown[] => {
    return db.prepare("SELECT * FROM clients ORDER BY rowid").all()
  }

  // The rules are the same however the app introduced itself.
  describe.each([
    { kind: "a registered app", createApp: registerApp },
    { kind: "an app with a metadata document", createApp: () => DOCUMENT_APP },
  ])("by $kind", ({ createApp }) => {
    /** Two people, each signed in to the same app on two computers. */
    const signInTwoPeopleTwice = (oauth: OAuthProvider) => {
      const app = createApp(oauth)
      return {
        aliceLaptop: signIn(oauth, app, ALICE.secret),
        alicePhone: signIn(oauth, app, ALICE.secret),
        bobLaptop: signIn(oauth, app, BOB.secret),
        bobPhone: signIn(oauth, app, BOB.secret),
      }
    }

    it("stores each sign-in as a row of its own, with the app and who approved it", async () => {
      const startedAt = freezeClock()
      const dbPath = await createOAuthDbPath()
      const oauth = bootProvider(dbPath)
      const app = createApp(oauth)

      const aliceSignIn = signIn(oauth, app, ALICE.secret)
      const ownerSignIn = signIn(oauth, app)

      const signInRows = openDb(dbPath)
        .prepare(
          `SELECT client_id, data, signed_in_at IS NOT NULL AS signed_in, approved_by
           FROM clients WHERE client_id <> ? ORDER BY rowid`,
        )
        .all(app.id)
      const data = JSON.stringify({
        app_id: app.id,
        app_name: app.name,
        started_at: Math.floor(startedAt / 1000),
      })
      expect(signInRows).toEqual([
        { client_id: aliceSignIn.signInId, data, signed_in: 1, approved_by: "alice" },
        { client_id: ownerSignIn.signInId, data, signed_in: 1, approved_by: null },
      ])
      expect(aliceSignIn.signInId).not.toBe(ownerSignIn.signInId)
    })

    it("stores nothing until the app redeems its code", async () => {
      const dbPath = await createOAuthDbPath()
      const oauth = bootProvider(dbPath)
      const app = createApp(oauth)
      const db = openDb(dbPath)
      const rowsBefore = storedClientRows(db)

      approveSignIn(oauth, app)

      expect(storedClientRows(db)).toEqual(rowsBefore)
    })

    it("leaves no trace of a sign-in whose refresh token cannot be saved", async () => {
      const dbPath = await createOAuthDbPath()
      const oauth = bootProvider(dbPath)
      const app = createApp(oauth)
      const db = openDb(dbPath)
      const rowsBefore = storedClientRows(db)
      // By the time a token is saved, the sign-in's row and the registration's
      // stamp are written.
      db.exec(`
        CREATE TRIGGER block_after_token AFTER INSERT ON refresh_tokens
        BEGIN SELECT RAISE(ABORT, 'blocked after the token'); END;
      `)

      expect(() => signIn(oauth, app)).toThrow(
        new Database.SqliteError("blocked after the token", "SQLITE_CONSTRAINT_TRIGGER"),
      )
      expect(storedClientRows(db)).toEqual(rowsBefore)
      expect(storedRefreshTokenKeys(db)).toEqual([])
    })

    it("never accepts a sign-in's ID as a registered app", async () => {
      const oauth = bootProvider(await createOAuthDbPath())

      const { signInId } = signIn(oauth, createApp(oauth))

      expect(oauth.getClient(signInId)).toBeUndefined()
    })

    it("keeps the sign-in's ID when it renews, and adds no row", async () => {
      const dbPath = await createOAuthDbPath()
      const oauth = bootProvider(dbPath)
      const signedIn = signIn(oauth, createApp(oauth), ALICE.secret)
      const db = openDb(dbPath)
      const idsBefore = storedClientIds(db)

      const renewed = refreshSignIn(oauth, signedIn)

      expect(renewed.signInId).toBe(signedIn.signInId)
      expect(storedClientIds(db)).toEqual(idsBefore)
    })

    it("names the app and the sign-in when it issues tokens, renews them and refuses a wider scope", async () => {
      const logs: LogCall[] = []
      const oauth = bootProvider(await createOAuthDbPath(), {
        providerLogger: recordingLogger(logs),
      })
      const app = createApp(oauth)
      const code = approveSignIn(oauth, app)
      logs.length = 0

      const { signInId, refreshToken } = refreshSignIn(oauth, redeem(oauth, app, code))
      const askForMore = () => {
        return oauth.exchangeRefreshToken({
          appId: app.id,
          refreshToken,
          scopes: ["vault", "admin"],
          resource: undefined,
        })
      }
      expect(askForMore).toThrow(
        new OAuthError("invalid_scope", "Requested scope exceeds the granted scope"),
      )

      const ids = { component: "oauth", clientId: app.id, signInId }
      expect(logs).toEqual([
        {
          level: "info",
          message: "oauth_code_exchanged",
          data: { ...ids, clientName: app.name, scopes: "vault" },
        },
        {
          level: "info",
          message: "oauth_token_refreshed",
          data: { ...ids, scopes: "vault" },
        },
        {
          level: "warn",
          message: "oauth_token_refresh_failed",
          data: { ...ids, reason: "scope_exceeds_grant" },
        },
      ])
    })

    it("ends only the sign-in whose used refresh token is shown again", async () => {
      const oauth = bootProvider(await createOAuthDbPath())
      const signIns = signInTwoPeopleTwice(oauth)
      const aliceLaptopNow = refreshSignIn(oauth, signIns.aliceLaptop)

      expect(() => refreshSignIn(oauth, signIns.aliceLaptop)).toThrow(INVALID_REFRESH_TOKEN)

      expect(await probeAll(oauth, { ...signIns, aliceLaptopNow })).toEqual({
        aliceLaptop: ENDED,
        aliceLaptopNow: ENDED,
        alicePhone: WORKS,
        bobLaptop: WORKS,
        bobPhone: WORKS,
      })
    })

    it("ends only the sign-in that signs out", async () => {
      const oauth = bootProvider(await createOAuthDbPath())
      const signIns = signInTwoPeopleTwice(oauth)

      oauth.revokeToken({ appId: signIns.bobPhone.app.id, token: signIns.bobPhone.refreshToken })

      expect(await probeAll(oauth, signIns)).toEqual({
        aliceLaptop: WORKS,
        alicePhone: WORKS,
        bobLaptop: WORKS,
        bobPhone: ENDED,
      })
    })

    it("ends both of a removed member's sign-ins and nobody else's", async () => {
      const dbPath = await createOAuthDbPath()
      const signIns = signInTwoPeopleTwice(bootProvider(dbPath))

      const oauthWithoutAlice = bootProvider(dbPath, { memberSecrets: [BOB] })

      expect(await probeAll(oauthWithoutAlice, signIns)).toEqual({
        aliceLaptop: ENDED,
        alicePhone: ENDED,
        bobLaptop: WORKS,
        bobPhone: WORKS,
      })
    })

    it("signs out with a refresh token that someone else already used", async () => {
      const oauth = bootProvider(await createOAuthDbPath())
      const app = createApp(oauth)
      const signedIn = signIn(oauth, app)
      const bystander = signIn(oauth, app)
      const takenOverSignIn = refreshSignIn(oauth, signedIn)

      oauth.revokeToken({ appId: app.id, token: signedIn.refreshToken })

      expect(await probeAll(oauth, { takenOverSignIn, bystander })).toEqual({
        takenOverSignIn: ENDED,
        bystander: WORKS,
      })
    })

    it("revokes an access token by itself", async () => {
      const oauth = bootProvider(await createOAuthDbPath())
      const signedIn = signIn(oauth, createApp(oauth))

      oauth.revokeToken({ appId: signedIn.app.id, token: signedIn.accessToken })

      expect(await probeSignIn(oauth, signedIn)).toEqual({ access: false, refresh: true })
    })

    it.each([
      { tokenType: "access_token", chooseToken: (signedIn: SignIn) => signedIn.accessToken },
      { tokenType: "refresh_token", chooseToken: (signedIn: SignIn) => signedIn.refreshToken },
      {
        tokenType: "consumed_refresh_token",
        chooseToken: (signedIn: SignIn, oauth: OAuthProvider) => {
          refreshSignIn(oauth, signedIn)
          return signedIn.refreshToken
        },
      },
    ])(
      "logs which sign-in was signed out with its $tokenType",
      async ({ tokenType, chooseToken }) => {
        const logs: LogCall[] = []
        const oauth = bootProvider(await createOAuthDbPath(), {
          providerLogger: recordingLogger(logs),
        })
        const signedIn = signIn(oauth, createApp(oauth))
        const token = chooseToken(signedIn, oauth)
        logs.length = 0

        oauth.revokeToken({ appId: signedIn.app.id, token })

        expect(logs).toEqual([
          {
            level: "info",
            message: "oauth_token_revoked",
            data: {
              component: "oauth",
              clientId: signedIn.app.id,
              signInId: signedIn.signInId,
              tokenType,
            },
          },
        ])
      },
    )

    describe("a token minted in the second its sign-in ended", () => {
      it("is refused after a used refresh token is shown again", async () => {
        freezeClock()
        const oauth = bootProvider(await createOAuthDbPath())
        const signedIn = signIn(oauth, createApp(oauth))
        const renewed = refreshSignIn(oauth, signedIn)

        expect(() => refreshSignIn(oauth, signedIn)).toThrow(INVALID_REFRESH_TOKEN)

        await expect(oauth.verifyAccessToken(renewed.accessToken)).rejects.toStrictEqual(
          TOKEN_REVOKED,
        )
      })

      it("is refused after a sign-out", async () => {
        freezeClock()
        const oauth = bootProvider(await createOAuthDbPath())
        const { app, accessToken, refreshToken } = signIn(oauth, createApp(oauth))

        oauth.revokeToken({ appId: app.id, token: refreshToken })

        await expect(oauth.verifyAccessToken(accessToken)).rejects.toStrictEqual(TOKEN_REVOKED)
      })

      it("is refused after its member is removed", async () => {
        freezeClock()
        const dbPath = await createOAuthDbPath()
        const firstBoot = bootProvider(dbPath)
        const { accessToken } = signIn(firstBoot, createApp(firstBoot), ALICE.secret)

        const oauthWithoutAlice = bootProvider(dbPath, { memberSecrets: [BOB] })

        await expect(oauthWithoutAlice.verifyAccessToken(accessToken)).rejects.toStrictEqual(
          TOKEN_REVOKED,
        )
      })
    })

    // An app that signed in on a version without signed_in_at has no stamp until it
    // renews.
    it("ends the access token of a sign-in without a stamp", async () => {
      const dbPath = await createOAuthDbPath()
      const oauth = bootProvider(dbPath)
      const { app, signInId, accessToken, refreshToken } = signIn(oauth, createApp(oauth))
      openDb(dbPath)
        .prepare("UPDATE clients SET signed_in_at = NULL WHERE client_id = ?")
        .run(signInId)

      oauth.revokeToken({ appId: app.id, token: refreshToken })

      await expect(oauth.verifyAccessToken(accessToken)).rejects.toStrictEqual(TOKEN_REVOKED)
    })

    // An ended sign-in loses its member's name, and a token without a name has full
    // access, so a member that MEMBER_ACCESS limits would lose the limit.
    describe("a token minted before the server's clock was set back", () => {
      it.each([
        { label: "five minutes", setBackMs: FIVE_MINUTES_MS },
        { label: "a day", setBackMs: 24 * 60 * 60 * 1000 },
      ])("is refused after a sign-out, with the clock $label back", async ({ setBackMs }) => {
        const signedInAt = freezeClock()
        const oauth = bootProvider(await createOAuthDbPath())
        const { app, accessToken, refreshToken } = signIn(oauth, createApp(oauth), ALICE.secret)

        vi.setSystemTime(signedInAt - setBackMs)
        oauth.revokeToken({ appId: app.id, token: refreshToken })

        await expect(oauth.verifyAccessToken(accessToken)).rejects.toStrictEqual(TOKEN_REVOKED)
      })

      // Every read of the clock is a second later than the one before, so the token and
      // the stamp never share one.
      it.each([
        { label: "a sign-in", renews: false },
        { label: "a renewal", renews: true },
      ])("is refused when a second passed during $label", async ({ renews }) => {
        const signedInAt = freezeClock()
        const oauth = bootProvider(await createOAuthDbPath())
        const code = approveSignIn(oauth, DOCUMENT_APP, ALICE.secret)
        const readsOfTheClock = { count: 0 }
        const clock = vi.spyOn(Date, "now").mockImplementation(() => {
          readsOfTheClock.count += 1
          return signedInAt + readsOfTheClock.count * 1000
        })
        const firstTokens = redeem(oauth, DOCUMENT_APP, code)
        const tokens = renews ? refreshSignIn(oauth, firstTokens) : firstTokens
        clock.mockRestore()

        vi.setSystemTime(signedInAt - FIVE_MINUTES_MS)
        oauth.revokeToken({ appId: tokens.app.id, token: tokens.refreshToken })

        await expect(oauth.verifyAccessToken(tokens.accessToken)).rejects.toStrictEqual(
          TOKEN_REVOKED,
        )
      })

      it("stays refused after it was revoked by itself, until it expires", async () => {
        const HOUR_MS = 60 * 60 * 1000
        const signedInAt = freezeClock()
        const dbPath = await createOAuthDbPath()
        const oauth = bootProvider(dbPath)
        const { app, accessToken } = signIn(oauth, createApp(oauth), ALICE.secret)

        vi.setSystemTime(signedInAt - HOUR_MS)
        oauth.revokeToken({ appId: app.id, token: accessToken })
        // Six hours after the revocation, and an hour before the token expires. A start
        // purges the old records.
        vi.setSystemTime(signedInAt + 5 * HOUR_MS + FIVE_MINUTES_MS)
        const laterBoot = bootProvider(dbPath)

        await expect(laterBoot.verifyAccessToken(accessToken)).rejects.toStrictEqual(TOKEN_REVOKED)
      })

      it("is refused after a sign-out that follows a renewal at the earlier time", async () => {
        const signedInAt = freezeClock()
        const oauth = bootProvider(await createOAuthDbPath())
        const signedIn = signIn(oauth, createApp(oauth), ALICE.secret)

        vi.setSystemTime(signedInAt - FIVE_MINUTES_MS)
        const { app, refreshToken } = refreshSignIn(oauth, signedIn)
        oauth.revokeToken({ appId: app.id, token: refreshToken })

        await expect(oauth.verifyAccessToken(signedIn.accessToken)).rejects.toStrictEqual(
          TOKEN_REVOKED,
        )
      })

      it("is refused after its member is removed", async () => {
        const signedInAt = freezeClock()
        const dbPath = await createOAuthDbPath()
        const firstBoot = bootProvider(dbPath)
        const { accessToken } = signIn(firstBoot, createApp(firstBoot), ALICE.secret)

        vi.setSystemTime(signedInAt - FIVE_MINUTES_MS)
        const oauthWithoutAlice = bootProvider(dbPath, { memberSecrets: [BOB] })

        await expect(oauthWithoutAlice.verifyAccessToken(accessToken)).rejects.toStrictEqual(
          TOKEN_REVOKED,
        )
      })
    })
  })

  it("keeps the whole sign-in when its cutoff cannot be written", async () => {
    const dbPath = await createOAuthDbPath()
    const oauth = bootProvider(dbPath)
    const db = openDb(dbPath)
    const { refreshToken } = signIn(oauth, DOCUMENT_APP)
    db.exec(`
      CREATE TRIGGER block_cutoff BEFORE INSERT ON revoked_clients
      BEGIN SELECT RAISE(ABORT, 'cutoff blocked'); END;
    `)

    expect(() => oauth.revokeToken({ appId: DOCUMENT_APP.id, token: refreshToken })).toThrow(
      new Database.SqliteError("cutoff blocked", "SQLITE_CONSTRAINT_TRIGGER"),
    )
    expect(storedRefreshTokenKeys(db)).toEqual([refreshTokenKey(refreshToken)])
  })

  it("keeps a refresh token usable when its use cannot be recorded", async () => {
    const dbPath = await createOAuthDbPath()
    const oauth = bootProvider(dbPath)
    const db = openDb(dbPath)
    const signedIn = signIn(oauth, DOCUMENT_APP)
    db.exec(`
      CREATE TRIGGER block_consumed BEFORE INSERT ON consumed_refresh_tokens
      BEGIN SELECT RAISE(ABORT, 'consumed record blocked'); END;
    `)

    expect(() => refreshSignIn(oauth, signedIn)).toThrow(
      new Database.SqliteError("consumed record blocked", "SQLITE_CONSTRAINT_TRIGGER"),
    )

    db.exec("DROP TRIGGER block_consumed")
    expect(await probeSignIn(oauth, signedIn)).toEqual(WORKS)
  })

  it("purges old cutoffs when a replay ends a sign-in", async () => {
    const dbPath = await createOAuthDbPath()
    const oauth = bootProvider(dbPath)
    const db = openDb(dbPath)
    const signedIn = signIn(oauth, DOCUMENT_APP)
    refreshSignIn(oauth, signedIn)
    db.prepare("INSERT INTO revoked_clients (client_id, revoked_at) VALUES (?, ?)").run(
      "ended-seven-hours-ago",
      DateTime.now().minus({ hours: 7 }).toUnixInteger(),
    )

    expect(() => refreshSignIn(oauth, signedIn)).toThrow(INVALID_REFRESH_TOKEN)

    expect(storedRevokedClients(db).map((cutoff) => cutoff.client_id)).toEqual([signedIn.signInId])
  })

  it("purges the records of sign-ins that ended over six hours ago", async () => {
    const firstSignedOutAt = freezeClock()
    const dbPath = await createOAuthDbPath()
    const oauth = bootProvider(dbPath)
    const HOUR_MS = 60 * 60 * 1000
    /** Signs in and out again, and returns the ended sign-in's ID. */
    const signInAndOut = (): string => {
      const { signInId, refreshToken } = signIn(oauth, DOCUMENT_APP)
      oauth.revokeToken({ appId: DOCUMENT_APP.id, token: refreshToken })
      return signInId
    }

    signInAndOut()
    vi.setSystemTime(firstSignedOutAt + 5 * HOUR_MS)
    const endedTwoHoursAgo = signInAndOut()
    vi.setSystemTime(firstSignedOutAt + 7 * HOUR_MS)
    const endedNow = signInAndOut()

    const cutoffIds = storedRevokedClients(openDb(dbPath)).map((cutoff) => cutoff.client_id)
    expect(cutoffIds).toEqual([endedTwoHoursAgo, endedNow].toSorted())
  })

  describe.each<{
    owner: string
    presenter: string
    chooseApps: (oauth: OAuthProvider) => { owner: SignInApp; presenter: SignInApp }
  }>([
    {
      owner: "an app with a document",
      presenter: "an app with another document",
      chooseApps: () => ({ owner: DOCUMENT_APP, presenter: OTHER_DOCUMENT_APP }),
    },
    {
      owner: "an app with a document",
      presenter: "a registered app",
      chooseApps: (oauth) => ({ owner: DOCUMENT_APP, presenter: registerApp(oauth) }),
    },
    {
      owner: "a registered app",
      presenter: "an app with a document",
      chooseApps: (oauth) => ({ owner: registerApp(oauth), presenter: DOCUMENT_APP }),
    },
    {
      owner: "a registered app",
      presenter: "another registered app",
      chooseApps: (oauth) => ({ owner: registerApp(oauth), presenter: registerApp(oauth) }),
    },
  ])("what belongs to $owner, shown by $presenter", ({ chooseApps }) => {
    /** Boots a provider and picks the two apps. */
    const setUpTwoApps = async () => {
      const logs: LogCall[] = []
      const oauth = bootProvider(await createOAuthDbPath(), {
        providerLogger: recordingLogger(logs),
      })
      return { logs, oauth, ...chooseApps(oauth) }
    }

    it("refuses its code, which the owner can still redeem", async () => {
      const { oauth, owner, presenter } = await setUpTwoApps()
      const code = approveSignIn(oauth, owner)

      expect(() => redeem(oauth, presenter, code)).toThrow(
        new OAuthError("invalid_grant", "Authorization code expired or invalid"),
      )
      expect(await probeSignIn(oauth, redeem(oauth, owner, code))).toEqual(WORKS)
    })

    it("refuses to renew with its live refresh token, which stays valid", async () => {
      const { oauth, owner, presenter } = await setUpTwoApps()
      const signedIn = signIn(oauth, owner)

      expect(() => refreshSignIn(oauth, { ...signedIn, app: presenter })).toThrow(
        INVALID_REFRESH_TOKEN,
      )
      expect(await probeSignIn(oauth, signedIn)).toEqual(WORKS)
    })

    it("ends the owner's sign-in when its used refresh token is shown at renewal", async () => {
      const { logs, oauth, owner, presenter } = await setUpTwoApps()
      const signedIn = signIn(oauth, owner)
      const renewed = refreshSignIn(oauth, signedIn)

      expect(() => refreshSignIn(oauth, { ...signedIn, app: presenter })).toThrow(
        INVALID_REFRESH_TOKEN,
      )

      expect(await probeSignIn(oauth, renewed)).toEqual(ENDED)
      const reuseLogs = logs.filter((log) => log.message === "oauth_refresh_token_reuse")
      expect(reuseLogs.map((log) => log.data)).toEqual([
        {
          component: "oauth",
          clientId: owner.id,
          signInId: signedIn.signInId,
          presenterClientId: presenter.id,
        },
      ])
    })

    it("changes nothing at sign-out, whichever token is shown", async () => {
      const { logs, oauth, owner, presenter } = await setUpTwoApps()
      const signedIn = signIn(oauth, owner)
      const renewed = refreshSignIn(oauth, signedIn)

      oauth.revokeToken({ appId: presenter.id, token: signedIn.refreshToken })
      oauth.revokeToken({ appId: presenter.id, token: renewed.refreshToken })
      oauth.revokeToken({ appId: presenter.id, token: renewed.accessToken })

      expect(await probeSignIn(oauth, renewed)).toEqual(WORKS)
      const revokeLogs = logs.filter((log) => log.message === "oauth_token_revoked")
      const changedNothing = { component: "oauth", clientId: presenter.id, tokenType: "unknown" }
      expect(revokeLogs.map((log) => log.data)).toEqual([
        changedNothing,
        changedNothing,
        changedNothing,
      ])
    })
  })

  it.each([
    {
      label: "neither a secret nor an app's ID",
      data: { metadata_document_url: DOCUMENT_APP.id, client_name: "Example App" },
    },
    {
      label: "both a secret and an app's ID",
      data: { client_secret: "test-secret", app_id: DOCUMENT_APP.id },
    },
    { label: "an app's ID that is not text", data: { app_id: 7 } },
  ])("lets no app use the tokens of a row that holds $label", async ({ data }) => {
    const dbPath = await createOAuthDbPath()
    const oauth = bootProvider(dbPath)
    const db = openDb(dbPath)
    db.prepare("INSERT INTO clients (client_id, data, signed_in_at) VALUES (?, ?, 1)").run(
      "unreadable-row",
      JSON.stringify(data),
    )
    seedRefreshToken(db, "its-token", "unreadable-row", ["vault"], SIXTY_DAYS_AHEAD)

    for (const appId of ["unreadable-row", DOCUMENT_APP.id, "7"]) {
      const app = { ...DOCUMENT_APP, id: appId }
      expect(() => refreshSignIn(oauth, { app, refreshToken: "its-token" })).toThrow(
        INVALID_REFRESH_TOKEN,
      )
      oauth.revokeToken({ appId, token: "its-token" })
    }
    expect(storedRefreshTokenKeys(db)).toEqual([refreshTokenKey("its-token")])
  })

  describe("on the owner's list", () => {
    const readListedIds = (oauth: OAuthProvider): string[] => {
      return oauth.listSignIns().map(({ id }) => id)
    }

    it("shows the app, who approved it, the day it signed in and its last renewal", async () => {
      const startedAt = freezeClock("2026-03-01T09:00:00Z")
      const oauth = bootProvider(await createOAuthDbPath())
      const registeredApp = registerApp(oauth)
      const aliceSignIn = signIn(oauth, registeredApp, ALICE.secret)
      const ownerSignIn = signIn(oauth, DOCUMENT_APP)

      vi.setSystemTime(startedAt + 6 * 60 * 60 * 1000)
      refreshSignIn(oauth, aliceSignIn)

      const signedInAt = { event: "signed_in", unixSeconds: startedAt / 1000 }
      expect(readList(oauth)).toEqual([
        {
          id: aliceSignIn.signInId,
          appId: registeredApp.id,
          appName: "Registered App",
          date: signedInAt,
          approvedBy: "alice",
          lastRenewedAt: "2026-03-01T15:00:00.000Z",
          signInCount: 1,
        },
        {
          id: ownerSignIn.signInId,
          appId: DOCUMENT_APP.id,
          appName: "Example App",
          date: signedInAt,
          approvedBy: undefined,
          lastRenewedAt: "2026-03-01T09:00:00.000Z",
          signInCount: 1,
        },
      ])
    })

    it("leaves out ended and expired sign-ins, and apps that never signed in", async () => {
      const startedAt = freezeClock()
      const oauth = bootProvider(await createOAuthDbPath())
      registerApp(oauth)
      const ended = signIn(oauth, DOCUMENT_APP)
      signIn(oauth, OTHER_DOCUMENT_APP)
      oauth.revokeToken({ appId: DOCUMENT_APP.id, token: ended.refreshToken })
      const SIXTY_DAYS_MS = 60 * 24 * 60 * 60 * 1000

      vi.setSystemTime(startedAt + SIXTY_DAYS_MS)
      const signedInToday = signIn(oauth, DOCUMENT_APP)
      const listedOnTheLastDay = oauth.listSignIns().map(({ appName }) => appName)
      vi.setSystemTime(startedAt + SIXTY_DAYS_MS + 1000)

      expect(listedOnTheLastDay).toEqual(["Example App", "Other App"])
      expect(readListedIds(oauth)).toEqual([signedInToday.signInId])
    })

    it("leaves out a sign-in refused for asking a wider scope", async () => {
      const oauth = bootProvider(await createOAuthDbPath())
      const { app, refreshToken } = signIn(oauth, DOCUMENT_APP)
      const kept = signIn(oauth, OTHER_DOCUMENT_APP)

      expect(() => {
        return oauth.exchangeRefreshToken({
          appId: app.id,
          refreshToken,
          scopes: ["vault", "admin"],
          resource: undefined,
        })
      }).toThrow(new OAuthError("invalid_scope", "Requested scope exceeds the granted scope"))

      expect(readListedIds(oauth)).toEqual([kept.signInId])
    })

    it("leaves out the owner's sign-ins made before MCP_AUTH_TOKEN changed", async () => {
      const dbPath = await createOAuthDbPath()
      signIn(bootProvider(dbPath, { authToken: LONG_AUTH_TOKEN }), DOCUMENT_APP, LONG_AUTH_TOKEN)

      const oauth = bootProvider(dbPath, { authToken: OTHER_LONG_AUTH_TOKEN })
      const signedInAgain = signIn(oauth, DOCUMENT_APP, OTHER_LONG_AUTH_TOKEN)

      expect(readListedIds(oauth)).toEqual([signedInAgain.signInId])
      const oauthWithShortToken = bootProvider(dbPath)
      expect(readListedIds(oauthWithShortToken)).toEqual([])
    })

    it("lists a sign-in saved without a fingerprint under any token, until a renewal adds one", async () => {
      const dbPath = await createOAuthDbPath()
      const oauth = bootProvider(dbPath, { authToken: LONG_AUTH_TOKEN })
      const signedIn = signIn(oauth, DOCUMENT_APP, LONG_AUTH_TOKEN)
      openDb(dbPath).exec("UPDATE refresh_tokens SET server_token_fingerprint = NULL")
      const oauthWithOtherToken = bootProvider(dbPath, { authToken: OTHER_LONG_AUTH_TOKEN })
      expect(readListedIds(oauthWithOtherToken)).toEqual([signedIn.signInId])

      refreshSignIn(oauth, signedIn)

      expect(readListedIds(oauth)).toEqual([signedIn.signInId])
      expect(readListedIds(oauthWithOtherToken)).toEqual([])
    })

    it.each([
      { label: "no fingerprint", tokenLength: 31, fingerprint: null },
      {
        label: "a fingerprint",
        tokenLength: 32,
        fingerprint: serverTokenFingerprint("x".repeat(32)),
      },
    ])("saves $label when MCP_AUTH_TOKEN has $tokenLength characters", async (testCase) => {
      const { tokenLength, fingerprint } = testCase
      const authToken = "x".repeat(tokenLength)
      const dbPath = await createOAuthDbPath()
      const oauth = bootProvider(dbPath, { authToken })

      signIn(oauth, DOCUMENT_APP, authToken)

      const refreshTokenRows = openDb(dbPath)
        .prepare("SELECT server_token_fingerprint AS fingerprint FROM refresh_tokens")
        .all()
      expect(refreshTokenRows).toEqual([{ fingerprint }])
    })

    it("leaves out a sign-in whose row names no app", async () => {
      const dbPath = await createOAuthDbPath()
      const oauth = bootProvider(dbPath)
      const intact = signIn(oauth, DOCUMENT_APP)
      const db = openDb(dbPath)
      seedClientData(db, "row-without-app", {})
      seedRefreshToken(db, "its-token", "row-without-app", ["vault"], SIXTY_DAYS_AHEAD)

      expect(readListedIds(oauth)).toEqual([intact.signInId])
    })

    describe("signed out", () => {
      it("ends the chosen sign-ins at once and no other", async () => {
        const logs: LogCall[] = []
        const dbPath = await createOAuthDbPath()
        const oauth = bootProvider(dbPath)
        const app = registerApp(oauth)
        const laptop = signIn(oauth, app)
        const phone = signIn(oauth, app)
        const tablet = signIn(oauth, app)

        const signedOut = oauth.signOut(
          [laptop.signInId, phone.signInId, "made-up"],
          recordingLogger(logs),
        )

        expect(signedOut.map(({ id }) => id).toSorted()).toEqual(
          [laptop.signInId, phone.signInId].toSorted(),
        )
        expect(await probeAll(oauth, { laptop, phone, tablet })).toEqual({
          laptop: ENDED,
          phone: ENDED,
          tablet: WORKS,
        })
        expect(storedRevokedClients(openDb(dbPath)).map((cutoff) => cutoff.client_id)).toEqual(
          [laptop.signInId, phone.signInId].toSorted(),
        )
        expect(logs.filter((log) => log.message === "oauth_signed_out_by_owner")).toEqual([
          {
            level: "info",
            message: "oauth_signed_out_by_owner",
            data: { signInIds: signedOut.map(({ id }) => id) },
          },
        ])
      })

      it("changes no table for an ID that is not listed", async () => {
        const dbPath = await createOAuthDbPath()
        const oauth = bootProvider(dbPath)
        const ended = signIn(oauth, DOCUMENT_APP)
        signIn(oauth, OTHER_DOCUMENT_APP)
        oauth.signOut([ended.signInId], logger)
        const db = openDb(dbPath)
        const readTables = (): unknown[] => {
          return [
            "clients",
            "refresh_tokens",
            "consumed_refresh_tokens",
            "revoked_clients",
            "revoked_tokens",
          ].map((table) => db.prepare(`SELECT * FROM ${table}`).all())
        }
        const tablesBefore = readTables()

        expect(oauth.signOut([ended.signInId, "made-up"], logger)).toEqual([])

        expect(readTables()).toEqual(tablesBefore)
      })

      it("logs nothing when no chosen sign-in is listed", async () => {
        const logs: LogCall[] = []
        const oauth = bootProvider(await createOAuthDbPath())
        const signedIn = signIn(oauth, DOCUMENT_APP)
        const signOutLogger = recordingLogger(logs)

        oauth.signOut(["made-up"], signOutLogger)
        const logsOfMadeUpId = [...logs]
        oauth.signOut([signedIn.signInId], signOutLogger)

        expect(logsOfMadeUpId).toEqual([])
        expect(logs.map((log) => log.message)).toEqual(["oauth_signed_out_by_owner"])
      })

      it("purges old cutoffs when it ends a sign-in", async () => {
        const dbPath = await createOAuthDbPath()
        const oauth = bootProvider(dbPath)
        const signedIn = signIn(oauth, DOCUMENT_APP)
        const db = openDb(dbPath)
        db.prepare("INSERT INTO revoked_clients (client_id, revoked_at) VALUES (?, ?)").run(
          "ended-seven-hours-ago",
          DateTime.now().minus({ hours: 7 }).toUnixInteger(),
        )

        oauth.signOut([signedIn.signInId], logger)

        expect(storedRevokedClients(db).map((cutoff) => cutoff.client_id)).toEqual([
          signedIn.signInId,
        ])
      })
    })
  })

  it("lets no app use the tokens of a sign-in whose row is gone", async () => {
    const dbPath = await createOAuthDbPath()
    const oauth = bootProvider(dbPath)
    const db = openDb(dbPath)
    const signedIn = signIn(oauth, DOCUMENT_APP)
    db.prepare("DELETE FROM clients WHERE client_id = ?").run(signedIn.signInId)

    expect(() => refreshSignIn(oauth, signedIn)).toThrow(INVALID_REFRESH_TOKEN)
    oauth.revokeToken({ appId: DOCUMENT_APP.id, token: signedIn.refreshToken })
    oauth.revokeToken({ appId: DOCUMENT_APP.id, token: signedIn.accessToken })

    expect(storedRefreshTokenKeys(db)).toEqual([refreshTokenKey(signedIn.refreshToken)])
    expect(storedRevokedTokens(db)).toEqual([])
  })

  it("ends a sign-in whose row names no app when its used refresh token is shown", async () => {
    const logs: LogCall[] = []
    const dbPath = await createOAuthDbPath()
    const oauth = bootProvider(dbPath, { providerLogger: recordingLogger(logs) })
    const db = openDb(dbPath)
    db.prepare("INSERT INTO clients (client_id, data, signed_in_at) VALUES (?, '{}', 1)").run(
      "row-without-app",
    )
    seedConsumedToken(db, "used-token", "row-without-app", SIXTY_DAYS_AHEAD)
    seedRefreshToken(db, "live-token", "row-without-app", ["vault"], SIXTY_DAYS_AHEAD)

    expect(() => {
      return refreshSignIn(oauth, { app: DOCUMENT_APP, refreshToken: "used-token" })
    }).toThrow(INVALID_REFRESH_TOKEN)

    expect(storedRefreshTokenKeys(db)).toEqual([])
    expect(storedRevokedClients(db).map((cutoff) => cutoff.client_id)).toEqual(["row-without-app"])
    expect(logs).toEqual([
      {
        level: "warn",
        message: "oauth_refresh_token_reuse",
        data: {
          component: "oauth",
          signInId: "row-without-app",
          presenterClientId: DOCUMENT_APP.id,
        },
      },
    ])
  })

  it("ends a sign-in whose row is damaged when its used refresh token is shown", async () => {
    const dbPath = await createOAuthDbPath()
    const oauth = bootProvider(dbPath)
    const signedIn = signIn(oauth, DOCUMENT_APP)
    const renewed = refreshSignIn(oauth, signedIn)
    const db = openDb(dbPath)
    db.prepare("UPDATE clients SET data = '{\"app_id\":'").run()

    expect(() => refreshSignIn(oauth, signedIn)).toThrow(SyntaxError)

    expect(storedRefreshTokenKeys(db)).toEqual([])
    await expect(oauth.verifyAccessToken(renewed.accessToken)).rejects.toStrictEqual(TOKEN_REVOKED)
  })

  // Earlier versions kept every sign-in of an app under its registration's ID.
  describe("from an earlier version's database", () => {
    const EARLIER_APP = { id: "test-client", name: undefined, publishedBy: undefined }

    /** One registration that holds two live refresh tokens. */
    const setUpEarlierSignIns = async ({ approvedBy }: { approvedBy?: typeof ALICE } = {}) => {
      const dbPath = await createOAuthDbPath()
      bootProvider(dbPath)
      const db = openDb(dbPath)
      seedClient(db, EARLIER_APP.id)
      stampSignedIn(db, EARLIER_APP.id, EIGHT_DAYS_AGO)
      seedRefreshToken(db, "laptop-token", EARLIER_APP.id, ["vault"], SIXTY_DAYS_AHEAD)
      seedRefreshToken(db, "phone-token", EARLIER_APP.id, ["vault"], SIXTY_DAYS_AHEAD)

      if (approvedBy) {
        db.prepare("UPDATE clients SET approved_by = ?, approved_key = ?").run(
          approvedBy.name,
          memberApprovalKey(approvedBy.secret),
        )
      }
      const logs: LogCall[] = []
      return { dbPath, db, logs, providerLogger: recordingLogger(logs) }
    }

    const laptop = { app: EARLIER_APP, refreshToken: "laptop-token" }
    const phone = { app: EARLIER_APP, refreshToken: "phone-token" }

    it.each([
      {
        label: "before clients were stamped as signed in",
        createEarlierDb: (dbPath: string) => {
          const earlierDb = createDbWithoutSignedInAt(dbPath)
          seedClientIssuedAt(earlierDb, EARLIER_APP.id, EIGHT_DAYS_AGO)
          return earlierDb
        },
      },
      {
        label: "before approvals were stored",
        createEarlierDb: (dbPath: string) => {
          const earlierDb = createDbWithoutSweepIndex(dbPath)
          seedClientIssuedAt(earlierDb, EARLIER_APP.id, EIGHT_DAYS_AGO)
          stampSignedIn(earlierDb, EARLIER_APP.id, EIGHT_DAYS_AGO)
          return earlierDb
        },
      },
    ])("renews an app from $label, also after another boot", async ({ createEarlierDb }) => {
      const dbPath = await createOAuthDbPath()
      createEarlierDb(dbPath).close()
      const firstBoot = bootProvider(dbPath)
      const db = openDb(dbPath)
      seedRefreshToken(db, "laptop-token", EARLIER_APP.id, ["vault"], SIXTY_DAYS_AHEAD)

      const renewed = refreshSignIn(firstBoot, laptop)
      const rowsAfterFirstBoot = storedClientRows(db)
      const secondBoot = bootProvider(dbPath)

      expect(storedClientRows(db)).toEqual(rowsAfterFirstBoot)
      expect(await probeSignIn(secondBoot, renewed)).toEqual(WORKS)
    })

    it("gives a new sign-in its own ID and leaves the earlier ones connected", async () => {
      const { dbPath } = await setUpEarlierSignIns()
      const oauth = bootProvider(dbPath)

      const newSignIn = signIn(oauth, EARLIER_APP)
      const laptopNow = refreshSignIn(oauth, laptop)
      const phoneNow = refreshSignIn(oauth, phone)

      expect(newSignIn.signInId).not.toBe(EARLIER_APP.id)
      expect([laptopNow.signInId, phoneNow.signInId]).toEqual([EARLIER_APP.id, EARLIER_APP.id])
      expect(await probeAll(oauth, { newSignIn, laptopNow, phoneNow })).toEqual({
        newSignIn: WORKS,
        laptopNow: WORKS,
        phoneNow: WORKS,
      })
    })

    it("keeps its approver when someone else signs in with the same registration", async () => {
      const { dbPath } = await setUpEarlierSignIns({ approvedBy: ALICE })
      const oauth = bootProvider(dbPath)
      const earlierSignIn = refreshSignIn(oauth, laptop)
      const ownerSignIn = signIn(oauth, EARLIER_APP)
      expect(oauth.resolveApprovedBy(EARLIER_APP.id)).toBe("alice")

      const oauthWithoutAlice = bootProvider(dbPath, { memberSecrets: [BOB] })

      expect(await probeAll(oauthWithoutAlice, { earlierSignIn, ownerSignIn })).toEqual({
        earlierSignIn: ENDED,
        ownerSignIn: WORKS,
      })
    })

    it("renews an app whose registration SQLite cannot read", async () => {
      const { dbPath, db } = await setUpEarlierSignIns()
      const unreadable = { client_secret: "test-secret", jwks: nestedArrays(1000) }
      db.prepare("UPDATE clients SET data = ?").run(JSON.stringify(unreadable))
      const oauth = bootProvider(dbPath)

      expect(await probeSignIn(oauth, refreshSignIn(oauth, laptop))).toEqual(WORKS)
    })

    it("keeps an unstamped registration that renewed out of the sweep", async () => {
      const startedAt = freezeClock()
      const dbPath = await createOAuthDbPath()
      const oauth = bootProvider(dbPath)
      const db = openDb(dbPath)
      seedClientIssuedAt(db, EARLIER_APP.id, fiftyNineMinutesAgo())
      seedClientIssuedAt(db, "never-signed-in", fiftyNineMinutesAgo())
      seedRefreshToken(db, "laptop-token", EARLIER_APP.id, ["vault"], SIXTY_DAYS_AHEAD)

      refreshSignIn(oauth, laptop)
      vi.setSystemTime(startedAt + FIVE_MINUTES_MS)
      bootProvider(dbPath)

      expect(storedClientIds(db)).toEqual([EARLIER_APP.id])
    })

    it("revokes an access token by itself", async () => {
      const { dbPath } = await setUpEarlierSignIns()
      const oauth = bootProvider(dbPath)
      const renewed = refreshSignIn(oauth, laptop)

      oauth.revokeToken({ appId: EARLIER_APP.id, token: renewed.accessToken })

      expect(await probeSignIn(oauth, renewed)).toEqual({ access: false, refresh: true })
    })

    it("signs out only the token shown, because the registration can hold others", async () => {
      const { dbPath, logs, providerLogger } = await setUpEarlierSignIns()
      const startedAt = freezeClock()
      const oauth = bootProvider(dbPath, { providerLogger })
      const phoneNow = refreshSignIn(oauth, phone)
      // A cutoff for the registration would refuse the phone's access token too.
      vi.setSystemTime(startedAt + 1000)

      oauth.revokeToken({ appId: EARLIER_APP.id, token: "laptop-token" })

      expect(() => refreshSignIn(oauth, laptop)).toThrow(INVALID_REFRESH_TOKEN)
      expect(await probeSignIn(oauth, phoneNow)).toEqual(WORKS)
      const revokeLogs = logs.filter((log) => log.message === "oauth_token_revoked")
      expect(revokeLogs.map((log) => log.data)).toEqual([
        {
          component: "oauth",
          clientId: EARLIER_APP.id,
          signInId: EARLIER_APP.id,
          tokenType: "refresh_token",
        },
      ])
    })

    it("ends the registration when the token shown was the last that could renew", async () => {
      const { dbPath, db } = await setUpEarlierSignIns()
      const oauth = bootProvider(dbPath)
      const laptopNow = refreshSignIn(oauth, laptop)
      const phoneNow = refreshSignIn(oauth, phone)
      const newSignIn = signIn(oauth, EARLIER_APP)

      oauth.revokeToken({ appId: EARLIER_APP.id, token: laptopNow.refreshToken })
      const laptopAccessWhilePhoneCanRenew = await accessTokenWorks(oauth, laptopNow.accessToken)
      oauth.revokeToken({ appId: EARLIER_APP.id, token: phoneNow.refreshToken })

      expect(laptopAccessWhilePhoneCanRenew).toBe(true)
      expect(storedRefreshTokenKeys(db)).toEqual([refreshTokenKey(newSignIn.refreshToken)])
      await expect(oauth.verifyAccessToken(laptopNow.accessToken)).rejects.toStrictEqual(
        TOKEN_REVOKED,
      )
      await expect(oauth.verifyAccessToken(phoneNow.accessToken)).rejects.toStrictEqual(
        TOKEN_REVOKED,
      )
      expect(await probeSignIn(oauth, newSignIn)).toEqual(WORKS)
    })

    it("keeps the last refresh token when the registration's cutoff cannot be written", async () => {
      const { dbPath, db } = await setUpEarlierSignIns()
      const oauth = bootProvider(dbPath)
      oauth.revokeToken({ appId: EARLIER_APP.id, token: phone.refreshToken })
      db.exec(`
        CREATE TRIGGER block_cutoff BEFORE INSERT ON revoked_clients
        BEGIN SELECT RAISE(ABORT, 'cutoff blocked'); END;
      `)

      expect(() => {
        oauth.revokeToken({ appId: EARLIER_APP.id, token: laptop.refreshToken })
      }).toThrow(new Database.SqliteError("cutoff blocked", "SQLITE_CONSTRAINT_TRIGGER"))
      expect(storedRefreshTokenKeys(db)).toEqual([refreshTokenKey(laptop.refreshToken)])
    })

    it("signs nothing out when the refresh token shown was already used", async () => {
      const { dbPath, logs, providerLogger } = await setUpEarlierSignIns()
      const oauth = bootProvider(dbPath, { providerLogger })
      const renewed = refreshSignIn(oauth, laptop)

      oauth.revokeToken({ appId: EARLIER_APP.id, token: "laptop-token" })

      expect(await probeSignIn(oauth, renewed)).toEqual(WORKS)
      const revokeLogs = logs.filter((log) => log.message === "oauth_token_revoked")
      expect(revokeLogs.map((log) => log.data)).toEqual([
        { component: "oauth", clientId: EARLIER_APP.id, tokenType: "unknown" },
      ])
    })

    it("ends every sign-in of the registration when a used refresh token is shown at renewal", async () => {
      const { dbPath } = await setUpEarlierSignIns()
      const oauth = bootProvider(dbPath)
      const renewed = refreshSignIn(oauth, laptop)

      expect(() => refreshSignIn(oauth, laptop)).toThrow(INVALID_REFRESH_TOKEN)

      expect(await probeSignIn(oauth, renewed)).toEqual(ENDED)
      expect(() => refreshSignIn(oauth, phone)).toThrow(INVALID_REFRESH_TOKEN)
    })

    it("ends a registration's sign-ins again when an earlier ending left a cutoff", async () => {
      const { dbPath, db } = await setUpEarlierSignIns()
      const oauth = bootProvider(dbPath)
      db.prepare("INSERT INTO revoked_clients (client_id, revoked_at) VALUES (?, ?)").run(
        EARLIER_APP.id,
        DateTime.now().minus({ hours: 1 }).toUnixInteger(),
      )
      const renewed = refreshSignIn(oauth, laptop)
      expect(await accessTokenWorks(oauth, renewed.accessToken)).toBe(true)

      expect(() => refreshSignIn(oauth, laptop)).toThrow(INVALID_REFRESH_TOKEN)

      expect(await probeSignIn(oauth, renewed)).toEqual(ENDED)
    })

    it("keeps the registration's other sign-in when one asks for a wider scope", async () => {
      const { dbPath, db } = await setUpEarlierSignIns()
      const oauth = bootProvider(dbPath)
      const phoneNow = refreshSignIn(oauth, phone)

      expect(() => {
        return oauth.exchangeRefreshToken({
          appId: EARLIER_APP.id,
          refreshToken: laptop.refreshToken,
          scopes: ["vault", "admin"],
          resource: undefined,
        })
      }).toThrow(new OAuthError("invalid_scope", "Requested scope exceeds the granted scope"))

      expect(() => refreshSignIn(oauth, laptop)).toThrow(INVALID_REFRESH_TOKEN)
      expect(storedRevokedClients(db)).toEqual([])
      expect(await probeSignIn(oauth, phoneNow)).toEqual(WORKS)
    })

    it("ends the registration when its last sign-in asks for a wider scope", async () => {
      const { dbPath } = await setUpEarlierSignIns()
      const oauth = bootProvider(dbPath)
      const laptopNow = refreshSignIn(oauth, laptop)
      oauth.revokeToken({ appId: EARLIER_APP.id, token: phone.refreshToken })
      expect(await accessTokenWorks(oauth, laptopNow.accessToken)).toBe(true)

      expect(() => {
        return oauth.exchangeRefreshToken({
          appId: EARLIER_APP.id,
          refreshToken: laptopNow.refreshToken,
          scopes: ["vault", "admin"],
          resource: undefined,
        })
      }).toThrow(new OAuthError("invalid_scope", "Requested scope exceeds the granted scope"))

      await expect(oauth.verifyAccessToken(laptopNow.accessToken)).rejects.toStrictEqual(
        TOKEN_REVOKED,
      )
    })

    describe("on the owner's list", () => {
      const REGISTERED_AT = DateTime.fromISO("2026-01-05T12:00:00Z").toUnixInteger()

      /** A registration made on REGISTERED_AT, with the given refresh tokens. */
      const setUpRegistration = async (refreshTokens: Readonly<Record<string, number>>) => {
        const dbPath = await createOAuthDbPath()
        bootProvider(dbPath)
        const db = openDb(dbPath)
        seedClientData(db, EARLIER_APP.id, {
          client_name: "Earlier App",
          client_id_issued_at: REGISTERED_AT,
          client_secret: "test-secret",
        })
        stampSignedIn(db, EARLIER_APP.id, REGISTERED_AT)

        for (const [token, expiresAt] of Object.entries(refreshTokens)) {
          seedRefreshToken(db, token, EARLIER_APP.id, ["vault"], expiresAt)
        }
        return { dbPath, db }
      }

      it("shows a registration once, with how many sign-ins it holds and its newest renewal", async () => {
        freezeClock("2026-03-01T09:00:00Z")
        const { dbPath } = await setUpRegistration({
          "laptop-token": DateTime.fromISO("2026-04-10T08:00:00Z").toUnixInteger(),
          "phone-token": DateTime.fromISO("2026-04-20T08:00:00Z").toUnixInteger(),
        })
        const oauth = bootProvider(dbPath)

        expect(readList(oauth)).toEqual([
          {
            id: EARLIER_APP.id,
            appId: EARLIER_APP.id,
            appName: "Earlier App",
            date: { event: "app_registered", unixSeconds: REGISTERED_AT },
            approvedBy: undefined,
            // 60 days before the phone's token expires.
            lastRenewedAt: "2026-02-19T08:00:00.000Z",
            signInCount: 2,
          },
        ])
      })

      it("keeps its last renewal when the same app signs in anew", async () => {
        freezeClock("2026-03-01T09:00:00Z")
        const { dbPath } = await setUpRegistration({
          "laptop-token": DateTime.fromISO("2026-04-10T08:00:00Z").toUnixInteger(),
        })
        const oauth = bootProvider(dbPath)

        const newSignIn = signIn(oauth, EARLIER_APP)

        const renewals = oauth.listSignIns().map(({ id, lastRenewedAt }) => ({
          id,
          lastRenewedAt: lastRenewedAt.toUTC().toISO(),
        }))
        expect(renewals).toEqual([
          { id: newSignIn.signInId, lastRenewedAt: "2026-03-01T09:00:00.000Z" },
          { id: EARLIER_APP.id, lastRenewedAt: "2026-02-09T08:00:00.000Z" },
        ])
      })

      it("gives sign-ins stored without a date their app's registration date, and says so", async () => {
        const startedAt = freezeClock("2026-03-01T09:00:00Z")
        const { dbPath, db } = await setUpRegistration({})
        const oauth = bootProvider(dbPath)
        const DAY_MS = 24 * 60 * 60 * 1000
        const laptopNow = signIn(oauth, EARLIER_APP)
        vi.setSystemTime(startedAt + DAY_MS)
        const phoneNow = signIn(oauth, EARLIER_APP)
        vi.setSystemTime(startedAt + 2 * DAY_MS)
        const documentSignIn = signIn(oauth, DOCUMENT_APP)
        // What the versions before this one stored for a sign-in.
        db.exec(`
          UPDATE clients SET data = json_object('app_id', data ->> '$.app_id')
          WHERE data ->> '$.app_id' IS NOT NULL
        `)

        const listed = oauth.listSignIns().map(({ id, appName, date }) => ({ id, appName, date }))

        const registered = { event: "app_registered", unixSeconds: REGISTERED_AT }
        expect(listed).toEqual([
          { id: documentSignIn.signInId, appName: undefined, date: undefined },
          { id: phoneNow.signInId, appName: "Earlier App", date: registered },
          { id: laptopNow.signInId, appName: "Earlier App", date: registered },
        ])
      })

      it("lists a registration SQLite cannot read", async () => {
        const { dbPath, db } = await setUpRegistration({ "laptop-token": SIXTY_DAYS_AHEAD })
        const unreadable = {
          client_name: "Nested App",
          client_secret: "test-secret",
          jwks: nestedArrays(1000),
        }
        db.prepare("UPDATE clients SET data = ?").run(JSON.stringify(unreadable))

        const listedNames = bootProvider(dbPath)
          .listSignIns()
          .map(({ appName }) => appName)

        expect(listedNames).toEqual(["Nested App"])
      })

      it("counts a registration's sign-ins, except one saved under another MCP_AUTH_TOKEN", async () => {
        const { dbPath, db } = await setUpRegistration({
          "unmarked-token": SIXTY_DAYS_AHEAD,
          "current-token": SIXTY_DAYS_AHEAD,
          "token-under-another": SIXTY_DAYS_AHEAD,
        })
        const setFingerprintStmt = db.prepare(
          "UPDATE refresh_tokens SET server_token_fingerprint = ? WHERE token = ?",
        )
        setFingerprintStmt.run(
          serverTokenFingerprint(LONG_AUTH_TOKEN),
          refreshTokenKey("current-token"),
        )
        setFingerprintStmt.run(
          serverTokenFingerprint(OTHER_LONG_AUTH_TOKEN),
          refreshTokenKey("token-under-another"),
        )

        const listed = bootProvider(dbPath, { authToken: LONG_AUTH_TOKEN }).listSignIns()

        expect(listed.map(({ id, signInCount }) => ({ id, signInCount }))).toEqual([
          { id: EARLIER_APP.id, signInCount: 2 },
        ])
      })

      it("signs out every sign-in the registration holds", async () => {
        const { dbPath } = await setUpRegistration({
          "laptop-token": SIXTY_DAYS_AHEAD,
          "phone-token": SIXTY_DAYS_AHEAD,
        })
        const oauth = bootProvider(dbPath)
        const laptopNow = refreshSignIn(oauth, laptop)
        const phoneNow = refreshSignIn(oauth, phone)

        oauth.signOut([EARLIER_APP.id], logger)

        expect(await probeAll(oauth, { laptopNow, phoneNow })).toEqual({
          laptopNow: ENDED,
          phoneNow: ENDED,
        })
      })
    })

    it("ends both earlier sign-ins when the member who approved them is removed", async () => {
      const { dbPath } = await setUpEarlierSignIns({ approvedBy: ALICE })
      const oauth = bootProvider(dbPath)
      const renewed = refreshSignIn(oauth, laptop)

      const oauthWithoutAlice = bootProvider(dbPath, { memberSecrets: [BOB] })

      expect(await probeSignIn(oauthWithoutAlice, renewed)).toEqual(ENDED)
      expect(() => refreshSignIn(oauthWithoutAlice, phone)).toThrow(INVALID_REFRESH_TOKEN)
    })
  })
})
