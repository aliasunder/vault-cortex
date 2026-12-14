import { describe, it, expect, onTestFinished, vi } from "vitest"
import { mkdtemp, rm } from "node:fs/promises"
import { join } from "node:path"
import { tmpdir } from "node:os"
import { createHmac } from "node:crypto"
import Database from "better-sqlite3"
import { DateTime, Settings } from "luxon"
import { OAuthError as SdkOAuthError, OAuthErrorCode } from "@modelcontextprotocol/server"
import { signJwt } from "../../../jwt.js"
import { OAuthError } from "../utils/oauth-error.js"
import { createOAuthProvider } from "../oauth-provider.js"
import type { DocumentClient, RegisteredClient } from "../client-kinds.js"
import type { OAuthProvider } from "../oauth-provider.js"
import type { OAuthTokens } from "@modelcontextprotocol/server"
import { logger, type Logger } from "../../../logger.js"
import { recordingLogger, type LogCall } from "./helpers/recording-logger.js"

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

const exchangeRefreshToken = (
  oauth: OAuthProvider,
  client: RegisteredClient,
  refreshToken: string,
  { scopes, resource }: { scopes?: string[]; resource?: URL } = {},
): OAuthTokens => {
  return oauth.exchangeRefreshToken({ client, refreshToken, scopes, resource })
}

const exchangeAuthorizationCode = (
  oauth: OAuthProvider,
  client: RegisteredClient,
  code: string,
  { codeVerifier = TEST_VERIFIER, resource }: { codeVerifier?: string; resource?: URL } = {},
): OAuthTokens => {
  return oauth.exchangeAuthorizationCode({ client, code, codeVerifier, resource })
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
    const { oauth } = await createVerifyTokenTest()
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
    const { oauth } = await createVerifyTokenTest()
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
    const { oauth } = await createVerifyTokenTest()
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

    exchangeAuthorizationCode(oauth, client, code)

    const event = logs.find((log) => log.message === "oauth_code_exchanged")

    if (!event) throw new Error("expected oauth_code_exchanged log event")
    expect(event).toEqual({
      level: "info",
      message: "oauth_code_exchanged",
      data: {
        component: "oauth",
        clientId: client.client_id,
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

  it("saves no token for a client whose registration was deleted before the exchange", async () => {
    const { logs, testLogger, oauth, db, client } = await setupAuditTest()
    const requestId = startAuthFlow(oauth, client)
    const code = approveConsent(oauth, requestId, { reqLogger: testLogger })
    db.prepare("DELETE FROM clients WHERE client_id = ?").run(client.client_id)
    logs.length = 0

    expect(() => exchangeAuthorizationCode(oauth, client, code)).toThrow(
      new OAuthError("invalid_grant", "Client is no longer registered"),
    )

    expect(db.prepare("SELECT * FROM refresh_tokens").all()).toEqual([])
    expect(logs).toEqual([
      {
        level: "warn",
        message: "oauth_token_not_saved",
        data: { component: "oauth", reason: "client_removed", clientId: "test-client" },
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

    exchangeRefreshToken(oauth, client, "audit-refresh")

    const event = logs.find((log) => log.message === "oauth_token_refreshed")

    if (!event) throw new Error("expected oauth_token_refreshed log event")
    expect(event).toEqual({
      level: "info",
      message: "oauth_token_refreshed",
      data: {
        component: "oauth",
        clientId: client.client_id,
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

    oauth.revokeToken({ client, token: "some-token" })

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

  it("logs tokenType refresh_token when a stored refresh token is revoked", async () => {
    const { logs, oauth, client } = await setupAuditTest()
    const refreshToken = issuedRefreshToken(oauth, client)

    oauth.revokeToken({ client, token: refreshToken })

    const event = logs.find((log) => log.message === "oauth_token_revoked")
    expect(event?.data).toEqual({
      component: "oauth",
      clientId: client.client_id,
      tokenType: "refresh_token",
    })
  })

  it("logs tokenType access_token when a valid access JWT is revoked", async () => {
    const { logs, oauth, client } = await setupAuditTest()
    const { access_token: accessToken } = issueTokens(oauth, client)

    oauth.revokeToken({ client, token: accessToken })

    const event = logs.find((log) => log.message === "oauth_token_revoked")
    expect(event?.data).toEqual({
      component: "oauth",
      clientId: client.client_id,
      tokenType: "access_token",
    })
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
  return oauth.startAuthorization({ client, request: SIGN_IN_REQUEST })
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
      clientId: "test-client",
      scopes: ["vault"],
      expiresAt: expect.any(Number),
    })
  })
})

const FIVE_MINUTES_MS = 5 * 60 * 1000
const TEN_MINUTES_MS = 10 * 60 * 1000

/** Freezes the clock at the returned start time; Luxon reads Date.now. */
const freezeClock = (): number => {
  vi.useFakeTimers({ toFake: ["Date"] })
  onTestFinished(() => {
    vi.useRealTimers()
  })
  const startedAt = DateTime.fromISO("2026-11-02T12:00:00Z").toMillis()
  vi.setSystemTime(startedAt)
  return startedAt
}

describe("OAuth pending consent request storage", () => {
  const HELD_REQUEST_CAP_BYTES = 8192
  // What the server keeps for SIGN_IN_REQUEST: the app's ID, the request and the
  // scope it was granted.
  const HELD_REQUEST = {
    client: { client_id: "test-client" },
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

    const requestId = oauth.startAuthorization({ client, request: { ...SIGN_IN_REQUEST, state } })

    expect(oauth.getPendingRequest(requestId, testLogger)?.params.state).toBe(state)
  })

  it("rejects a consent request that takes over 8 KB to hold", async () => {
    const { logs, oauth, client } = await setupAuditTest()
    const request = {
      ...SIGN_IN_REQUEST,
      state: stateForHeldRequestBytes(HELD_REQUEST_CAP_BYTES + 1),
    }

    expect(() => oauth.startAuthorization({ client, request })).toThrow(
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
    expect(() => oauth.startAuthorization({ client, request })).toThrow(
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

  it("drops a held consent request whose client was deleted after it started", async () => {
    const { logs, testLogger, oauth, db, client } = await setupAuditTest()
    const requestId = startAuthFlow(oauth, client)
    db.prepare("DELETE FROM clients WHERE client_id = ?").run(client.client_id)

    expect(oauth.getPendingRequest(requestId, testLogger)).toBeUndefined()
    const missingLogs = logs.filter((log) => log.message === "oauth_request_client_missing")
    expect(missingLogs).toEqual([
      { level: "info", message: "oauth_request_client_missing", data: { clientId: "test-client" } },
    ])
    // The lookup deleted the request, so restoring the client does not bring it back.
    seedClient(db)
    expect(oauth.getPendingRequest(requestId, testLogger)).toBeUndefined()
  })
})

describe("OAuth pending consent request expiry", () => {
  it("keeps a consent request pending for ten minutes", async () => {
    const { logs, testLogger, oauth, client } = await setupAuditTest()
    const startedAt = freezeClock()
    const requestId = startAuthFlow(oauth, client)

    vi.setSystemTime(startedAt + TEN_MINUTES_MS)
    const pending = oauth.getPendingRequest(requestId, testLogger)

    expect(pending?.client).toEqual(client)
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
    expect(oauth.getPendingRequest(liveRequestId, testLogger)?.client).toEqual(client)
    // The purge already removed the abandoned request, so this lookup finds
    // nothing to expire and logs no oauth_request_expired.
    expect(oauth.getPendingRequest(abandonedRequestId, testLogger)).toBeUndefined()
    const expiryLogs = logs.filter((log) => log.message === "oauth_request_expired")
    expect(expiryLogs).toEqual([])
  })

  it("purges nothing when a new consent request starts while the others are ten minutes old or younger", async () => {
    const { logs, testLogger, oauth, client } = await setupAuditTest()
    const startedAt = freezeClock()
    const firstRequestId = startAuthFlow(oauth, client)

    vi.setSystemTime(startedAt + TEN_MINUTES_MS)
    startAuthFlow(oauth, client)

    const purgeLogs = logs.filter((log) => log.message === "oauth_pending_requests_purged")
    expect(purgeLogs).toEqual([])
    expect(oauth.getPendingRequest(firstRequestId, testLogger)?.client).toEqual(client)
  })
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
})

describe("OAuth token audience and issuer", () => {
  const decodeJwtPayload = (token: string): Record<string, unknown> => {
    const [, body] = token.split(".")

    if (!body) throw new Error("token has no payload segment")
    const decoded: unknown = JSON.parse(Buffer.from(body, "base64url").toString())

    if (typeof decoded !== "object" || decoded === null) {
      throw new Error("token payload is not an object")
    }
    return { ...decoded }
  }

  // Test-owned copy of the production TTL — a TTL change must fail here
  // and be updated deliberately.
  const ACCESS_TOKEN_TTL_S = 6 * 60 * 60

  it("mints access tokens with exactly the bound claim set", async () => {
    const { oauth, client } = await setupAuditTest()

    const issuedAtLowerBound = DateTime.now().toUnixInteger()
    const issued = issueTokens(oauth, client)
    const issuedAtUpperBound = DateTime.now().toUnixInteger()
    const payload = decodeJwtPayload(issued.access_token)

    expect(payload).toEqual({
      sub: "test-client",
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
      sub: "test-client",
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

    oauth.revokeToken({ client, token: foreignAudience })

    expect(storedRevokedTokens(db)).toEqual([])
  })
})

describe("OAuth refresh token reuse revocation", () => {
  const refreshTokenOf = (tokens: OAuthTokens): string => {
    if (!tokens.refresh_token) throw new Error("no refresh token issued")
    return tokens.refresh_token
  }

  it("revokes the whole grant when a rotated refresh token is presented again", async () => {
    const { logs, oauth, db, client } = await setupAuditTest()
    const originalRefreshToken = issuedRefreshToken(oauth, client)
    const rotated = exchangeRefreshToken(oauth, client, originalRefreshToken)

    expect(() => exchangeRefreshToken(oauth, client, originalRefreshToken)).toThrow(
      new OAuthError("invalid_grant", "Refresh token expired or invalid"),
    )

    const reuseLogs = logs.filter((log) => log.message === "oauth_refresh_token_reuse")
    expect(reuseLogs).toEqual([
      {
        level: "warn",
        message: "oauth_refresh_token_reuse",
        data: { component: "oauth", clientId: "test-client" },
      },
    ])
    expect(storedRefreshTokenKeys(db)).toEqual([])
    expect(() => exchangeRefreshToken(oauth, client, refreshTokenOf(rotated))).toThrow(
      new OAuthError("invalid_grant", "Refresh token expired or invalid"),
    )

    // A pre-revocation access token (iat strictly before the cutoff) is
    // rejected even though the JWT signature is valid.
    const preRevocationToken = signJwt(
      {
        sub: client.client_id,
        scope: "vault",
        iat: DateTime.now().minus({ seconds: 5 }).toUnixInteger(),
        exp: DateTime.now().plus({ hours: 1 }).toUnixInteger(),
        iss: TEST_ISSUER,
        aud: TEST_AUDIENCE,
      },
      AUTH_TOKEN,
    )
    await expect(oauth.verifyAccessToken(preRevocationToken)).rejects.toStrictEqual(
      new SdkOAuthError(OAuthErrorCode.InvalidToken, "Token has been revoked"),
    )
    const rejectedLogs = logs.filter((log) => {
      return log.message === "oauth_token_rejected" && log.data.reason === "client_revoked"
    })
    expect(rejectedLogs).toEqual([
      {
        level: "warn",
        message: "oauth_token_rejected",
        data: {
          component: "oauth",
          reason: "client_revoked",
          clientId: "test-client",
        },
      },
    ])
  })

  it("records the consumed key with the parent row's expiry when a refresh token rotates", async () => {
    const { oauth, db, client } = await setupAuditTest()
    const originalRefreshToken = issuedRefreshToken(oauth, client)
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
        client_id: "test-client",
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
    const originalRefreshToken = issuedRefreshToken(oauth, client)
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
        data: { component: "oauth", clientId: client.client_id },
      },
    ])
    expect(storedRevokedClients(db)).toEqual(revokedAfterReuse)
    // The re-consented grant survives the second replay: its refresh
    // token still rotates.
    const refreshedAfter = exchangeRefreshToken(oauth, client, refreshTokenOf(reissued))
    expect(typeof refreshedAfter.access_token).toBe("string")
  })

  it("revokes the recorded owner when another client replays its token", async () => {
    const { logs, oauth, db, client } = await setupAuditTest()
    const otherClient = seedClient(db, "other-client")
    const originalRefreshToken = issuedRefreshToken(oauth, client)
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
          presenterClientId: "other-client",
        },
      },
    ])
    expect(storedRevokedClients(db)).toEqual([
      { client_id: "test-client", revoked_at: expect.any(Number) },
    ])
    expect(storedRefreshTokenKeys(db)).toEqual([])
  })

  it("accepts a token the client minted after its revocation", async () => {
    const { oauth, db, client } = await setupAuditTest()
    db.prepare("INSERT INTO revoked_clients (client_id, revoked_at) VALUES (?, ?)").run(
      client.client_id,
      DateTime.now().minus({ seconds: 10 }).toUnixInteger(),
    )

    const issued = issueTokens(oauth, client)
    const authInfo = await oauth.verifyAccessToken(issued.access_token)

    expect(authInfo.clientId).toBe("test-client")
  })

  it("accepts a token minted in the revocation's own second", async () => {
    const { oauth, db, client } = await setupAuditTest()
    const revokedAt = DateTime.now().toUnixInteger()
    db.prepare("INSERT INTO revoked_clients (client_id, revoked_at) VALUES (?, ?)").run(
      client.client_id,
      revokedAt,
    )
    const sameSecondToken = signJwt(
      {
        sub: client.client_id,
        scope: "vault",
        iat: revokedAt,
        exp: DateTime.now().plus({ hours: 1 }).toUnixInteger(),
        iss: TEST_ISSUER,
        aud: TEST_AUDIENCE,
      },
      AUTH_TOKEN,
    )

    // A client that signs in again within the revocation's second keeps its
    // new token; the attacker's refresh tokens are already deleted.
    const authInfo = await oauth.verifyAccessToken(sameSecondToken)
    expect(authInfo.clientId).toBe(client.client_id)
  })

  it("rejects a token minted one second before the revocation", async () => {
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

  it("rejects a revoked client's token that carries no iat", async () => {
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
    return oauth.startAuthorization({ client, request: { ...SIGN_IN_REQUEST, resource } })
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

    expect(oauth.getPendingRequest(requestId, testLogger)?.params.resource).toEqual(resource)
  })

  it("accepts a resource that differs only by a trailing slash", async () => {
    const { testLogger, oauth, client } = await setupAuditTest()
    const resource = new URL("http://localhost:8000/mcp/")

    const requestId = authorizeWithResource(oauth, client, resource)

    expect(oauth.getPendingRequest(requestId, testLogger)?.params.resource).toEqual(resource)
  })

  it("accepts an authorization request that names no resource", async () => {
    const { testLogger, oauth, client } = await setupAuditTest()

    const requestId = authorizeWithResource(oauth, client, undefined)

    expect(oauth.getPendingRequest(requestId, testLogger)?.client).toEqual(
      oauth.getClient(client.client_id),
    )
  })

  it("accepts the root discovery document's resource identifier", async () => {
    // The root /.well-known/oauth-protected-resource document advertises the
    // server URL itself; a client that discovers there sends it verbatim.
    const { testLogger, oauth, client } = await setupAuditTest()
    const resource = new URL("http://localhost:8000/")

    const requestId = authorizeWithResource(oauth, client, resource)

    expect(oauth.getPendingRequest(requestId, testLogger)?.params.resource).toEqual(resource)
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

    oauth.revokeToken({ client, token: refreshToken })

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

    oauth.revokeToken({ client, token: accessToken })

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

    oauth.revokeToken({ client, token: accessToken })

    expect(storedRevokedTokens(db)).toEqual([accessToken])
    await expect(oauth.verifyAccessToken(accessToken)).rejects.toThrow(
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

  it("consumes the token on scope widening but does not trigger reuse detection on retry", async () => {
    const { oauth, db, client } = await createKeyedStorageTest()
    const refreshToken = issuedRefreshToken(oauth, client)

    expect(() =>
      exchangeRefreshToken(oauth, client, refreshToken, { scopes: ["vault", "admin"] }),
    ).toThrow(new OAuthError("invalid_scope", "Requested scope exceeds the granted scope"))

    // Token is burned — retry is a plain miss, not a reuse signal
    expect(storedRefreshTokenKeys(db)).toEqual([])
    expect(() => exchangeRefreshToken(oauth, client, refreshToken)).toThrow(
      new OAuthError("invalid_grant", "Refresh token expired or invalid"),
    )
    expect(storedRevokedClients(db)).toEqual([])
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

    oauth.revokeToken({ client, token: "not-a-token" })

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
    const refreshToken = issuedRefreshToken(oauth, client)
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

    issueTokens(oauth, signingIn)

    expect(signInStates(db)).toEqual({
      [signingIn.client_id]: true,
      [bystander.client_id]: false,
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

const registeredClientIds = (db: Database.Database): string[] => {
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

    expect(registeredClientIds(db)).toEqual([])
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

    expect(registeredClientIds(db)).toEqual(["recent-never-signed-in"])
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

    expect(registeredClientIds(db)).toEqual(["signed-in-without-tokens"])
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

    expect(registeredClientIds(db)).toEqual([registered.client_id])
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
    expect(registeredClientIds(openDb(dbPath))).toEqual([])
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

    expect(registeredClientIds(openDb(dbPath))).toEqual([registered.client_id])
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

    expect(registeredClientIds(openDb(dbPath))).toEqual([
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

    expect(registeredClientIds(openDb(dbPath))).toEqual(["unreadable-signed-in"])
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
    expect(registeredClientIds(db)).toEqual([registered.client_id])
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
    expect(registeredClientIds(openDb(dbPath))).toEqual([])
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

describe("OAuth member secrets", () => {
  // Fake fixtures, long enough to pass the length check.
  const ALICE = { name: "alice", secret: "alice".repeat(8) }
  const BOB = { name: "bob", secret: "bob".repeat(12) }

  // Mirrors the provider's fingerprint derivation, so tests read the stored
  // value without importing production as its own oracle.
  const memberApprovalKey = (secret: string, authToken = AUTH_TOKEN): string => {
    return createHmac("sha256", authToken).update(`member-secret:${secret}`).digest("hex")
  }

  type StoredApproval = {
    client_id: string
    approved_by: string | null
    approved_key: string | null
  }

  const storedApprovals = (db: Database.Database): StoredApproval[] => {
    return db
      .prepare<[], StoredApproval>(
        "SELECT client_id, approved_by, approved_key FROM clients ORDER BY client_id",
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

  /** An access token for the client, minted one second before now, so a
   *  revocation at boot falls strictly after it. */
  const accessTokenMintedBeforeBoot = (clientId: string, authToken = AUTH_TOKEN): string => {
    const now = DateTime.now()
    return signJwt(
      {
        sub: clientId,
        scope: "vault",
        iat: now.toUnixInteger() - 1,
        exp: now.plus({ hours: 1 }).toUnixInteger(),
        iss: TEST_ISSUER,
        aud: TEST_AUDIENCE,
      },
      authToken,
    )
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
    expect(storedApprovals(db)).toEqual([
      { client_id: "present-at-upgrade", approved_by: null, approved_key: null },
    ])
  })

  it("records the member's name and a keyed fingerprint of their secret on a member approval", async () => {
    const dbPath = await createOAuthDbPath()
    const oauth = bootProvider({ dbPath, memberSecrets: [ALICE] })
    const db = openDb(dbPath)
    const client = seedClient(db)

    signIn({ oauth, client, submittedToken: ALICE.secret })

    expect(storedApprovals(db)).toEqual([
      {
        client_id: "test-client",
        approved_by: "alice",
        approved_key: memberApprovalKey(ALICE.secret),
      },
    ])
  })

  it("records no name when MCP_AUTH_TOKEN approves, clearing an earlier member approval", async () => {
    const dbPath = await createOAuthDbPath()
    const oauth = bootProvider({ dbPath, memberSecrets: [ALICE] })
    const db = openDb(dbPath)
    const client = seedClient(db)
    signIn({ oauth, client, submittedToken: ALICE.secret })
    expect(storedApprovals(db)).toEqual([
      {
        client_id: "test-client",
        approved_by: "alice",
        approved_key: memberApprovalKey(ALICE.secret),
      },
    ])

    signIn({ oauth, client, submittedToken: AUTH_TOKEN })

    expect(storedApprovals(db)).toEqual([
      { client_id: "test-client", approved_by: null, approved_key: null },
    ])
  })

  it("saves no refresh token when recording the approval fails", async () => {
    const dbPath = await createOAuthDbPath()
    const oauth = bootProvider({ dbPath, memberSecrets: [ALICE] })
    const db = openDb(dbPath)
    const client = seedClient(db)
    db.exec(`
      CREATE TRIGGER block_approval BEFORE UPDATE OF approved_by ON clients
      BEGIN SELECT RAISE(ABORT, 'approval blocked'); END;
    `)

    expect(() => signIn({ oauth, client, submittedToken: ALICE.secret })).toThrow(
      new Database.SqliteError("approval blocked", "SQLITE_CONSTRAINT_TRIGGER"),
    )
    expect(storedRefreshTokenKeys(db)).toEqual([])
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
        client_id: "test-client",
        approved_by: "alice",
        approved_key: memberApprovalKey(ALICE.secret),
      },
    ])
  })

  it("revokes a client's earlier grant when another member approves it", async () => {
    const dbPath = await createOAuthDbPath()
    const logs: LogCall[] = []
    const oauth = bootProvider({
      dbPath,
      memberSecrets: [ALICE, BOB],
      logger: recordingLogger(logs),
    })
    const db = openDb(dbPath)
    const client = seedClient(db)
    const aliceRefreshToken = signIn({ oauth, client, submittedToken: ALICE.secret })
    const aliceAccessToken = accessTokenMintedBeforeBoot("test-client")

    const bobTokens = signInForTokens({ oauth, client, submittedToken: BOB.secret })

    if (!bobTokens.refresh_token) throw new Error("no refresh token issued")
    expect(storedRefreshTokenKeys(db)).toEqual([refreshTokenKey(bobTokens.refresh_token)])
    expect(() => exchangeRefreshToken(oauth, client, aliceRefreshToken)).toThrow(
      new OAuthError("invalid_grant", "Refresh token expired or invalid"),
    )
    await expect(oauth.verifyAccessToken(aliceAccessToken)).rejects.toStrictEqual(
      new SdkOAuthError(OAuthErrorCode.InvalidToken, "Token has been revoked"),
    )
    expect(await oauth.verifyAccessToken(bobTokens.access_token)).toEqual({
      token: bobTokens.access_token,
      clientId: "test-client",
      scopes: ["vault"],
      expiresAt: expect.any(Number),
    })
    expect(storedApprovals(db)).toEqual([
      { client_id: "test-client", approved_by: "bob", approved_key: memberApprovalKey(BOB.secret) },
    ])
    expect(logs.filter((log) => log.message === "oauth_earlier_approval_revoked")).toEqual([
      {
        level: "info",
        message: "oauth_earlier_approval_revoked",
        data: { component: "oauth", clientId: "test-client", revokedRefreshTokenCount: 1 },
      },
    ])
  })

  it("mints the new access token after revoking the earlier grant, so the cutoff never covers it", async () => {
    const dbPath = await createOAuthDbPath()
    const oauth = bootProvider({ dbPath, memberSecrets: [ALICE, BOB] })
    const db = openDb(dbPath)
    const client = seedClient(db)
    signIn({ oauth, client, submittedToken: ALICE.secret })
    const originalNow = Settings.now
    onTestFinished(() => {
      Settings.now = originalNow
    })
    // Advanced on every clock read, so each read lands a second after the
    // last: a token minted before the revocation would carry an earlier
    // second than its cutoff.
    let steppedMillis = DateTime.now().toMillis()
    Settings.now = () => {
      steppedMillis += 1000
      return steppedMillis
    }

    const bobTokens = signInForTokens({ oauth, client, submittedToken: BOB.secret })

    expect(await oauth.verifyAccessToken(bobTokens.access_token)).toEqual({
      token: bobTokens.access_token,
      clientId: "test-client",
      scopes: ["vault"],
      expiresAt: expect.any(Number),
    })
  })

  it("logs no earlier-approval revocation when a member removed at boot is added back and signs in", async () => {
    const dbPath = await createOAuthDbPath()
    const firstBoot = bootProvider({ dbPath, memberSecrets: [ALICE] })
    const db = openDb(dbPath)
    const client = seedClient(db)
    signIn({ oauth: firstBoot, client, submittedToken: ALICE.secret })
    bootProvider({ dbPath, memberSecrets: [] })
    const logs: LogCall[] = []
    const thirdBoot = bootProvider({
      dbPath,
      memberSecrets: [ALICE],
      logger: recordingLogger(logs),
    })

    const refreshToken = signIn({ oauth: thirdBoot, client, submittedToken: ALICE.secret })

    expect(storedRefreshTokenKeys(db)).toEqual([refreshTokenKey(refreshToken)])
    expect(logs.filter((log) => log.message === "oauth_earlier_approval_revoked")).toEqual([])
  })

  it("revokes a client's earlier grant when a member approves a client MCP_AUTH_TOKEN approved", async () => {
    const dbPath = await createOAuthDbPath()
    const oauth = bootProvider({ dbPath, memberSecrets: [ALICE] })
    const db = openDb(dbPath)
    const client = seedClient(db)
    signIn({ oauth, client, submittedToken: AUTH_TOKEN })
    const ownerAccessToken = accessTokenMintedBeforeBoot("test-client")

    const aliceRefreshToken = signIn({ oauth, client, submittedToken: ALICE.secret })

    expect(storedRefreshTokenKeys(db)).toEqual([refreshTokenKey(aliceRefreshToken)])
    await expect(oauth.verifyAccessToken(ownerAccessToken)).rejects.toStrictEqual(
      new SdkOAuthError(OAuthErrorCode.InvalidToken, "Token has been revoked"),
    )
  })

  it("revokes a client's earlier member grant when MCP_AUTH_TOKEN approves it", async () => {
    const dbPath = await createOAuthDbPath()
    const oauth = bootProvider({ dbPath, memberSecrets: [ALICE] })
    const db = openDb(dbPath)
    const client = seedClient(db)
    const aliceRefreshToken = signIn({ oauth, client, submittedToken: ALICE.secret })
    const aliceAccessToken = accessTokenMintedBeforeBoot("test-client")

    const ownerRefreshToken = signIn({ oauth, client, submittedToken: AUTH_TOKEN })

    expect(storedRefreshTokenKeys(db)).toEqual([refreshTokenKey(ownerRefreshToken)])
    expect(() => exchangeRefreshToken(oauth, client, aliceRefreshToken)).toThrow(
      new OAuthError("invalid_grant", "Refresh token expired or invalid"),
    )
    await expect(oauth.verifyAccessToken(aliceAccessToken)).rejects.toStrictEqual(
      new SdkOAuthError(OAuthErrorCode.InvalidToken, "Token has been revoked"),
    )
  })

  it("keeps a client's earlier grant when MCP_AUTH_TOKEN approves it again", async () => {
    const dbPath = await createOAuthDbPath()
    const logs: LogCall[] = []
    const oauth = bootProvider({ dbPath, memberSecrets: [ALICE], logger: recordingLogger(logs) })
    const db = openDb(dbPath)
    const client = seedClient(db)
    const firstRefreshToken = signIn({ oauth, client, submittedToken: AUTH_TOKEN })

    const secondRefreshToken = signIn({ oauth, client, submittedToken: AUTH_TOKEN })

    expect(storedRefreshTokenKeys(db)).toEqual(
      [refreshTokenKey(firstRefreshToken), refreshTokenKey(secondRefreshToken)].toSorted(),
    )
    expect(storedRevokedClients(db)).toEqual([])
    expect(logs.filter((log) => log.message === "oauth_earlier_approval_revoked")).toEqual([])
  })

  it("keeps a client's earlier grant when the same member approves it again", async () => {
    const dbPath = await createOAuthDbPath()
    const logs: LogCall[] = []
    const oauth = bootProvider({ dbPath, memberSecrets: [ALICE], logger: recordingLogger(logs) })
    const db = openDb(dbPath)
    const client = seedClient(db)
    const firstRefreshToken = signIn({ oauth, client, submittedToken: ALICE.secret })

    const secondRefreshToken = signIn({ oauth, client, submittedToken: ALICE.secret })

    expect(storedRefreshTokenKeys(db)).toEqual(
      [refreshTokenKey(firstRefreshToken), refreshTokenKey(secondRefreshToken)].toSorted(),
    )
    expect(storedRevokedClients(db)).toEqual([])
    expect(logs.filter((log) => log.message === "oauth_earlier_approval_revoked")).toEqual([])
  })

  it("revokes nothing when a client signs in for the first time", async () => {
    const dbPath = await createOAuthDbPath()
    const logs: LogCall[] = []
    const oauth = bootProvider({ dbPath, memberSecrets: [ALICE], logger: recordingLogger(logs) })
    const db = openDb(dbPath)

    const refreshToken = signIn({
      oauth,
      client: seedClient(db),
      submittedToken: ALICE.secret,
    })

    expect(storedRefreshTokenKeys(db)).toEqual([refreshTokenKey(refreshToken)])
    expect(storedRevokedClients(db)).toEqual([])
    expect(logs.filter((log) => log.message === "oauth_earlier_approval_revoked")).toEqual([])
  })

  it("resolves the member's name for a client a member approved and none for any other", async () => {
    const dbPath = await createOAuthDbPath()
    const oauth = bootProvider({ dbPath, memberSecrets: [ALICE] })
    const db = openDb(dbPath)
    signIn({ oauth, client: seedClient(db, "alice-client"), submittedToken: ALICE.secret })
    signIn({ oauth, client: seedClient(db, "owner-client"), submittedToken: AUTH_TOKEN })

    expect({
      alice: oauth.resolveApprovedBy("alice-client"),
      owner: oauth.resolveApprovedBy("owner-client"),
      staticBearer: oauth.resolveApprovedBy("static"),
    }).toEqual({ alice: "alice", owner: undefined, staticBearer: undefined })
  })

  /** Signs in three clients (alice's, bob's and the owner's) on a first boot
   *  that lists both names, and mints each an access token from before the
   *  next boot. */
  const signInThreeClients = async () => {
    const dbPath = await createOAuthDbPath()
    const firstBoot = bootProvider({ dbPath, memberSecrets: [ALICE, BOB] })
    const db = openDb(dbPath)
    const refreshTokens = {
      alice: signIn({
        oauth: firstBoot,
        client: seedClient(db, "alice-client"),
        submittedToken: ALICE.secret,
      }),
      bob: signIn({
        oauth: firstBoot,
        client: seedClient(db, "bob-client"),
        submittedToken: BOB.secret,
      }),
      owner: signIn({
        oauth: firstBoot,
        client: seedClient(db, "owner-client"),
        submittedToken: AUTH_TOKEN,
      }),
    }
    const accessTokens = {
      alice: accessTokenMintedBeforeBoot("alice-client"),
      bob: accessTokenMintedBeforeBoot("bob-client"),
      owner: accessTokenMintedBeforeBoot("owner-client"),
    }
    return { dbPath, db, refreshTokens, accessTokens }
  }

  it("revokes a removed name's grants at boot and keeps everyone else's", async () => {
    const { dbPath, db, refreshTokens, accessTokens } = await signInThreeClients()
    const logs: LogCall[] = []

    const secondBoot = bootProvider({
      dbPath,
      memberSecrets: [BOB],
      logger: recordingLogger(logs),
    })

    expect(storedRefreshTokenKeys(db)).toEqual(
      [refreshTokenKey(refreshTokens.bob), refreshTokenKey(refreshTokens.owner)].toSorted(),
    )
    await expect(secondBoot.verifyAccessToken(accessTokens.alice)).rejects.toStrictEqual(
      new SdkOAuthError(OAuthErrorCode.InvalidToken, "Token has been revoked"),
    )
    const keptClientIds = await Promise.all([
      secondBoot.verifyAccessToken(accessTokens.bob),
      secondBoot.verifyAccessToken(accessTokens.owner),
    ])
    expect(keptClientIds.map((authInfo) => authInfo.clientId)).toEqual([
      "bob-client",
      "owner-client",
    ])
    expect(storedApprovals(db)).toEqual([
      { client_id: "alice-client", approved_by: null, approved_key: null },
      { client_id: "bob-client", approved_by: "bob", approved_key: memberApprovalKey(BOB.secret) },
      { client_id: "owner-client", approved_by: null, approved_key: null },
    ])
    expect(logs.filter((log) => log.message === "oauth_member_grants_revoked")).toEqual([
      {
        level: "info",
        message: "oauth_member_grants_revoked",
        data: { component: "oauth", names: ["alice"], revokedClientCount: 1 },
      },
    ])
  })

  it("revokes nothing more on a later boot with the same list", async () => {
    const { dbPath, db } = await signInThreeClients()
    bootProvider({ dbPath, memberSecrets: [BOB] })
    const approvalsAfterRevocation = storedApprovals(db)
    const revokedClientsAfterRevocation = storedRevokedClients(db)
    expect(revokedClientsAfterRevocation.map((revoked) => revoked.client_id)).toEqual([
      "alice-client",
    ])
    const logs: LogCall[] = []

    bootProvider({ dbPath, memberSecrets: [BOB], logger: recordingLogger(logs) })

    expect(storedApprovals(db)).toEqual(approvalsAfterRevocation)
    expect(storedRevokedClients(db)).toEqual(revokedClientsAfterRevocation)
    expect(logs.filter((log) => log.message === "oauth_member_grants_revoked")).toEqual([])
  })

  it("revokes nothing when every approving member secret is still listed", async () => {
    const { dbPath, db, refreshTokens } = await signInThreeClients()
    const logs: LogCall[] = []

    bootProvider({ dbPath, memberSecrets: [ALICE, BOB], logger: recordingLogger(logs) })

    expect(storedRefreshTokenKeys(db)).toEqual(
      [refreshTokens.alice, refreshTokens.bob, refreshTokens.owner]
        .map((token) => refreshTokenKey(token))
        .toSorted(),
    )
    expect(storedRevokedClients(db)).toEqual([])
    expect(logs.filter((log) => log.message === "oauth_member_grants_revoked")).toEqual([])
  })

  it("revokes a name's grants when its secret changed", async () => {
    const { dbPath, db, refreshTokens } = await signInThreeClients()
    const logs: LogCall[] = []
    const replacedAlice = { name: "alice", secret: "replaced".repeat(5) }

    bootProvider({
      dbPath,
      memberSecrets: [replacedAlice, BOB],
      logger: recordingLogger(logs),
    })

    expect(storedRefreshTokenKeys(db)).toEqual(
      [refreshTokenKey(refreshTokens.bob), refreshTokenKey(refreshTokens.owner)].toSorted(),
    )
    expect(storedRevokedClients(db).map((revoked) => revoked.client_id)).toEqual(["alice-client"])
    expect(logs.filter((log) => log.message === "oauth_member_grants_revoked")).toEqual([
      {
        level: "info",
        message: "oauth_member_grants_revoked",
        data: { component: "oauth", names: ["alice"], revokedClientCount: 1 },
      },
    ])
  })

  it("revokes a renamed entry's grants though its secret is unchanged", async () => {
    const { dbPath, db, refreshTokens } = await signInThreeClients()
    const logs: LogCall[] = []
    const renamedAlice = { name: "alicia", secret: ALICE.secret }

    bootProvider({
      dbPath,
      memberSecrets: [renamedAlice, BOB],
      logger: recordingLogger(logs),
    })

    expect(storedRefreshTokenKeys(db)).toEqual(
      [refreshTokenKey(refreshTokens.bob), refreshTokenKey(refreshTokens.owner)].toSorted(),
    )
    expect(storedRevokedClients(db).map((revoked) => revoked.client_id)).toEqual(["alice-client"])
    expect(storedApprovals(db)).toEqual([
      { client_id: "alice-client", approved_by: null, approved_key: null },
      { client_id: "bob-client", approved_by: "bob", approved_key: memberApprovalKey(BOB.secret) },
      { client_id: "owner-client", approved_by: null, approved_key: null },
    ])
    expect(logs.filter((log) => log.message === "oauth_member_grants_revoked")).toEqual([
      {
        level: "info",
        message: "oauth_member_grants_revoked",
        data: { component: "oauth", names: ["alice"], revokedClientCount: 1 },
      },
    ])
  })

  it("names a removed member once in the log however many of their clients it revokes", async () => {
    const dbPath = await createOAuthDbPath()
    const firstBoot = bootProvider({ dbPath, memberSecrets: [ALICE] })
    const db = openDb(dbPath)
    signIn({
      oauth: firstBoot,
      client: seedClient(db, "alice-desktop"),
      submittedToken: ALICE.secret,
    })
    signIn({
      oauth: firstBoot,
      client: seedClient(db, "alice-phone"),
      submittedToken: ALICE.secret,
    })
    const logs: LogCall[] = []

    bootProvider({ dbPath, memberSecrets: [], logger: recordingLogger(logs) })

    expect(storedRevokedClients(db).map((revoked) => revoked.client_id)).toEqual([
      "alice-desktop",
      "alice-phone",
    ])
    expect(logs.filter((log) => log.message === "oauth_member_grants_revoked")).toEqual([
      {
        level: "info",
        message: "oauth_member_grants_revoked",
        data: { component: "oauth", names: ["alice"], revokedClientCount: 2 },
      },
    ])
  })

  it("revokes every member's grant when MCP_AUTH_TOKEN changes", async () => {
    const { dbPath, db, refreshTokens } = await signInThreeClients()
    const logs: LogCall[] = []

    bootProvider({
      dbPath,
      memberSecrets: [ALICE, BOB],
      authToken: OTHER_AUTH_TOKEN,
      logger: recordingLogger(logs),
    })

    // The owner's row stays, unreachable under the new key, as after any
    // rotation; the rows of the clients members approved are deleted by the revocation.
    expect(storedRefreshTokenKeys(db)).toEqual([refreshTokenKey(refreshTokens.owner)])
    expect(storedRevokedClients(db).map((revoked) => revoked.client_id)).toEqual([
      "alice-client",
      "bob-client",
    ])
    expect(storedApprovals(db)).toEqual([
      { client_id: "alice-client", approved_by: null, approved_key: null },
      { client_id: "bob-client", approved_by: null, approved_key: null },
      { client_id: "owner-client", approved_by: null, approved_key: null },
    ])
    expect(logs.filter((log) => log.message === "oauth_member_grants_revoked")).toEqual([
      {
        level: "info",
        message: "oauth_member_grants_revoked",
        data: { component: "oauth", names: ["alice", "bob"], revokedClientCount: 2 },
      },
    ])
  })
})

describe("OAuth sign-ins with a metadata document", () => {
  // Fake fixtures, long enough to pass the length check.
  const ALICE = { name: "alice", secret: "alice".repeat(8) }
  const BOB = { name: "bob", secret: "bob".repeat(12) }

  const APP = {
    kind: "document",
    client_id: "https://app.example/client.json",
    client_name: "Example App",
  } satisfies DocumentClient
  const OTHER_APP = {
    kind: "document",
    client_id: "https://other.example/client.json",
    client_name: "Other App",
  } satisfies DocumentClient

  type SignInClient = RegisteredClient | DocumentClient

  type SignIn = { client: SignInClient; accessToken: string; refreshToken: string }

  const INVALID_REFRESH_TOKEN = new OAuthError("invalid_grant", "Refresh token expired or invalid")
  const TOKEN_REVOKED = new SdkOAuthError(OAuthErrorCode.InvalidToken, "Token has been revoked")

  const bootProvider = (
    dbPath: string,
    {
      memberSecrets = [ALICE, BOB],
      providerLogger = logger,
    }: { memberSecrets?: ReadonlyArray<typeof ALICE>; providerLogger?: Logger } = {},
  ): OAuthProvider => {
    return createOAuthProvider({
      ...TEST_URLS,
      memberSecrets,
      authToken: AUTH_TOKEN,
      dbPath,
      logger: providerLogger,
    })
  }

  const registerApp = (oauth: OAuthProvider): RegisteredClient => {
    return oauth.registerClient({ redirect_uris: ["https://example.com/cb"] })
  }

  /** Runs consent with MCP_AUTH_TOKEN, or with a member's secret. */
  const approveSignIn = (
    oauth: OAuthProvider,
    client: SignInClient,
    submittedToken = AUTH_TOKEN,
  ): string => {
    const requestId = oauth.startAuthorization({ client, request: SIGN_IN_REQUEST })
    return approveConsent(oauth, requestId, { submittedToken })
  }

  const redeem = (oauth: OAuthProvider, client: SignInClient, code: string): SignIn => {
    const tokens = oauth.exchangeAuthorizationCode({
      client,
      code,
      codeVerifier: TEST_VERIFIER,
      resource: undefined,
    })

    if (!tokens.refresh_token) throw new Error("no refresh token issued")
    return { client, accessToken: tokens.access_token, refreshToken: tokens.refresh_token }
  }

  const signIn = (
    oauth: OAuthProvider,
    client: SignInClient,
    submittedToken = AUTH_TOKEN,
  ): SignIn => {
    return redeem(oauth, client, approveSignIn(oauth, client, submittedToken))
  }

  const refresh = (
    oauth: OAuthProvider,
    refreshToken: string,
    client: SignInClient = APP,
  ): OAuthTokens => {
    return oauth.exchangeRefreshToken({
      client,
      refreshToken,
      scopes: undefined,
      resource: undefined,
    })
  }

  /** The sign-in's tokens after one refresh, which uses up its old one. */
  const refreshSignIn = (oauth: OAuthProvider, { client, refreshToken }: SignIn): SignIn => {
    const tokens = refresh(oauth, refreshToken, client)

    if (!tokens.refresh_token) throw new Error("no refresh token issued")
    return { client, accessToken: tokens.access_token, refreshToken: tokens.refresh_token }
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
  const refreshTokenWorks = (
    oauth: OAuthProvider,
    { client, refreshToken }: Pick<SignIn, "client" | "refreshToken">,
  ): boolean => {
    try {
      refresh(oauth, refreshToken, client)
      return true
    } catch (error) {
      if (error instanceof OAuthError && error.code === "invalid_grant") return false
      throw error
    }
  }

  /** What still works of a sign-in. Uses up its refresh token. */
  const probeSignIn = async (
    oauth: OAuthProvider,
    signedIn: SignIn,
  ): Promise<{ access: boolean; refresh: boolean }> => {
    return {
      access: await accessTokenWorks(oauth, signedIn.accessToken),
      refresh: refreshTokenWorks(oauth, signedIn),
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

  const WORKS = { access: true, refresh: true }
  const ENDED = { access: false, refresh: false }

  /** Two people, each signed in to the same app on two computers. */
  const signInTwoPeopleTwice = (oauth: OAuthProvider) => ({
    aliceLaptop: signIn(oauth, APP, ALICE.secret),
    alicePhone: signIn(oauth, APP, ALICE.secret),
    bobLaptop: signIn(oauth, APP, BOB.secret),
    bobPhone: signIn(oauth, APP, BOB.secret),
  })

  type StoredRow = {
    client_id: string
    data: string
    signed_in: number
    approved_by: string | null
  }

  const storedRows = (db: Database.Database): StoredRow[] => {
    return db
      .prepare<[], StoredRow>(
        "SELECT client_id, data, signed_in_at IS NOT NULL AS signed_in, approved_by FROM clients ORDER BY rowid",
      )
      .all()
  }

  it("stores each sign-in as a row of its own, with the app's address and who approved it", async () => {
    const dbPath = await createOAuthDbPath()
    const oauth = bootProvider(dbPath)

    const { accessToken: aliceToken } = signIn(oauth, APP, ALICE.secret)
    const { accessToken: ownerToken } = signIn(oauth, APP)

    const { clientId: aliceRowId } = await oauth.verifyAccessToken(aliceToken)
    const { clientId: ownerRowId } = await oauth.verifyAccessToken(ownerToken)
    const data = JSON.stringify({
      metadata_document_url: "https://app.example/client.json",
      client_name: "Example App",
    })
    expect(storedRows(openDb(dbPath))).toEqual([
      { client_id: aliceRowId, data, signed_in: 1, approved_by: "alice" },
      { client_id: ownerRowId, data, signed_in: 1, approved_by: null },
    ])
    expect(aliceRowId).not.toBe(ownerRowId)
    expect([oauth.resolveApprovedBy(aliceRowId), oauth.resolveApprovedBy(ownerRowId)]).toEqual([
      "alice",
      undefined,
    ])
  })

  it("stores nothing until the app redeems its code", async () => {
    const dbPath = await createOAuthDbPath()
    const oauth = bootProvider(dbPath)

    approveSignIn(oauth, APP)

    expect(storedRows(openDb(dbPath))).toEqual([])
  })

  it("keeps no row when its refresh token cannot be saved", async () => {
    const dbPath = await createOAuthDbPath()
    const oauth = bootProvider(dbPath)
    const db = openDb(dbPath)
    db.exec(`
      CREATE TRIGGER block_refresh_token BEFORE INSERT ON refresh_tokens
      BEGIN SELECT RAISE(ABORT, 'refresh token blocked'); END;
    `)

    expect(() => signIn(oauth, APP)).toThrow(
      new Database.SqliteError("refresh token blocked", "SQLITE_CONSTRAINT_TRIGGER"),
    )
    expect(storedRows(db)).toEqual([])
  })

  it("never lets a sign-in's row be used as a registered app", async () => {
    const oauth = bootProvider(await createOAuthDbPath())
    const { accessToken } = signIn(oauth, APP)

    const { clientId: rowId } = await oauth.verifyAccessToken(accessToken)

    expect(oauth.getClient(rowId)).toBeUndefined()
  })

  it("refreshes under the same row, so the sign-in keeps its ID", async () => {
    const dbPath = await createOAuthDbPath()
    const oauth = bootProvider(dbPath)
    const { accessToken, refreshToken } = signIn(oauth, APP, ALICE.secret)

    const refreshed = refresh(oauth, refreshToken)

    const { clientId: rowId } = await oauth.verifyAccessToken(accessToken)
    const { clientId: refreshedRowId } = await oauth.verifyAccessToken(refreshed.access_token)
    expect(refreshedRowId).toBe(rowId)
    expect(storedRows(openDb(dbPath)).map((row) => row.client_id)).toEqual([rowId])
  })

  it("logs one line that ties a sign-in's row to its app", async () => {
    const logs: LogCall[] = []
    const oauth = bootProvider(await createOAuthDbPath(), {
      providerLogger: recordingLogger(logs),
    })

    const { accessToken } = signIn(oauth, APP)

    const { clientId: rowId } = await oauth.verifyAccessToken(accessToken)
    const exchangeLogs = logs.filter((log) => log.message === "oauth_code_exchanged")
    expect(exchangeLogs).toEqual([
      {
        level: "info",
        message: "oauth_code_exchanged",
        data: {
          component: "oauth",
          clientId: rowId,
          scopes: "vault",
          documentUrl: "https://app.example/client.json",
          clientName: "Example App",
        },
      },
    ])
  })

  it("names the sign-in's row, not the app, in every later line about its tokens", async () => {
    const logs: LogCall[] = []
    const oauth = bootProvider(await createOAuthDbPath(), {
      providerLogger: recordingLogger(logs),
    })
    const signedIn = signIn(oauth, APP)
    const { clientId: rowId } = await oauth.verifyAccessToken(signedIn.accessToken)

    const { refreshToken } = refreshSignIn(oauth, signedIn)
    const askForMore = () => {
      return oauth.exchangeRefreshToken({
        client: APP,
        refreshToken,
        scopes: ["vault", "admin"],
        resource: undefined,
      })
    }

    expect(askForMore).toThrow(
      new OAuthError("invalid_scope", "Requested scope exceeds the granted scope"),
    )
    const tokenLogs = logs.filter((log) => {
      return ["oauth_token_refreshed", "oauth_token_refresh_failed"].includes(log.message)
    })
    expect(tokenLogs).toEqual([
      {
        level: "info",
        message: "oauth_token_refreshed",
        data: { component: "oauth", clientId: rowId, scopes: "vault" },
      },
      {
        level: "warn",
        message: "oauth_token_refresh_failed",
        data: { component: "oauth", reason: "scope_exceeds_grant", clientId: rowId },
      },
    ])
  })

  it("holds the app's name and address with the pending request", async () => {
    const oauth = bootProvider(await createOAuthDbPath())

    const requestId = oauth.startAuthorization({ client: APP, request: SIGN_IN_REQUEST })

    expect(oauth.getPendingRequest(requestId, logger)).toEqual({
      client: APP,
      params: { ...SIGN_IN_REQUEST, scopes: ["vault"] },
      expiresAt: expect.any(DateTime),
    })
  })

  it("counts the app's name and address toward the pending request's size cap", async () => {
    const oauth = bootProvider(await createOAuthDbPath())
    // Over the cap only together: each part alone is well under 8 KB.
    const client = { ...APP, client_name: "n".repeat(4500) }
    const request = { ...SIGN_IN_REQUEST, state: "s".repeat(3600) }

    expect(() => oauth.startAuthorization({ client, request })).toThrow(
      new OAuthError("invalid_request", "Authorization request parameters are too large"),
    )
    expect(oauth.startAuthorization({ client: APP, request })).toEqual(expect.any(String))
  })

  describe("independence", () => {
    it("ends only the sign-in whose used refresh token is shown again", async () => {
      const oauth = bootProvider(await createOAuthDbPath())
      const signIns = signInTwoPeopleTwice(oauth)
      const aliceLaptopNow = refreshSignIn(oauth, signIns.aliceLaptop)

      expect(() => refresh(oauth, signIns.aliceLaptop.refreshToken)).toThrow(INVALID_REFRESH_TOKEN)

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

      oauth.revokeToken({ client: APP, token: signIns.bobPhone.refreshToken })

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
  })

  /** Whose token it is, and which other app shows it. */
  const FOREIGN_TOKEN_CASES: ReadonlyArray<{
    owner: string
    presenter: string
    chooseApps: (oauth: OAuthProvider) => { owner: SignInClient; presenter: SignInClient }
  }> = [
    {
      owner: "an app with a document",
      presenter: "an app with another document",
      chooseApps: () => ({ owner: APP, presenter: OTHER_APP }),
    },
    {
      owner: "an app with a document",
      presenter: "a registered app",
      chooseApps: (oauth) => ({ owner: APP, presenter: registerApp(oauth) }),
    },
    {
      owner: "a registered app",
      presenter: "an app with a document",
      chooseApps: (oauth) => ({ owner: registerApp(oauth), presenter: APP }),
    },
  ]

  describe("a credential shown by another app", () => {
    it("refuses a code issued to another document, which its own app can still redeem", async () => {
      const oauth = bootProvider(await createOAuthDbPath())
      const code = approveSignIn(oauth, APP)

      expect(() => redeem(oauth, OTHER_APP, code)).toThrow(
        new OAuthError("invalid_grant", "Authorization code expired or invalid"),
      )
      expect(await probeSignIn(oauth, redeem(oauth, APP, code))).toEqual(WORKS)
    })

    it.each(FOREIGN_TOKEN_CASES)(
      "refuses the live refresh token of $owner shown by $presenter, and it stays valid",
      async ({ chooseApps }) => {
        const oauth = bootProvider(await createOAuthDbPath())
        const { owner, presenter } = chooseApps(oauth)
        const signedIn = signIn(oauth, owner)

        expect(() => refresh(oauth, signedIn.refreshToken, presenter)).toThrow(
          INVALID_REFRESH_TOKEN,
        )
        expect(await probeSignIn(oauth, signedIn)).toEqual(WORKS)
      },
    )

    it.each(FOREIGN_TOKEN_CASES)(
      "ends the sign-in of $owner when $presenter shows its used refresh token",
      async ({ chooseApps }) => {
        const signedInAt = freezeClock()
        const oauth = bootProvider(await createOAuthDbPath())
        const { owner, presenter } = chooseApps(oauth)
        const signedIn = signIn(oauth, owner)
        const refreshedSignIn = refreshSignIn(oauth, signedIn)
        // A registered app's cutoff rejects only tokens minted in an earlier
        // second.
        vi.setSystemTime(signedInAt + 1000)

        expect(() => refresh(oauth, signedIn.refreshToken, presenter)).toThrow(
          INVALID_REFRESH_TOKEN,
        )
        expect(await probeSignIn(oauth, refreshedSignIn)).toEqual(ENDED)
      },
    )
  })

  describe("the log line for a used refresh token shown again", () => {
    /** Shows a refresh token APP already used, as `presenter`, and returns
     *  the row's ID and the fields of the line about it. */
    const replayUsedToken = async (presenter: SignInClient) => {
      const logs: LogCall[] = []
      const oauth = bootProvider(await createOAuthDbPath(), {
        providerLogger: recordingLogger(logs),
      })
      const { accessToken, refreshToken } = signIn(oauth, APP)
      const { clientId: rowId } = await oauth.verifyAccessToken(accessToken)
      refresh(oauth, refreshToken)
      expect(() => refresh(oauth, refreshToken, presenter)).toThrow(INVALID_REFRESH_TOKEN)
      const reuseLogs = logs.filter((log) => log.message === "oauth_refresh_token_reuse")
      return { rowId, reuseLines: reuseLogs.map((log) => log.data) }
    }

    it("names only the sign-in when its own app shows the token", async () => {
      const { rowId, reuseLines } = await replayUsedToken(APP)

      expect(reuseLines).toEqual([{ component: "oauth", clientId: rowId }])
    })

    it("names the other app as well when that app shows the token", async () => {
      const { rowId, reuseLines } = await replayUsedToken(OTHER_APP)

      expect(reuseLines).toEqual([
        {
          component: "oauth",
          clientId: rowId,
          presenterClientId: "https://other.example/client.json",
        },
      ])
    })
  })

  describe("a token minted in the second its sign-in ended", () => {
    it("is refused after a used refresh token is shown again", async () => {
      freezeClock()
      const oauth = bootProvider(await createOAuthDbPath())
      const { refreshToken } = signIn(oauth, APP)
      const refreshed = refresh(oauth, refreshToken)

      expect(() => refresh(oauth, refreshToken)).toThrow(INVALID_REFRESH_TOKEN)

      await expect(oauth.verifyAccessToken(refreshed.access_token)).rejects.toStrictEqual(
        TOKEN_REVOKED,
      )
    })

    it("is refused after a sign-out", async () => {
      freezeClock()
      const oauth = bootProvider(await createOAuthDbPath())
      const { accessToken, refreshToken } = signIn(oauth, APP)

      oauth.revokeToken({ client: APP, token: refreshToken })

      await expect(oauth.verifyAccessToken(accessToken)).rejects.toStrictEqual(TOKEN_REVOKED)
    })

    it("is refused after its member is removed", async () => {
      freezeClock()
      const dbPath = await createOAuthDbPath()
      const { accessToken } = signIn(bootProvider(dbPath), APP, ALICE.secret)

      const oauthWithoutAlice = bootProvider(dbPath, { memberSecrets: [BOB] })

      await expect(oauthWithoutAlice.verifyAccessToken(accessToken)).rejects.toStrictEqual(
        TOKEN_REVOKED,
      )
    })
  })

  describe("/revoke", () => {
    it("revokes an access token by itself", async () => {
      const oauth = bootProvider(await createOAuthDbPath())
      const signedIn = signIn(oauth, APP)

      oauth.revokeToken({ client: APP, token: signedIn.accessToken })

      expect(await probeSignIn(oauth, signedIn)).toEqual({ access: false, refresh: true })
    })

    it("ends the sign-in when someone else already used the app's refresh token", async () => {
      const oauth = bootProvider(await createOAuthDbPath())
      const signedIn = signIn(oauth, APP)
      const bystander = signIn(oauth, APP)
      const takenOverSignIn = refreshSignIn(oauth, signedIn)

      oauth.revokeToken({ client: APP, token: signedIn.refreshToken })

      expect(await probeAll(oauth, { takenOverSignIn, bystander })).toEqual({
        takenOverSignIn: ENDED,
        bystander: WORKS,
      })
    })

    it("leaves a registered app's sign-in alone when it shows a used refresh token", async () => {
      const oauth = bootProvider(await createOAuthDbPath())
      const client = registerApp(oauth)
      const signedIn = signIn(oauth, client)
      const refreshedSignIn = refreshSignIn(oauth, signedIn)

      oauth.revokeToken({ client, token: signedIn.refreshToken })

      expect(await probeSignIn(oauth, refreshedSignIn)).toEqual(WORKS)
    })

    it("purges the records of sign-ins that ended over six hours ago", async () => {
      const firstSignedOutAt = freezeClock()
      const dbPath = await createOAuthDbPath()
      const oauth = bootProvider(dbPath)
      const HOUR_MS = 60 * 60 * 1000
      /** Signs in and out again, and returns the ended sign-in's row ID. */
      const signInAndOut = async (): Promise<string> => {
        const { accessToken, refreshToken } = signIn(oauth, APP)
        const { clientId: rowId } = await oauth.verifyAccessToken(accessToken)
        oauth.revokeToken({ client: APP, token: refreshToken })
        return rowId
      }

      await signInAndOut()
      vi.setSystemTime(firstSignedOutAt + 5 * HOUR_MS)
      const endedTwoHoursAgo = await signInAndOut()
      vi.setSystemTime(firstSignedOutAt + 7 * HOUR_MS)
      const endedNow = await signInAndOut()

      const revokedIds = storedRevokedClients(openDb(dbPath)).map((row) => row.client_id)
      expect(revokedIds).toEqual([endedTwoHoursAgo, endedNow].toSorted())
    })

    it.each([
      { tokenType: "refresh_token", refreshesFirst: false },
      { tokenType: "used_refresh_token", refreshesFirst: true },
    ])("logs which sign-in a $tokenType ended", async ({ tokenType, refreshesFirst }) => {
      const logs: LogCall[] = []
      const oauth = bootProvider(await createOAuthDbPath(), {
        providerLogger: recordingLogger(logs),
      })
      const { accessToken, refreshToken } = signIn(oauth, APP)
      const { clientId: rowId } = await oauth.verifyAccessToken(accessToken)

      if (refreshesFirst) refresh(oauth, refreshToken)

      oauth.revokeToken({ client: APP, token: refreshToken })

      const signOutLogs = logs.filter((log) => {
        return ["oauth_document_sign_out", "oauth_token_revoked"].includes(log.message)
      })
      expect(signOutLogs).toEqual([
        {
          level: "info",
          message: "oauth_document_sign_out",
          data: {
            component: "oauth",
            clientId: rowId,
            documentUrl: "https://app.example/client.json",
          },
        },
        {
          level: "info",
          message: "oauth_token_revoked",
          data: {
            component: "oauth",
            clientId: "https://app.example/client.json",
            tokenType,
          },
        },
      ])
    })

    it.each(FOREIGN_TOKEN_CASES)(
      "changes nothing when $presenter shows the tokens of $owner",
      async ({ chooseApps }) => {
        const logs: LogCall[] = []
        const oauth = bootProvider(await createOAuthDbPath(), {
          providerLogger: recordingLogger(logs),
        })
        const { owner, presenter } = chooseApps(oauth)
        const signedIn = signIn(oauth, owner)

        oauth.revokeToken({ client: presenter, token: signedIn.accessToken })
        oauth.revokeToken({ client: presenter, token: signedIn.refreshToken })

        expect(await probeSignIn(oauth, signedIn)).toEqual(WORKS)
        const revokeLogs = logs.filter((log) => log.message === "oauth_token_revoked")
        expect(revokeLogs.map((log) => log.data)).toEqual([
          { component: "oauth", clientId: presenter.client_id, tokenType: "unknown" },
          { component: "oauth", clientId: presenter.client_id, tokenType: "unknown" },
        ])
      },
    )

    it.each(FOREIGN_TOKEN_CASES)(
      "changes nothing when $presenter shows the used refresh token of $owner",
      async ({ chooseApps }) => {
        const logs: LogCall[] = []
        const oauth = bootProvider(await createOAuthDbPath(), {
          providerLogger: recordingLogger(logs),
        })
        const { owner, presenter } = chooseApps(oauth)
        const signedIn = signIn(oauth, owner)
        const refreshedSignIn = refreshSignIn(oauth, signedIn)

        oauth.revokeToken({ client: presenter, token: signedIn.refreshToken })

        expect(await probeSignIn(oauth, refreshedSignIn)).toEqual(WORKS)
        const revokeLogs = logs.filter((log) => log.message === "oauth_token_revoked")
        expect(revokeLogs.map((log) => log.data)).toEqual([
          { component: "oauth", clientId: presenter.client_id, tokenType: "unknown" },
        ])
      },
    )
  })
})
