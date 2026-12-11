import { describe, it, expect, onTestFinished, vi } from "vitest"
import { mkdtemp, rm } from "node:fs/promises"
import { join } from "node:path"
import { tmpdir } from "node:os"
import { createHmac } from "node:crypto"
import Database from "better-sqlite3"
import { DateTime, Settings } from "luxon"
import { InvalidTokenError } from "@modelcontextprotocol/sdk/server/auth/errors.js"
import { signJwt } from "../../../jwt.js"
import { OAuthError } from "../oauth-error.js"
import { createOAuthProvider } from "../oauth-provider.js"
import type { ConsentApproval, OAuthProvider } from "../oauth-provider.js"
import type {
  OAuthClientInformationFull,
  OAuthTokens,
} from "@modelcontextprotocol/sdk/shared/auth.js"
import { logger, type Logger } from "../../../logger.js"

type LogCall = {
  level: "debug" | "info" | "warn" | "error"
  message: string
  data: Record<string, unknown>
}
const recordingLogger = (sink: LogCall[]): Logger => {
  const captureLine = (chunk: string | Uint8Array): boolean => {
    const {
      timestamp: _timestamp,
      name: _name,
      source: _source,
      level,
      message,
      ...data
    } = JSON.parse(String(chunk))
    sink.push({ level, message, data })
    return true
  }
  const stdoutSpy = vi.spyOn(process.stdout, "write").mockImplementation(captureLine)
  const stderrSpy = vi.spyOn(process.stderr, "write").mockImplementation(captureLine)
  onTestFinished(() => {
    stdoutSpy.mockRestore()
    stderrSpy.mockRestore()
  })
  return logger
}

const AUTH_TOKEN = "test-static-token"
const OTHER_AUTH_TOKEN = "rotated-static-token"
const TEST_URLS = { serverUrl: new URL("http://localhost:8000") }
// The claim values the provider is expected to mint and check for
// TEST_URLS — spelled out so a change to either derivation shows up here.
const TEST_ISSUER = "http://localhost:8000/"
const TEST_AUDIENCE = "http://localhost:8000/mcp"

/** Matches the request_id hidden input in rendered consent HTML. */
const REQUEST_ID_PATTERN = /name="request_id"\s+value="([^"]+)"/

// An approval with MCP_AUTH_TOKEN, which records no name on the client row.
const OWNER_APPROVAL = { kind: "authToken" } as const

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

const exchangeRefreshToken = (
  oauth: OAuthProvider,
  client: OAuthClientInformationFull,
  refreshToken: string,
): Promise<OAuthTokens> => {
  return oauth.provider.exchangeRefreshToken(client, refreshToken)
}

// verifyAccessToken, exchangeAuthorizationCode, revokeToken, and
// registerClient are optional on the SDK's provider type; this
// provider always implements them.
const verifyAccessToken = (
  oauth: OAuthProvider,
  token: string,
): Promise<{
  clientId: string
  scopes: string[]
  token: string
  expiresAt?: number
}> => {
  if (!oauth.provider.verifyAccessToken) throw new Error("verifyAccessToken not implemented")
  return oauth.provider.verifyAccessToken(token)
}

const exchangeAuthorizationCode = (
  oauth: OAuthProvider,
  client: OAuthClientInformationFull,
  code: string,
): Promise<OAuthTokens> => {
  if (!oauth.provider.exchangeAuthorizationCode) {
    throw new Error("exchangeAuthorizationCode not implemented")
  }
  return oauth.provider.exchangeAuthorizationCode(client, code)
}

const revokeToken = async (
  oauth: OAuthProvider,
  client: OAuthClientInformationFull,
  token: string,
): Promise<void> => {
  if (!oauth.provider.revokeToken) throw new Error("revokeToken not implemented")
  await oauth.provider.revokeToken(client, { token })
}

const registerClient = async (
  oauth: OAuthProvider,
  clientInfo: {
    client_name?: string
    redirect_uris: string[]
    grant_types?: string[]
    response_types?: string[]
    token_endpoint_auth_method?: string
    jwks?: unknown
  },
): Promise<OAuthClientInformationFull> => {
  const { clientsStore } = oauth.provider

  if (!clientsStore?.registerClient) throw new Error("registerClient not implemented")
  return clientsStore.registerClient(clientInfo)
}

/** Runs the real consent → code → token flow and returns the issued tokens. */
const issueTokens = async (
  oauth: OAuthProvider,
  client: OAuthClientInformationFull,
): Promise<OAuthTokens> => {
  const requestId = await startAuthFlow(oauth, client)
  const code = oauth.approveRequest({ requestId, approval: OWNER_APPROVAL }, logger)
  return exchangeAuthorizationCode(oauth, client, code)
}

const issuedRefreshToken = async (
  oauth: OAuthProvider,
  client: OAuthClientInformationFull,
): Promise<string> => {
  const tokens = await issueTokens(oauth, client)

  if (!tokens.refresh_token) throw new Error("no refresh token issued")
  return tokens.refresh_token
}

const seedClient = (
  db: Database.Database,
  clientId = "test-client",
): OAuthClientInformationFull => {
  const client: OAuthClientInformationFull = {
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

  it.each(["none", "client_secret_post", undefined])(
    "returns and persists client_secret_post when the requested method is %s",
    async (method) => {
      const { oauth, db } = await createClientTest()
      const client = await registerClient(oauth, {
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
      expect(await oauth.provider.clientsStore.getClient(client.client_id)).toEqual(client)
    },
  )

  it("rejects a secretless client row as not found", async () => {
    const { oauth, db } = await createClientTest()
    const secretless: OAuthClientInformationFull = {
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

    expect(await oauth.provider.clientsStore.getClient(secretless.client_id)).toBeUndefined()
  })

  it("normalizes legacy metadata without rewriting credentials or refresh tokens", async () => {
    const { oauth, db } = await createClientTest()
    const legacy = seedClient(db)
    seedRefreshToken(db, "existing-refresh", legacy.client_id, ["vault"], 9_999_999_999)
    const storedTokens = db.prepare("SELECT * FROM refresh_tokens").all()

    expect(await oauth.provider.clientsStore.getClient(legacy.client_id)).toEqual({
      ...legacy,
      token_endpoint_auth_method: "client_secret_post",
    })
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

    const tokens = await oauth.provider.exchangeRefreshToken(client, "fresh-token")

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

    await expect(oauth.provider.exchangeRefreshToken(client, "expired-token")).rejects.toThrow(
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

    await expect(oauth.provider.exchangeRefreshToken(client, "expired-token")).rejects.toThrow(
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

    const tokens = await exchangeRefreshToken(oauth, client, "first-token")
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

    await oauth.provider.exchangeRefreshToken(client, "first-token")

    await expect(oauth.provider.exchangeRefreshToken(client, "first-token")).rejects.toThrow(
      new OAuthError("invalid_grant", "Refresh token expired or invalid"),
    )
  })

  it("treats a row with expires_at=0 as expired (migration default)", async () => {
    const { oauth, db, client } = await createSlidingExpiryTest()
    seedRefreshToken(db, "pre-migration-token", client.client_id, ["vault"], 0)

    await expect(
      oauth.provider.exchangeRefreshToken(client, "pre-migration-token"),
    ).rejects.toThrow(new OAuthError("invalid_grant", "Refresh token expired or invalid"))
  })

  it("rejects a non-existent refresh token", async () => {
    const { oauth, client } = await createSlidingExpiryTest()
    await expect(oauth.provider.exchangeRefreshToken(client, "never-existed")).rejects.toThrow(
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
    const tokens = await exchangeRefreshToken(reopened, client, "keyed-token")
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
    const tokens = await exchangeRefreshToken(reopened, client, "live-token")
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
    const result = await verifyAccessToken(oauth, AUTH_TOKEN)
    expect(result.clientId).toBe("static")
    expect(result.scopes).toEqual(["vault"])
    expect(result.token).toBe(AUTH_TOKEN)
  })

  it("gives the static token a future expiresAt so requireBearerAuth accepts it", async () => {
    const { oauth } = await createVerifyTokenTest()
    const result = await verifyAccessToken(oauth, AUTH_TOKEN)

    // requireBearerAuth rejects any AuthInfo where expiresAt is not a number,
    // or is in the past. The static token must carry a future numeric expiry.
    if (!result.expiresAt) throw new Error("expiresAt missing")
    expect(result.expiresAt).toBeGreaterThan(DateTime.now().toUnixInteger())
  })

  it("returns correct auth info for a valid JWT", async () => {
    const { oauth } = await createVerifyTokenTest()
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

    const result = await verifyAccessToken(oauth, token)
    expect(result.clientId).toBe("client-123")
    expect(result.scopes).toEqual(["vault"])
    expect(result.token).toBe(token)
    if (!result.expiresAt) throw new Error("expiresAt missing")
    expect(result.expiresAt).toBeGreaterThan(DateTime.now().toUnixInteger())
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

    const result = await verifyAccessToken(oauth, token)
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

    const result = await verifyAccessToken(oauth, token)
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

    await expect(verifyAccessToken(oauth, token)).rejects.toThrow(
      new InvalidTokenError("Token has been revoked"),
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
    await expect(verifyAccessToken(oauth, `${token}=`)).rejects.toThrow(
      new InvalidTokenError("Token expired or invalid"),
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

    await expect(verifyAccessToken(oauth, token)).rejects.toThrow(
      new InvalidTokenError("Token expired or invalid"),
    )
  })

  it("rejects a garbage token", async () => {
    const { oauth } = await createVerifyTokenTest()
    await expect(verifyAccessToken(oauth, "not-a-jwt-not-the-static-token")).rejects.toThrow(
      new InvalidTokenError("Token expired or invalid"),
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
  client: OAuthClientInformationFull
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
    const refreshToken = await issuedRefreshToken(oauth, client)
    const scopes = Array.from({ length: 1_000 }, () => "vault")
    logs.length = 0

    const tokens = await oauth.provider.exchangeRefreshToken(client, refreshToken, scopes)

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

    const registered = await registerClient(oauth, {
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
    const requestId = await startAuthFlow(oauth, client)
    const code = oauth.approveRequest(
      { requestId, approval: OWNER_APPROVAL },
      testLogger.child({ clientId: client.client_id }),
    )
    logs.length = 0

    await exchangeAuthorizationCode(oauth, client, code)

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

    await expect(exchangeAuthorizationCode(oauth, client, "bogus-code")).rejects.toThrow(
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
    const requestId = await startAuthFlow(oauth, client)
    const code = oauth.approveRequest({ requestId, approval: OWNER_APPROVAL }, testLogger)
    logs.length = 0

    await expect(exchangeAuthorizationCode(oauth, otherClient, code)).rejects.toThrow(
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

  it("saves no token for a client whose registration was deleted before the exchange", async () => {
    const { logs, testLogger, oauth, db, client } = await setupAuditTest()
    const requestId = await startAuthFlow(oauth, client)
    const code = oauth.approveRequest({ requestId, approval: OWNER_APPROVAL }, testLogger)
    db.prepare("DELETE FROM clients WHERE client_id = ?").run(client.client_id)
    logs.length = 0

    await expect(exchangeAuthorizationCode(oauth, client, code)).rejects.toThrow(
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

    await oauth.provider.exchangeRefreshToken(client, "audit-refresh")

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

    await expect(oauth.provider.exchangeRefreshToken(client, "nonexistent")).rejects.toThrow(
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

    await revokeToken(oauth, client, "some-token")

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
    const refreshToken = await issuedRefreshToken(oauth, client)

    await revokeToken(oauth, client, refreshToken)

    const event = logs.find((log) => log.message === "oauth_token_revoked")
    expect(event?.data).toEqual({
      component: "oauth",
      clientId: client.client_id,
      tokenType: "refresh_token",
    })
  })

  it("logs tokenType access_token when a valid access JWT is revoked", async () => {
    const { logs, oauth, client } = await setupAuditTest()
    const { access_token: accessToken } = await issueTokens(oauth, client)

    await revokeToken(oauth, client, accessToken)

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

    await expect(verifyAccessToken(oauth, validJwt)).rejects.toThrow(
      new InvalidTokenError("Token has been revoked"),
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
    const requestId = await startAuthFlow(oauth, client)
    const consentLogger = testLogger.child({
      clientIp: "127.0.0.1",
      requestId,
      clientId: client.client_id,
    })

    oauth.approveRequest({ requestId, approval: OWNER_APPROVAL }, consentLogger)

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
      oauth.approveRequest({ requestId: "nonexistent", approval: OWNER_APPROVAL }, reqLogger)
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

// authorize() expects an Express Response; the mock implements only
// type() and send(). The as-never cast is contained here.
const createMockResponse = () => {
  const state = { html: "" }
  const res = {
    type: () => res,
    send: (body: string) => {
      state.html = body
      return res
    },
  }
  return { response: res as never, getHtml: () => state.html }
}

/** Starts an authorization flow and returns the requestId extracted from
 *  the rendered consent HTML. */
const startAuthFlow = async (
  oauth: OAuthProvider,
  client: OAuthClientInformationFull,
): Promise<string> => {
  const { response, getHtml } = createMockResponse()
  await oauth.provider.authorize(
    client,
    {
      codeChallenge: "test-challenge",
      redirectUri: "https://example.com/cb",
      scopes: ["vault"],
    },
    response,
  )
  const match = REQUEST_ID_PATTERN.exec(getHtml())

  if (!match?.[1]) throw new Error("no request_id in consent HTML")
  return match[1]
}

describe("OAuth authorization code client binding", () => {
  it("leaves a code another client presented redeemable by the client it was issued to", async () => {
    const { testLogger, oauth, db, client } = await setupAuditTest()
    const otherClient = seedClient(db, "other-client")
    const requestId = await startAuthFlow(oauth, client)
    const code = oauth.approveRequest({ requestId, approval: OWNER_APPROVAL }, testLogger)
    await expect(exchangeAuthorizationCode(oauth, otherClient, code)).rejects.toThrow(
      new OAuthError("invalid_grant", "Authorization code expired or invalid"),
    )

    const ownerTokens = await exchangeAuthorizationCode(oauth, client, code)

    expect(await verifyAccessToken(oauth, ownerTokens.access_token)).toEqual({
      token: ownerTokens.access_token,
      clientId: "test-client",
      scopes: ["vault"],
      expiresAt: expect.any(Number),
    })
  })
})

/** A client as the provider loads it from the database, which sets
 *  `client_secret_post` on every registration. */
const loadedClient = (client: OAuthClientInformationFull): OAuthClientInformationFull => {
  return { ...client, token_endpoint_auth_method: "client_secret_post" }
}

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
  const PARAMS_CAP_BYTES = 8192
  const BASE_PARAMS = {
    codeChallenge: "test-challenge",
    redirectUri: "https://example.com/cb",
    scopes: ["vault"],
  }

  /** A `state` that makes the stored parameters exactly `totalBytes` long. */
  const stateForParamsBytes = (totalBytes: number): string => {
    const emptyStateBytes = Buffer.byteLength(JSON.stringify({ ...BASE_PARAMS, state: "" }))
    return "s".repeat(totalBytes - emptyStateBytes)
  }

  it("accepts a consent request whose parameters are exactly 8 KB", async () => {
    const { oauth, client } = await setupAuditTest()
    const { response, getHtml } = createMockResponse()

    await oauth.provider.authorize(
      client,
      { ...BASE_PARAMS, state: stateForParamsBytes(PARAMS_CAP_BYTES) },
      response,
    )

    expect(REQUEST_ID_PATTERN.test(getHtml())).toBe(true)
  })

  it("rejects a consent request whose parameters exceed 8 KB before rendering consent", async () => {
    const { logs, oauth, client } = await setupAuditTest()
    const { response, getHtml } = createMockResponse()

    await expect(
      oauth.provider.authorize(
        client,
        { ...BASE_PARAMS, state: stateForParamsBytes(PARAMS_CAP_BYTES + 1) },
        response,
      ),
    ).rejects.toThrow(
      new OAuthError("invalid_request", "Authorization request parameters are too large"),
    )

    expect(getHtml()).toBe("")
    const authorizeLogs = logs.filter((log) => log.message.startsWith("oauth_authorize"))
    expect(authorizeLogs).toEqual([
      {
        level: "warn",
        message: "oauth_authorize_rejected",
        data: {
          component: "oauth",
          clientId: "test-client",
          reason: "params_too_large",
          paramsBytes: PARAMS_CAP_BYTES + 1,
        },
      },
    ])
  })

  it("holds nothing for a consent request rejected as too large", async () => {
    const { logs, oauth, client } = await setupAuditTest()
    const startedAt = freezeClock()
    await startAuthFlow(oauth, client)
    const { response } = createMockResponse()
    await expect(
      oauth.provider.authorize(
        client,
        { ...BASE_PARAMS, state: stateForParamsBytes(PARAMS_CAP_BYTES + 1) },
        response,
      ),
    ).rejects.toThrow(
      new OAuthError("invalid_request", "Authorization request parameters are too large"),
    )

    // Both requests arrived at startedAt and are expired by now. The next
    // request purges only the valid one, because the rejected one was never held.
    vi.setSystemTime(startedAt + TEN_MINUTES_MS + 1000)
    await startAuthFlow(oauth, client)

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
    const requestId = await startAuthFlow(oauth, client)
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
    const requestId = await startAuthFlow(oauth, client)

    vi.setSystemTime(startedAt + TEN_MINUTES_MS)
    const pending = oauth.getPendingRequest(requestId, testLogger)

    expect(pending?.client).toEqual(loadedClient(client))
    const expiryLogs = logs.filter((log) => log.message === "oauth_request_expired")
    expect(expiryLogs).toEqual([])
  })

  it("expires a consent request older than ten minutes and logs oauth_request_expired", async () => {
    const { logs, testLogger, oauth, client } = await setupAuditTest()
    const startedAt = freezeClock()
    const requestId = await startAuthFlow(oauth, client)

    vi.setSystemTime(startedAt + TEN_MINUTES_MS + 1000)
    const pending = oauth.getPendingRequest(requestId, testLogger)

    expect(pending).toBeUndefined()
    const expiryLogs = logs.filter((log) => log.message === "oauth_request_expired")
    expect(expiryLogs).toEqual([{ level: "info", message: "oauth_request_expired", data: {} }])
    // Expiry deletes the request, so a later approval finds nothing.
    expect(() => oauth.approveRequest({ requestId, approval: OWNER_APPROVAL }, testLogger)).toThrow(
      new Error("No pending request"),
    )
  })

  it("refuses to approve a consent request older than ten minutes", async () => {
    const { logs, testLogger, oauth, client } = await setupAuditTest()
    const startedAt = freezeClock()
    const requestId = await startAuthFlow(oauth, client)

    vi.setSystemTime(startedAt + TEN_MINUTES_MS + 1000)

    expect(() => oauth.approveRequest({ requestId, approval: OWNER_APPROVAL }, testLogger)).toThrow(
      new Error("No pending request"),
    )
    const expiryLogs = logs.filter((log) => log.message === "oauth_request_expired")
    expect(expiryLogs).toEqual([{ level: "info", message: "oauth_request_expired", data: {} }])
  })

  it("purges consent requests older than ten minutes when a new one starts, keeping younger ones", async () => {
    const { logs, testLogger, oauth, client } = await setupAuditTest()
    const startedAt = freezeClock()
    const abandonedRequestId = await startAuthFlow(oauth, client)
    vi.setSystemTime(startedAt + FIVE_MINUTES_MS)
    const liveRequestId = await startAuthFlow(oauth, client)

    vi.setSystemTime(startedAt + TEN_MINUTES_MS + 1000)
    await startAuthFlow(oauth, client)

    const purgeLogs = logs.filter((log) => log.message === "oauth_pending_requests_purged")
    expect(purgeLogs).toEqual([
      {
        level: "info",
        message: "oauth_pending_requests_purged",
        data: { component: "oauth", purgedRequestCount: 1 },
      },
    ])
    expect(oauth.getPendingRequest(liveRequestId, testLogger)?.client).toEqual(loadedClient(client))
    // The purge already removed the abandoned request, so this lookup finds
    // nothing to expire and logs no oauth_request_expired.
    expect(oauth.getPendingRequest(abandonedRequestId, testLogger)).toBeUndefined()
    const expiryLogs = logs.filter((log) => log.message === "oauth_request_expired")
    expect(expiryLogs).toEqual([])
  })

  it("purges nothing when a new consent request starts while the others are ten minutes old or younger", async () => {
    const { logs, testLogger, oauth, client } = await setupAuditTest()
    const startedAt = freezeClock()
    const firstRequestId = await startAuthFlow(oauth, client)

    vi.setSystemTime(startedAt + TEN_MINUTES_MS)
    await startAuthFlow(oauth, client)

    const purgeLogs = logs.filter((log) => log.message === "oauth_pending_requests_purged")
    expect(purgeLogs).toEqual([])
    expect(oauth.getPendingRequest(firstRequestId, testLogger)?.client).toEqual(
      loadedClient(client),
    )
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
    const issued = await issueTokens(oauth, client)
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

    const issued = await issueTokens(oauth, client)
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

    await expect(oauth.provider.verifyAccessToken(foreignAudience)).rejects.toThrow(
      new InvalidTokenError("Token expired or invalid"),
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

    await expect(oauth.provider.verifyAccessToken(foreignIssuer)).rejects.toThrow(
      new InvalidTokenError("Token expired or invalid"),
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

    await revokeToken(oauth, client, foreignAudience)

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
    const originalRefreshToken = await issuedRefreshToken(oauth, client)
    const rotated = await exchangeRefreshToken(oauth, client, originalRefreshToken)

    await expect(exchangeRefreshToken(oauth, client, originalRefreshToken)).rejects.toStrictEqual(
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
    await expect(
      exchangeRefreshToken(oauth, client, refreshTokenOf(rotated)),
    ).rejects.toStrictEqual(new OAuthError("invalid_grant", "Refresh token expired or invalid"))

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
    await expect(oauth.provider.verifyAccessToken(preRevocationToken)).rejects.toStrictEqual(
      new InvalidTokenError("Token has been revoked"),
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
    const originalRefreshToken = await issuedRefreshToken(oauth, client)
    const parentRow = db
      .prepare<[string], { expires_at: number }>(
        "SELECT expires_at FROM refresh_tokens WHERE token = ?",
      )
      .get(refreshTokenKey(originalRefreshToken))

    if (!parentRow) throw new Error("parent row not found")

    await exchangeRefreshToken(oauth, client, originalRefreshToken)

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

    await expect(exchangeRefreshToken(oauth, client, "stale-token")).rejects.toStrictEqual(
      new OAuthError("invalid_grant", "Refresh token expired or invalid"),
    )

    expect(logs.filter((log) => log.message === "oauth_refresh_token_reuse")).toEqual([])
    expect(storedRevokedClients(db)).toEqual([])
    expect(storedRefreshTokenKeys(db)).toEqual([refreshTokenKey("live-token")])
  })

  it("makes a second replay after re-consent a plain miss, not another revocation", async () => {
    const { logs, oauth, db, client } = await setupAuditTest()
    const originalRefreshToken = await issuedRefreshToken(oauth, client)
    await exchangeRefreshToken(oauth, client, originalRefreshToken)
    await expect(exchangeRefreshToken(oauth, client, originalRefreshToken)).rejects.toStrictEqual(
      new OAuthError("invalid_grant", "Refresh token expired or invalid"),
    )
    const revokedAfterReuse = storedRevokedClients(db)

    const reissued = await issueTokens(oauth, client)
    await expect(exchangeRefreshToken(oauth, client, originalRefreshToken)).rejects.toStrictEqual(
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
    const refreshedAfter = await exchangeRefreshToken(oauth, client, refreshTokenOf(reissued))
    expect(typeof refreshedAfter.access_token).toBe("string")
  })

  it("revokes the recorded owner when another client replays its token", async () => {
    const { logs, oauth, db, client } = await setupAuditTest()
    const otherClient = seedClient(db, "other-client")
    const originalRefreshToken = await issuedRefreshToken(oauth, client)
    await exchangeRefreshToken(oauth, client, originalRefreshToken)

    await expect(
      exchangeRefreshToken(oauth, otherClient, originalRefreshToken),
    ).rejects.toStrictEqual(new OAuthError("invalid_grant", "Refresh token expired or invalid"))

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

    const issued = await issueTokens(oauth, client)
    const authInfo = await oauth.provider.verifyAccessToken(issued.access_token)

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
    const authInfo = await oauth.provider.verifyAccessToken(sameSecondToken)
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

    await expect(oauth.provider.verifyAccessToken(preRevocationToken)).rejects.toStrictEqual(
      new InvalidTokenError("Token has been revoked"),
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

    await expect(oauth.provider.verifyAccessToken(preUpgradeToken)).rejects.toStrictEqual(
      new InvalidTokenError("Token has been revoked"),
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
    await issueTokens(oauth, client)

    const consumedRows = db
      .prepare<[], { token: string }>("SELECT token FROM consumed_refresh_tokens")
      .all()
    expect(consumedRows).toEqual([])
  })
})

describe("OAuth resource parameter (RFC 8707)", () => {
  it("caps the rejected resource URL in audit logs", async () => {
    const { logs, oauth, client } = await setupAuditTest()
    const { response, getHtml } = createMockResponse()

    await expect(
      oauth.provider.authorize(
        client,
        {
          codeChallenge: "test-challenge",
          redirectUri: "https://example.com/cb",
          scopes: ["vault"],
          resource: new URL("https://other.example/" + "x".repeat(1_000)),
        },
        response,
      ),
    ).rejects.toStrictEqual(
      new OAuthError("invalid_target", "The resource parameter is not this server"),
    )

    expect(getHtml()).toBe("")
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
    const store = oauth.provider.clientsStore

    if (!store.registerClient) throw new Error("registerClient not implemented")
    const client = await store.registerClient({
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
  const authorizeWithResource = async (
    oauth: OAuthProvider,
    client: OAuthClientInformationFull,
    resource: URL | undefined,
  ): Promise<{ sent: boolean; requestId: string | undefined }> => {
    const { response, getHtml } = createMockResponse()
    await oauth.provider.authorize(
      client,
      {
        codeChallenge: "test-challenge",
        redirectUri: "https://example.com/cb",
        scopes: ["vault"],
        ...(!resource ? {} : { resource }),
      },
      response,
    )
    const consentHtml = getHtml()
    const requestId = REQUEST_ID_PATTERN.exec(consentHtml)?.[1]
    return { sent: consentHtml !== "", requestId }
  }

  it("accepts an authorization request that names this server", async () => {
    const { logs, oauth, client } = await setupAuditTest()

    const { sent, requestId } = await authorizeWithResource(
      oauth,
      client,
      new URL("http://localhost:8000/mcp"),
    )

    expect(sent).toBe(true)
    expect(typeof requestId).toBe("string")
    expect(logs.some((log) => log.message === "oauth_authorize_started")).toBe(true)
  })

  it("accepts a resource that differs only by a trailing slash", async () => {
    const { oauth, client } = await setupAuditTest()

    const { sent } = await authorizeWithResource(
      oauth,
      client,
      new URL("http://localhost:8000/mcp/"),
    )

    expect(sent).toBe(true)
  })

  it("accepts an authorization request that names no resource", async () => {
    const { oauth, client } = await setupAuditTest()

    const { sent } = await authorizeWithResource(oauth, client, undefined)

    expect(sent).toBe(true)
  })

  it("accepts the root discovery document's resource identifier", async () => {
    // The SDK's root /.well-known/oauth-protected-resource advertises the
    // server URL itself; a client that discovers there sends it verbatim.
    const { oauth, client } = await setupAuditTest()

    const { sent } = await authorizeWithResource(oauth, client, new URL("http://localhost:8000/"))

    expect(sent).toBe(true)
  })

  it("rejects a resource on this server's host with any other path", async () => {
    const { oauth, client } = await setupAuditTest()

    await expect(
      authorizeWithResource(oauth, client, new URL("http://localhost:8000/other")),
    ).rejects.toStrictEqual(
      new OAuthError("invalid_target", "The resource parameter is not this server"),
    )
  })

  it("rejects an authorization request for another server with invalid_target before rendering", async () => {
    const { logs, oauth, client } = await setupAuditTest()
    const { response, getHtml } = createMockResponse()

    await expect(
      oauth.provider.authorize(
        client,
        {
          codeChallenge: "test-challenge",
          redirectUri: "https://example.com/cb",
          scopes: ["vault"],
          resource: new URL("https://other.example/mcp"),
        },
        response,
      ),
    ).rejects.toStrictEqual(
      new OAuthError("invalid_target", "The resource parameter is not this server"),
    )
    expect(getHtml()).toBe("")
    const rejected = logs.find((log) => log.message === "oauth_resource_rejected")
    expect(rejected?.data).toEqual({
      component: "oauth",
      clientId: client.client_id,
      resource: "https://other.example/mcp",
    })
  })

  it("rejects a code exchange for another server and leaves the code redeemable", async () => {
    const { oauth, testLogger, client } = await setupAuditTest()
    const requestId = await startAuthFlow(oauth, client)
    const code = oauth.approveRequest({ requestId, approval: OWNER_APPROVAL }, testLogger)

    await expect(
      oauth.provider.exchangeAuthorizationCode(
        client,
        code,
        undefined,
        undefined,
        new URL("https://other.example/mcp"),
      ),
    ).rejects.toStrictEqual(
      new OAuthError("invalid_target", "The resource parameter is not this server"),
    )

    const issued = await oauth.provider.exchangeAuthorizationCode(
      client,
      code,
      undefined,
      undefined,
      new URL("http://localhost:8000/mcp"),
    )
    expect(issued.token_type).toBe("Bearer")
  })

  it("rejects a refresh for another server and leaves the refresh token usable", async () => {
    const { oauth, client } = await setupAuditTest()
    const refreshToken = await issuedRefreshToken(oauth, client)

    await expect(
      oauth.provider.exchangeRefreshToken(
        client,
        refreshToken,
        undefined,
        new URL("https://other.example/mcp"),
      ),
    ).rejects.toStrictEqual(
      new OAuthError("invalid_target", "The resource parameter is not this server"),
    )

    const refreshed = await oauth.provider.exchangeRefreshToken(
      client,
      refreshToken,
      undefined,
      new URL("http://localhost:8000/mcp"),
    )
    expect(refreshed.token_type).toBe("Bearer")
  })
})

describe("OAuth vault scope", () => {
  const GRANT_ROW_VALUE =
    '<div class="value">Everything this server\'s tools can do in your vault</div>'

  /** Starts an authorization flow with the given scopes and returns the
   *  rendered consent HTML plus the request id it carries. */
  const startAuthFlowWithScopes = async (
    oauth: OAuthProvider,
    client: OAuthClientInformationFull,
    scopes: string[] | undefined,
  ): Promise<{ consentHtml: string; requestId: string }> => {
    const { response, getHtml } = createMockResponse()
    await oauth.provider.authorize(
      client,
      {
        codeChallenge: "test-challenge",
        redirectUri: "https://example.com/cb",
        ...(!scopes ? {} : { scopes }),
      },
      response,
    )
    const consentHtml = getHtml()
    const requestId = REQUEST_ID_PATTERN.exec(consentHtml)?.[1]

    if (!requestId) throw new Error("no request_id in consent HTML")
    return { consentHtml, requestId }
  }

  it("grants vault when the request names no scope", async () => {
    const { logs, testLogger, oauth, client } = await setupAuditTest()

    const { consentHtml, requestId } = await startAuthFlowWithScopes(oauth, client, [])

    const started = logs.find((log) => log.message === "oauth_authorize_started")
    expect(started?.data.scopes).toBe("vault")
    expect(consentHtml).toContain(GRANT_ROW_VALUE)

    const code = oauth.approveRequest({ requestId, approval: OWNER_APPROVAL }, testLogger)
    const issued = await oauth.provider.exchangeAuthorizationCode(client, code)
    expect(issued.scope).toBe("vault")
    const verified = await oauth.provider.verifyAccessToken(issued.access_token)
    expect(verified.scopes).toEqual(["vault"])

    if (!issued.refresh_token) throw new Error("no refresh token issued")
    const refreshed = await exchangeRefreshToken(oauth, client, issued.refresh_token)
    expect(refreshed.scope).toBe("vault")
  })

  it("grants vault when the request's scope is blank", async () => {
    const { logs, testLogger, oauth, client } = await setupAuditTest()

    // The SDK turns `scope=` into [""].
    const { consentHtml, requestId } = await startAuthFlowWithScopes(oauth, client, [""])

    const started = logs.find((log) => log.message === "oauth_authorize_started")
    expect(started?.data.scopes).toBe("vault")
    expect(consentHtml).toContain(GRANT_ROW_VALUE)

    const code = oauth.approveRequest({ requestId, approval: OWNER_APPROVAL }, testLogger)
    const issued = await oauth.provider.exchangeAuthorizationCode(client, code)
    expect(issued.scope).toBe("vault")
  })

  it("grants vault when the request names vault", async () => {
    const { logs, testLogger, oauth, client } = await setupAuditTest()

    const { consentHtml, requestId } = await startAuthFlowWithScopes(oauth, client, ["vault"])

    const started = logs.find((log) => log.message === "oauth_authorize_started")
    expect(started?.data.scopes).toBe("vault")
    expect(consentHtml).toContain(GRANT_ROW_VALUE)

    const code = oauth.approveRequest({ requestId, approval: OWNER_APPROVAL }, testLogger)
    const issued = await oauth.provider.exchangeAuthorizationCode(client, code)
    expect(issued.scope).toBe("vault")
  })

  it("grants vault when the request names another scope", async () => {
    const { logs, oauth, testLogger, client } = await setupAuditTest()

    const { requestId } = await startAuthFlowWithScopes(oauth, client, ["read"])

    const started = logs.find((log) => log.message === "oauth_authorize_started")
    expect(started?.data.scopes).toBe("vault")

    const code = oauth.approveRequest({ requestId, approval: OWNER_APPROVAL }, testLogger)
    const issued = await oauth.provider.exchangeAuthorizationCode(client, code)
    expect(issued.scope).toBe("vault")
    const verified = await oauth.provider.verifyAccessToken(issued.access_token)
    expect(verified.scopes).toEqual(["vault"])
  })

  it("leaves the scope a request names off the consent page", async () => {
    const { oauth, client } = await setupAuditTest()

    const { consentHtml } = await startAuthFlowWithScopes(oauth, client, ["admin-zq9"])

    expect(consentHtml).toContain('<div class="value">https://example.com</div>')
    expect(consentHtml).toContain(GRANT_ROW_VALUE)
    expect(consentHtml).not.toContain("admin-zq9")
  })

  it("grants vault when the scopes key is absent from the request", async () => {
    const { logs, testLogger, oauth, client } = await setupAuditTest()

    // When the SDK receives no `scope` parameter at all, params.scopes is undefined.
    const { consentHtml, requestId } = await startAuthFlowWithScopes(oauth, client, undefined)

    const started = logs.find((log) => log.message === "oauth_authorize_started")
    expect(started?.data.scopes).toBe("vault")
    expect(consentHtml).toContain(GRANT_ROW_VALUE)

    const code = oauth.approveRequest({ requestId, approval: OWNER_APPROVAL }, testLogger)
    const issued = await oauth.provider.exchangeAuthorizationCode(client, code)
    expect(issued.scope).toBe("vault")
  })
})

describe("OAuth refresh token storage keyed by the auth token", () => {
  const createKeyedStorageTest = async (): Promise<{
    dbPath: string
    oauth: OAuthProvider
    db: Database.Database
    client: OAuthClientInformationFull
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

    const refreshToken = await issuedRefreshToken(oauth, client)

    expect(storedRefreshTokenKeys(db)).toEqual([refreshTokenKey(refreshToken)])
  })

  it("rejects a refresh token issued under a different auth token and leaves its row in place", async () => {
    const { dbPath, oauth, db, client } = await createKeyedStorageTest()
    const firstToken = await issuedRefreshToken(oauth, client)
    const secondToken = await issuedRefreshToken(oauth, client)
    const rotated = createOAuthProvider({
      ...TEST_URLS,
      memberSecrets: [],
      authToken: OTHER_AUTH_TOKEN,
      dbPath,
      logger,
    })

    await expect(exchangeRefreshToken(rotated, client, firstToken)).rejects.toThrow(
      new OAuthError("invalid_grant", "Refresh token expired or invalid"),
    )

    expect(storedRefreshTokenKeys(db)).toEqual(
      [refreshTokenKey(firstToken), refreshTokenKey(secondToken)].toSorted(),
    )
    const tokens = await exchangeRefreshToken(oauth, client, secondToken)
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

    const issued = await issuedRefreshToken(oauth, client)

    expect(storedRefreshTokenKeys(db)).toEqual(
      [refreshTokenKey("live-token"), refreshTokenKey(issued)].toSorted(),
    )
  })

  it("revoking a refresh token removes its row without recording it in revoked_tokens", async () => {
    const { oauth, db, client } = await createKeyedStorageTest()
    const refreshToken = await issuedRefreshToken(oauth, client)

    await revokeToken(oauth, client, refreshToken)

    expect(storedRefreshTokenKeys(db)).toEqual([])
    expect(storedRevokedTokens(db)).toEqual([])
    await expect(exchangeRefreshToken(oauth, client, refreshToken)).rejects.toThrow(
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
    const { access_token: accessToken } = await issueTokens(oauth, client)

    await revokeToken(oauth, client, accessToken)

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
    const { access_token: accessToken } = await issueTokens(oauth, client)

    await revokeToken(oauth, client, accessToken)

    expect(storedRevokedTokens(db)).toEqual([accessToken])
    await expect(oauth.provider.verifyAccessToken(accessToken)).rejects.toThrow(
      new InvalidTokenError("Token has been revoked"),
    )
  })

  it("rejects a refresh token presented by a client other than the one it was issued to and leaves its row in place", async () => {
    const { oauth, db, client } = await createKeyedStorageTest()
    const refreshToken = await issuedRefreshToken(oauth, client)
    const otherClient: OAuthClientInformationFull = {
      ...client,
      client_id: "other-client",
    }

    await expect(exchangeRefreshToken(oauth, otherClient, refreshToken)).rejects.toThrow(
      new OAuthError("invalid_grant", "Refresh token expired or invalid"),
    )

    expect(storedRefreshTokenKeys(db)).toEqual([refreshTokenKey(refreshToken)])
    const tokens = await exchangeRefreshToken(oauth, client, refreshToken)
    expect(tokens.scope).toBe("vault")
  })

  it("rejects a refresh that requests a scope outside the granted scope", async () => {
    const { oauth, client } = await createKeyedStorageTest()
    const refreshToken = await issuedRefreshToken(oauth, client)

    await expect(
      oauth.provider.exchangeRefreshToken(client, refreshToken, ["vault", "admin"]),
    ).rejects.toThrow(new OAuthError("invalid_scope", "Requested scope exceeds the granted scope"))
  })

  it("consumes the token on scope widening but does not trigger reuse detection on retry", async () => {
    const { oauth, db, client } = await createKeyedStorageTest()
    const refreshToken = await issuedRefreshToken(oauth, client)

    await expect(
      oauth.provider.exchangeRefreshToken(client, refreshToken, ["vault", "admin"]),
    ).rejects.toThrow(new OAuthError("invalid_scope", "Requested scope exceeds the granted scope"))

    // Token is burned — retry is a plain miss, not a reuse signal
    expect(storedRefreshTokenKeys(db)).toEqual([])
    await expect(exchangeRefreshToken(oauth, client, refreshToken)).rejects.toStrictEqual(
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

    const tokens = await exchangeRefreshToken(oauth, client, "two-scope-token")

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

    const tokens = await oauth.provider.exchangeRefreshToken(client, "two-scope-token", ["vault"])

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
    const narrowed = await oauth.provider.exchangeRefreshToken(client, "two-scope-token", ["vault"])

    if (!narrowed.refresh_token) throw new Error("no refresh token issued")

    const tokens = await exchangeRefreshToken(oauth, client, narrowed.refresh_token)

    expect(tokens.scope).toBe("vault")
  })

  it("issues the stored scope when a refresh sends a blank scope", async () => {
    const { oauth, client } = await createKeyedStorageTest()
    const refreshToken = await issuedRefreshToken(oauth, client)

    const tokens = await oauth.provider.exchangeRefreshToken(client, refreshToken, [""])

    expect(tokens.scope).toBe("vault")
  })

  it("revoking an unknown string records nothing", async () => {
    const { oauth, db, client } = await createKeyedStorageTest()

    await revokeToken(oauth, client, "not-a-token")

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
    const refreshToken = await issuedRefreshToken(oauth, client)
    logs.length = 0

    await expect(
      oauth.provider.exchangeRefreshToken(client, refreshToken, ["vault", "admin"]),
    ).rejects.toThrow(new OAuthError("invalid_scope", "Requested scope exceeds the granted scope"))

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
    const signingIn = await registerClient(oauth, {
      client_name: "signing-in",
      redirect_uris: ["https://example.com/cb"],
    })
    const bystander = await registerClient(oauth, {
      client_name: "bystander",
      redirect_uris: ["https://example.com/cb"],
    })

    await issueTokens(oauth, signingIn)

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
    const { clientsStore } = oauth.provider

    if (!clientsStore.registerClient) {
      throw new Error("registerClient not implemented")
    }

    const registered = await clientsStore.registerClient({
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

    const registration = registerClient(oauth, {
      redirect_uris: ["https://example.com/cb"],
      jwks: nestedArrays(1000),
    })

    await expect(registration).rejects.toThrow(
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

    const registered = await registerClient(oauth, {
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
  const registered = await registerClient(oauth, {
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

    const registered = await registerClient(oauth, {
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

    const registration = registerClient(oauth, {
      client_name: clientName,
      redirect_uris: [SIZE_TEST_REDIRECT_URI],
    })

    await expect(registration).rejects.toThrow(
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
    client: OAuthClientInformationFull
    approval: ConsentApproval
  }

  /** Runs consent with the given approval, then the code exchange. */
  const signInForTokens = async ({
    oauth,
    client,
    approval,
  }: SignInParams): Promise<OAuthTokens> => {
    const requestId = await startAuthFlow(oauth, client)
    const code = oauth.approveRequest({ requestId, approval }, logger)
    return exchangeAuthorizationCode(oauth, client, code)
  }

  /** Signs in as signInForTokens does and returns the refresh token. */
  const signIn = async (params: SignInParams): Promise<string> => {
    const tokens = await signInForTokens(params)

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

  const aliceMemberApproval: ConsentApproval = { kind: "member", memberSecret: ALICE }
  const bobMemberApproval: ConsentApproval = { kind: "member", memberSecret: BOB }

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

    await signIn({ oauth, client, approval: aliceMemberApproval })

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
    await signIn({ oauth, client, approval: aliceMemberApproval })
    expect(storedApprovals(db)).toEqual([
      {
        client_id: "test-client",
        approved_by: "alice",
        approved_key: memberApprovalKey(ALICE.secret),
      },
    ])

    await signIn({ oauth, client, approval: OWNER_APPROVAL })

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

    await expect(signIn({ oauth, client, approval: aliceMemberApproval })).rejects.toThrow(
      new Database.SqliteError("approval blocked", "SQLITE_CONSTRAINT_TRIGGER"),
    )
    expect(storedRefreshTokenKeys(db)).toEqual([])
  })

  it("records a name only when the client redeems the approved code", async () => {
    const dbPath = await createOAuthDbPath()
    const oauth = bootProvider({ dbPath, memberSecrets: [ALICE, BOB] })
    const db = openDb(dbPath)
    const client = seedClient(db)
    await signIn({ oauth, client, approval: aliceMemberApproval })

    // Bob approves a consent for Alice's client, but the code goes to her
    // client's callback, which never redeems it.
    const requestId = await startAuthFlow(oauth, client)
    oauth.approveRequest({ requestId, approval: bobMemberApproval }, logger)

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
    const aliceRefreshToken = await signIn({ oauth, client, approval: aliceMemberApproval })
    const aliceAccessToken = accessTokenMintedBeforeBoot("test-client")

    const bobTokens = await signInForTokens({ oauth, client, approval: bobMemberApproval })

    if (!bobTokens.refresh_token) throw new Error("no refresh token issued")
    expect(storedRefreshTokenKeys(db)).toEqual([refreshTokenKey(bobTokens.refresh_token)])
    await expect(exchangeRefreshToken(oauth, client, aliceRefreshToken)).rejects.toStrictEqual(
      new OAuthError("invalid_grant", "Refresh token expired or invalid"),
    )
    await expect(verifyAccessToken(oauth, aliceAccessToken)).rejects.toStrictEqual(
      new InvalidTokenError("Token has been revoked"),
    )
    expect(await verifyAccessToken(oauth, bobTokens.access_token)).toEqual({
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
    await signIn({ oauth, client, approval: aliceMemberApproval })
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

    const bobTokens = await signInForTokens({ oauth, client, approval: bobMemberApproval })

    expect(await verifyAccessToken(oauth, bobTokens.access_token)).toEqual({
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
    await signIn({ oauth: firstBoot, client, approval: aliceMemberApproval })
    bootProvider({ dbPath, memberSecrets: [] })
    const logs: LogCall[] = []
    const thirdBoot = bootProvider({
      dbPath,
      memberSecrets: [ALICE],
      logger: recordingLogger(logs),
    })

    const refreshToken = await signIn({ oauth: thirdBoot, client, approval: aliceMemberApproval })

    expect(storedRefreshTokenKeys(db)).toEqual([refreshTokenKey(refreshToken)])
    expect(logs.filter((log) => log.message === "oauth_earlier_approval_revoked")).toEqual([])
  })

  it("revokes a client's earlier grant when a member approves a client MCP_AUTH_TOKEN approved", async () => {
    const dbPath = await createOAuthDbPath()
    const oauth = bootProvider({ dbPath, memberSecrets: [ALICE] })
    const db = openDb(dbPath)
    const client = seedClient(db)
    await signIn({ oauth, client, approval: OWNER_APPROVAL })
    const ownerAccessToken = accessTokenMintedBeforeBoot("test-client")

    const aliceRefreshToken = await signIn({ oauth, client, approval: aliceMemberApproval })

    expect(storedRefreshTokenKeys(db)).toEqual([refreshTokenKey(aliceRefreshToken)])
    await expect(verifyAccessToken(oauth, ownerAccessToken)).rejects.toStrictEqual(
      new InvalidTokenError("Token has been revoked"),
    )
  })

  it("revokes a client's earlier member grant when MCP_AUTH_TOKEN approves it", async () => {
    const dbPath = await createOAuthDbPath()
    const oauth = bootProvider({ dbPath, memberSecrets: [ALICE] })
    const db = openDb(dbPath)
    const client = seedClient(db)
    const aliceRefreshToken = await signIn({ oauth, client, approval: aliceMemberApproval })
    const aliceAccessToken = accessTokenMintedBeforeBoot("test-client")

    const ownerRefreshToken = await signIn({ oauth, client, approval: OWNER_APPROVAL })

    expect(storedRefreshTokenKeys(db)).toEqual([refreshTokenKey(ownerRefreshToken)])
    await expect(exchangeRefreshToken(oauth, client, aliceRefreshToken)).rejects.toStrictEqual(
      new OAuthError("invalid_grant", "Refresh token expired or invalid"),
    )
    await expect(verifyAccessToken(oauth, aliceAccessToken)).rejects.toStrictEqual(
      new InvalidTokenError("Token has been revoked"),
    )
  })

  it("keeps a client's earlier grant when MCP_AUTH_TOKEN approves it again", async () => {
    const dbPath = await createOAuthDbPath()
    const logs: LogCall[] = []
    const oauth = bootProvider({ dbPath, memberSecrets: [ALICE], logger: recordingLogger(logs) })
    const db = openDb(dbPath)
    const client = seedClient(db)
    const firstRefreshToken = await signIn({ oauth, client, approval: OWNER_APPROVAL })

    const secondRefreshToken = await signIn({ oauth, client, approval: OWNER_APPROVAL })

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
    const firstRefreshToken = await signIn({ oauth, client, approval: aliceMemberApproval })

    const secondRefreshToken = await signIn({ oauth, client, approval: aliceMemberApproval })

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

    const refreshToken = await signIn({
      oauth,
      client: seedClient(db),
      approval: aliceMemberApproval,
    })

    expect(storedRefreshTokenKeys(db)).toEqual([refreshTokenKey(refreshToken)])
    expect(storedRevokedClients(db)).toEqual([])
    expect(logs.filter((log) => log.message === "oauth_earlier_approval_revoked")).toEqual([])
  })

  it("resolves the member's name for a client a member approved and none for any other", async () => {
    const dbPath = await createOAuthDbPath()
    const oauth = bootProvider({ dbPath, memberSecrets: [ALICE] })
    const db = openDb(dbPath)
    await signIn({ oauth, client: seedClient(db, "alice-client"), approval: aliceMemberApproval })
    await signIn({ oauth, client: seedClient(db, "owner-client"), approval: OWNER_APPROVAL })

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
      alice: await signIn({
        oauth: firstBoot,
        client: seedClient(db, "alice-client"),
        approval: aliceMemberApproval,
      }),
      bob: await signIn({
        oauth: firstBoot,
        client: seedClient(db, "bob-client"),
        approval: bobMemberApproval,
      }),
      owner: await signIn({
        oauth: firstBoot,
        client: seedClient(db, "owner-client"),
        approval: OWNER_APPROVAL,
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
    await expect(verifyAccessToken(secondBoot, accessTokens.alice)).rejects.toStrictEqual(
      new InvalidTokenError("Token has been revoked"),
    )
    const keptClientIds = await Promise.all([
      verifyAccessToken(secondBoot, accessTokens.bob),
      verifyAccessToken(secondBoot, accessTokens.owner),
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
    await signIn({
      oauth: firstBoot,
      client: seedClient(db, "alice-desktop"),
      approval: aliceMemberApproval,
    })
    await signIn({
      oauth: firstBoot,
      client: seedClient(db, "alice-phone"),
      approval: aliceMemberApproval,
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

  it("shows the same consent page, which needs no sign-in, whether or not member secrets are listed", async () => {
    /** The page one provider renders for a fresh request, with its random
     *  request id masked so two renders compare whole. */
    const renderConsentPage = async (
      memberSecrets: ReadonlyArray<typeof ALICE>,
    ): Promise<string> => {
      const dbPath = await createOAuthDbPath()
      const oauth = bootProvider({ dbPath, memberSecrets })
      const client = seedClient(openDb(dbPath))
      const { response, getHtml } = createMockResponse()

      await oauth.provider.authorize(
        client,
        { codeChallenge: "test-challenge", redirectUri: "https://example.com/cb", scopes: [] },
        response,
      )
      return getHtml().replace(/name="request_id" value="[^"]+"/, 'name="request_id" value=""')
    }

    const pageWithoutMemberSecrets = await renderConsentPage([])
    const pageWithMemberSecret = await renderConsentPage([ALICE])

    expect(pageWithoutMemberSecrets).toContain('name="request_id" value=""')
    expect(pageWithMemberSecret).toBe(pageWithoutMemberSecrets)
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
