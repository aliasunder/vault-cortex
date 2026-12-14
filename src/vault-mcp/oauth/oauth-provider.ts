/**
 * OAuth 2.1 provider for vault-cortex: the life of a sign-in, from the request a
 * person approves to the last token issued for it.
 *
 * Two words are used throughout:
 * - An app is what a person connects. The request handlers check how it
 *   introduced itself, and pass on its ID, name and publisher. OAuth calls it a
 *   client, so log lines give its ID as `clientId`.
 * - A sign-in is one person's approval of one app. Its ID owns the refresh tokens
 *   and is the `sub` of the access tokens. A token from an earlier version names
 *   the app's registration instead (findTokenOwner in db/sign-ins-store.ts).
 *
 * What it covers:
 * - App registrations, which it passes through to db/registrations-store.ts
 * - Pending consent requests and the codes an approval issues, in memory
 * - Authorization code flow with PKCE
 * - JWT access tokens (HS256, verifiable by Lambda + Express)
 * - Refresh tokens in SQLite (survive restarts), stored keyed by an HMAC under
 *   MCP_AUTH_TOKEN, so rotating the token ends every sign-in and the DB holds no
 *   usable token
 * - Sign-ins approved with a member secret, which end at boot once
 *   MEMBER_SECRETS no longer lists that secret
 * - Backward-compatible static token verification (MCP_AUTH_TOKEN)
 */

import Database from "better-sqlite3"
import { createHash, createHmac, randomUUID, randomBytes } from "node:crypto"
import { DateTime } from "luxon"
// SdkOAuthError is for the bearer check on /mcp (see verifyAccessToken). Every
// sign-in endpoint refuses with the project's own OAuthError.
import { OAuthError as SdkOAuthError, OAuthErrorCode } from "@modelcontextprotocol/server"
import type { AuthInfo, OAuthClientMetadata, OAuthTokens } from "@modelcontextprotocol/server"
import { canonicalResourceUri, safeEqual, tokenBindingForServer } from "../../auth.js"
import { signJwt, verifyJwt, type JwtPayload } from "../../jwt.js"
import type { RegisteredClient } from "./client-kinds.js"
import { prepareClientsTable } from "./db/clients-table.js"
import { createRegistrationsStore } from "./db/registrations-store.js"
import { createSignInsStore, type MemberApproval } from "./db/sign-ins-store.js"
import { OAuthError } from "./utils/oauth-error.js"
import type { Logger } from "../../logger.js"
import type { MemberSecret } from "../config.js"

// 6 hours
const ACCESS_TOKEN_TTL_S = 6 * 60 * 60
// 60 days. Sliding (inactivity) expiry — each use rotates the token
// AND resets the countdown, so a daily user never sees it and a
// dormant client re-auths after 60 days. Bounds the blast radius of
// a leaked refresh token without inconveniencing active sessions.
const REFRESH_TOKEN_TTL_S = 60 * 24 * 60 * 60
// 10 minutes — OAuth spec recommends short auth code lifetimes.
const AUTH_CODE_TTL_S = 10 * 60
// 10 minutes for the user to approve a consent request before it expires.
const PENDING_REQUEST_TTL_S = 10 * 60
// Caps the JSON size of what a consent request keeps: its parameters and its
// app's ID, name and publisher. Real clients send under 2 KB, and a JWT used as
// `state` can reach about 4 KB. Without the cap, anyone could make a held
// request keep up to 100 KB, the default body limit of the express.urlencoded
// parsers on /authorize.
const MAX_PENDING_REQUEST_BYTES = 8 * 1024
// An unknown code, an expired one and one issued to another client all get this
// message, so a client learns nothing about a code that is not its own.
const INVALID_AUTH_CODE_MESSAGE = "Authorization code expired or invalid"
// A consumed refresh token shown again gets the same message as an unknown one,
// because a different one would tell an attacker the replay was noticed.
const INVALID_REFRESH_TOKEN_MESSAGE = "Refresh token expired or invalid"
// The server has only this scope. Every new sign-in is granted it (see
// startAuthorization), the static token carries it (see verifyAccessToken), and the
// metadata advertises it as scopes_supported.
export const VAULT_SCOPE = "vault" as const

/** The app a person is asked to approve. */
export type SignInApp = {
  /** The ID the app registered with, or its metadata document's address. */
  id: string
  name: string | undefined
  /** The host of the app's metadata document, for an app that has one. */
  publishedBy: string | undefined
}

/** What a sign-in request that passed /authorize's checks asks for. */
type SignInRequest = {
  redirectUri: string
  codeChallenge: string
  state: string | undefined
  resource: URL | undefined
}

/** What the server keeps of a request. `resource` is checked when the request
 *  arrives and is not needed again. */
type HeldSignInRequest = Omit<SignInRequest, "resource"> & { scopes: string[] }

type PendingAuthRequest = {
  app: SignInApp
  params: HeldSignInRequest
  expiresAt: DateTime
}

const isSameApproval = (earlierApproval: MemberApproval, approval: MemberApproval): boolean => {
  return (
    earlierApproval.name === approval.name &&
    earlierApproval.secretFingerprint === approval.secretFingerprint
  )
}

type StoredAuthCode = {
  app: SignInApp
  params: HeldSignInRequest
  expiresAt: DateTime
  /** Who approved the consent, stored only when the app redeems this code. Null
   *  for MCP_AUTH_TOKEN. */
  approval: MemberApproval | null
}

/** What a consent submission's token did: approved the request, or matched
 *  neither MCP_AUTH_TOKEN nor a member secret. */
type ConsentOutcome = { status: "approved"; code: string } | { status: "wrong_token" }

type ConsentTokenMatch =
  | {
      status: "matched"
      /** Null for MCP_AUTH_TOKEN. */
      approval: MemberApproval | null
    }
  | { status: "wrong_token" }

type OAuthProviderOptions = {
  authToken: string
  memberSecrets: ReadonlyArray<MemberSecret>
  dbPath: string
  /** The deployment's public URL. Its issuer and MCP resource URI are
   *  stamped on every access token as `iss` and `aud`, and a client's
   *  `resource` param is compared against the latter. */
  serverUrl: URL
  logger: Logger
}

// Every stored refresh-token key starts with this prefix. Raw tokens
// are bare hex, so the prefix is what tells a keyed row from one written
// by a version that stored tokens in plaintext — including rows written
// after a rollback to such a version.
const REFRESH_TOKEN_KEY_PREFIX = "hmac-sha256:"
// Prepended to the token before hashing. JWTs are signed with HMAC-SHA256
// under the same key (see jwt.ts), and the label keeps the two uses apart:
// no refresh-token storage key is ever computed over a JWT's signing input.
const REFRESH_TOKEN_KEY_LABEL = "refresh-token:"
// Prepended to a member secret before hashing, for the same reason:
// a fingerprint never equals a refresh-token key or a JWT signature.
const MEMBER_SECRET_FINGERPRINT_LABEL = "member-secret:"

/** Migration for DBs created before sliding expiry: add expires_at
 *  with DEFAULT 0 so any pre-migration row is treated as expired on
 *  first read. Accepted trade-off — a one-time forced re-auth for any
 *  currently-active session — and it keeps the new column NOT NULL
 *  without an arbitrary backfill timestamp. */
const addRefreshTokenExpiryColumn = (db: Database.Database): void => {
  const hasExpiresAt = db
    .prepare("SELECT 1 FROM pragma_table_info('refresh_tokens') WHERE name = 'expires_at'")
    .get()

  if (hasExpiresAt) return
  db.exec("ALTER TABLE refresh_tokens ADD COLUMN expires_at INTEGER NOT NULL DEFAULT 0")
}

const initDb = (dbPath: string, logger: Logger): Database.Database => {
  const db = new Database(dbPath)
  db.pragma("journal_mode = WAL") // concurrent reads during writes
  db.exec(`
    CREATE TABLE IF NOT EXISTS refresh_tokens (
      token TEXT PRIMARY KEY,
      client_id TEXT NOT NULL,
      scopes TEXT NOT NULL,
      expires_at INTEGER NOT NULL
    );
    CREATE TABLE IF NOT EXISTS revoked_tokens (
      token TEXT PRIMARY KEY,
      revoked_at INTEGER NOT NULL
    );
    CREATE TABLE IF NOT EXISTS consumed_refresh_tokens (
      token TEXT PRIMARY KEY,
      client_id TEXT NOT NULL,
      expires_at INTEGER NOT NULL
    );
    CREATE TABLE IF NOT EXISTS revoked_clients (
      client_id TEXT PRIMARY KEY,
      revoked_at INTEGER NOT NULL
    );
  `)

  addRefreshTokenExpiryColumn(db)
  prepareClientsTable(db, logger)

  // Rows whose key lacks the prefix hold raw tokens written by a version
  // that stored them in plaintext; the keyed lookup can never match them,
  // so clear them on every boot. Each affected client re-authorizes once
  // through the consent page.
  const { changes: clearedPlaintextTokenCount } = db
    .prepare("DELETE FROM refresh_tokens WHERE token NOT LIKE ?")
    .run(`${REFRESH_TOKEN_KEY_PREFIX}%`)

  if (clearedPlaintextTokenCount > 0) {
    logger.info("oauth_refresh_tokens_cleared", {
      reason: "plaintext_rows",
      rows: clearedPlaintextTokenCount,
    })
  }
  return db
}

/** Whether a PKCE verifier hashes to the challenge the sign-in started with.
 *  https://www.rfc-editor.org/rfc/rfc7636#section-4.6 */
const verifierMatchesChallenge = (pkce: {
  codeVerifier: string
  codeChallenge: string
}): boolean => {
  const verifierHash = createHash("sha256").update(pkce.codeVerifier).digest("base64url")
  return safeEqual(verifierHash, pkce.codeChallenge)
}

export type OAuthProvider = {
  getClient: (clientId: string) => RegisteredClient | undefined
  registerClient: (metadata: OAuthClientMetadata) => RegisteredClient
  /** Holds a sign-in request until its consent page is answered, and returns
   *  the ID the page submits. */
  startAuthorization: (params: { app: SignInApp; request: SignInRequest }) => string
  getPendingRequest: (requestId: string, logger: Logger) => PendingAuthRequest | undefined
  approveRequest: (
    params: { requestId: string; submittedToken: string },
    logger: Logger,
  ) => ConsentOutcome
  denyRequest: (requestId: string) => void
  exchangeAuthorizationCode: (params: {
    appId: string
    code: string
    codeVerifier: string
    resource: URL | undefined
  }) => OAuthTokens
  exchangeRefreshToken: (params: {
    appId: string
    refreshToken: string
    scopes: ReadonlyArray<string> | undefined
    resource: URL | undefined
  }) => OAuthTokens
  revokeToken: (params: { appId: string; token: string }) => void
  /** Reads the bearer token of an MCP request. Its `clientId` is the sign-in's
   *  ID, or "static" for MCP_AUTH_TOKEN. */
  verifyAccessToken: (token: string) => Promise<AuthInfo>
  /** The name of the member who approved a sign-in, or undefined when
   *  MCP_AUTH_TOKEN approved it or is itself the bearer token. */
  resolveApprovedBy: (signInId: string) => string | undefined
}

export const createOAuthProvider = ({
  authToken,
  memberSecrets,
  dbPath,
  serverUrl,
  logger,
}: OAuthProviderOptions): OAuthProvider => {
  const oauthLogger = logger.child({ component: "oauth" })
  const db = initDb(dbPath, oauthLogger)
  const registrations = createRegistrationsStore(db, oauthLogger)
  const signIns = createSignInsStore(db)
  const pendingRequests = new Map<string, PendingAuthRequest>()

  // Only a consent approved with MCP_AUTH_TOKEN or a member secret
  // adds a code, so this Map grows only with unredeemed sign-ins by people
  // holding one of them. Unlike pendingRequests, it needs no purge of
  // expired entries.
  const authCodes = new Map<string, StoredAuthCode>()
  const { issuer, audience } = tokenBindingForServer(serverUrl)

  // The root discovery document (rootResource in discovery-routes.ts) advertises
  // the server URL itself, so a client that discovers there sends that as its
  // `resource`. It is kept here in canonical form, without the trailing slash.
  const rootResourceUri = canonicalResourceUri(serverUrl)

  /** RFC 8707: a `resource` the client names must be this server — either
   *  identifier the server advertises, the MCP endpoint or the root. An
   *  absent `resource` is accepted — clients that predate the parameter
   *  still connect, and the token is bound to this server regardless.
   *  https://www.rfc-editor.org/rfc/rfc8707#section-2 */
  const assertResourceIsThisServer = (resource: URL | undefined, appId: string): void => {
    if (!resource) return
    const requestedResource = canonicalResourceUri(resource)

    // tokenBindingForServer builds audience with canonicalResourceUri too,
    // so both identifiers compare in canonical form.
    if (requestedResource === audience) return
    if (requestedResource === rootResourceUri) return
    oauthLogger.warn("oauth_resource_rejected", {
      clientId: appId,
      resource: resource.href,
    })
    throw new OAuthError("invalid_target", "The resource parameter is not this server")
  }

  const verifyAccessJwt = (token: string): JwtPayload | null => {
    return verifyJwt({
      token,
      secret: authToken,
      expectedIssuer: issuer,
      expectedAudience: audience,
    })
  }

  /** Storage key for a refresh token: an HMAC of the token under the
   *  auth token. Rows are only reachable under the secret that wrote
   *  them, so rotating MCP_AUTH_TOKEN ends every sign-in, and a copied
   *  DB holds no token a client could present. */
  const refreshTokenStorageKey = (token: string): string => {
    const digest = createHmac("sha256", authToken)
      .update(REFRESH_TOKEN_KEY_LABEL + token)
      .digest("hex")
    return REFRESH_TOKEN_KEY_PREFIX + digest
  }

  /** What a sign-in's row stores for an approval with a member secret. The secret
   *  is kept as an HMAC under the auth token, so the database never holds it,
   *  and rotating MCP_AUTH_TOKEN changes every fingerprint, so the next start
   *  ends every sign-in a member approved. */
  const memberSecretToMemberApproval = ({ name, secret }: MemberSecret): MemberApproval => {
    const digest = createHmac("sha256", authToken)
      .update(MEMBER_SECRET_FINGERPRINT_LABEL + secret)
      .digest("hex")
    return { name, secretFingerprint: digest }
  }

  // In every table below, client_id is the ID of a sign-in: the one that owns the
  // token, or in revoked_clients the one that ended, whose cutoff is revoked_at.
  const insertRefreshTokenStmt = db.prepare<
    [{ storageKey: string; signInId: string; scopes: string; expiresAt: number }]
  >(
    "INSERT INTO refresh_tokens (token, client_id, scopes, expires_at) VALUES (@storageKey, @signInId, @scopes, @expiresAt)",
  )
  const deleteExpiredRefreshTokensStmt = db.prepare<[number]>(
    "DELETE FROM refresh_tokens WHERE expires_at < ?",
  )
  const selectRefreshTokenStmt = db.prepare<
    [string],
    { client_id: string; scopes: string; expires_at: number }
  >("SELECT client_id, scopes, expires_at FROM refresh_tokens WHERE token = ?")
  const deleteRefreshTokenStmt = db.prepare<[string]>("DELETE FROM refresh_tokens WHERE token = ?")
  const insertRevokedTokenStmt = db.prepare<[string, number]>(
    "INSERT OR IGNORE INTO revoked_tokens (token, revoked_at) VALUES (?, ?)",
  )
  const selectRevokedTokenStmt = db.prepare<[string]>(
    "SELECT 1 FROM revoked_tokens WHERE token = ?",
  )
  const deleteExpiredRevokedTokensStmt = db.prepare<[number]>(
    "DELETE FROM revoked_tokens WHERE revoked_at < ?",
  )
  const insertConsumedRefreshTokenStmt = db.prepare<
    [{ storageKey: string; signInId: string; expiresAt: number }]
  >(
    "INSERT OR IGNORE INTO consumed_refresh_tokens (token, client_id, expires_at) VALUES (@storageKey, @signInId, @expiresAt)",
  )

  // The expires_at bound makes an expired replay a plain invalid_grant no
  // matter when the purge last ran — past the token's own expiry no
  // legitimate holder exists, so there is no sign-in left to protect.
  const selectConsumedRefreshTokenStmt = db.prepare<[string, number], { client_id: string }>(
    "SELECT client_id FROM consumed_refresh_tokens WHERE token = ? AND expires_at >= ?",
  )
  const deleteExpiredConsumedTokensStmt = db.prepare<[number]>(
    "DELETE FROM consumed_refresh_tokens WHERE expires_at < ?",
  )
  const deleteConsumedRefreshTokenStmt = db.prepare<[string]>(
    "DELETE FROM consumed_refresh_tokens WHERE token = ?",
  )
  const deleteSignInRefreshTokensStmt = db.prepare<[string]>(
    "DELETE FROM refresh_tokens WHERE client_id = ?",
  )
  const deleteSignInConsumedTokensStmt = db.prepare<[string]>(
    "DELETE FROM consumed_refresh_tokens WHERE client_id = ?",
  )
  const insertCutoffStmt = db.prepare<[string, number]>(
    "INSERT OR REPLACE INTO revoked_clients (client_id, revoked_at) VALUES (?, ?)",
  )
  const selectCutoffStmt = db.prepare<[string], { revoked_at: number }>(
    "SELECT revoked_at FROM revoked_clients WHERE client_id = ?",
  )
  const deleteExpiredCutoffsStmt = db.prepare<[number]>(
    "DELETE FROM revoked_clients WHERE revoked_at < ?",
  )

  /** - A revoked access JWT outlives its revocation by at most its own
   *    lifetime, so rows older than that can never be presented again.
   *  - The same bound holds for an ended sign-in's cutoff: every token minted
   *    before it has expired by then.
   *  - Runs at boot and before each new revocation, the only times these
   *    tables grow, so no timer is needed. */
  const purgeExpiredRevocations = (): void => {
    const revocationCutoff = DateTime.now().toUnixInteger() - ACCESS_TOKEN_TTL_S
    const { changes: purgedTokenCount } = deleteExpiredRevokedTokensStmt.run(revocationCutoff)

    if (purgedTokenCount > 0) {
      oauthLogger.info("oauth_revoked_tokens_purged", {
        purgedTokenCount,
        maxAgeSeconds: ACCESS_TOKEN_TTL_S,
      })
    }
    const { changes: purgedClientCount } = deleteExpiredCutoffsStmt.run(revocationCutoff)

    if (purgedClientCount > 0) {
      oauthLogger.info("oauth_revoked_clients_purged", {
        purgedClientCount,
        maxAgeSeconds: ACCESS_TOKEN_TTL_S,
      })
    }
  }

  /** Ends a sign-in: deletes its refresh tokens, the consumed ones included, and
   *  sets a cutoff that refuses every access token issued for it.
   *  - One transaction, because a partial write would leave the refresh tokens
   *    deleted and the access tokens still valid.
   *  - A token records only the second it was minted in, so the cutoff is the
   *    next second. No later token meets it: an ended sign-in gets no more, and
   *    signing in again makes a new one.
   *  - The row stays, so its approval is cleared. A start after its member is
   *    removed would otherwise end the sign-in again. */
  const endSignIn = db.transaction((signInId: string): void => {
    deleteSignInRefreshTokensStmt.run(signInId)
    deleteSignInConsumedTokensStmt.run(signInId)
    insertCutoffStmt.run(signInId, DateTime.now().toUnixInteger() + 1)
    signIns.clearApproval(signInId)
  })

  /** Ends every sign-in approved with a member secret MEMBER_SECRETS no longer
   *  lists: a removed name, or a name whose secret changed. Runs once per boot,
   *  before any route is mounted. */
  const endSignInsOfUnlistedMemberSecrets = (): void => {
    const currentApprovals = memberSecrets.map(memberSecretToMemberApproval)
    const isStillListed = (approval: MemberApproval): boolean => {
      return currentApprovals.some((currentApproval) => isSameApproval(currentApproval, approval))
    }
    const unlistedApprovals = signIns
      .listMemberApprovals()
      .filter((approval) => !isStillListed(approval))

    if (unlistedApprovals.length === 0) return

    for (const { ownerId } of unlistedApprovals) {
      endSignIn(ownerId)
    }

    const unlistedNames = new Set(unlistedApprovals.map(({ name }) => name))
    oauthLogger.info("oauth_member_grants_revoked", {
      names: [...unlistedNames],
      endedSignInCount: unlistedApprovals.length,
    })
  }

  const issueAccessToken = (signInId: string, scopes: string[]): string => {
    const issuedAt = DateTime.now()
    return signJwt(
      {
        sub: signInId,
        scope: scopes.join(" "),
        iat: issuedAt.toUnixInteger(),
        exp: issuedAt.plus({ seconds: ACCESS_TOKEN_TTL_S }).toUnixInteger(),
        iss: issuer,
        aud: audience,
      },
      authToken,
    )
  }

  /** Stores a refresh token under its storage key. In the same transaction:
   *  - refuses with invalid_grant, saving nothing, when the sign-in's row is
   *    gone;
   *  - purges expired rows from refresh_tokens and consumed_refresh_tokens.
   *    A row in either table is only read when its own token is presented,
   *    so rows left by dormant apps — or made unreachable by rotating
   *    MCP_AUTH_TOKEN — would otherwise stay forever. */
  const saveRefreshToken = db.transaction(
    ({ token, signInId, scopes }: { token: string; signInId: string; scopes: string[] }): void => {
      const now = DateTime.now()
      deleteExpiredRefreshTokensStmt.run(now.toUnixInteger())
      deleteExpiredConsumedTokensStmt.run(now.toUnixInteger())
      insertRefreshTokenStmt.run({
        storageKey: refreshTokenStorageKey(token),
        signInId,
        scopes: scopes.join(" "),
        expiresAt: now.plus({ seconds: REFRESH_TOKEN_TTL_S }).toUnixInteger(),
      })
      const signInRowExists = signIns.stampSignedInIfStored(signInId)

      // The row is the only place the approving member's name is stored. A token
      // without it would carry no name, and removing that member from
      // MEMBER_SECRETS would not end it. Only another process with the database
      // open can delete the row first. Throwing rolls the insert back.
      if (!signInRowExists) {
        oauthLogger.warn("oauth_token_not_saved", { reason: "sign_in_removed", signInId })
        throw new OAuthError("invalid_grant", "The sign-in no longer exists")
      }
    },
  )

  /** Stores the sign-in a redeemed code completes, with its first refresh token,
   *  and returns its ID. One transaction, so a sign-in is never left without a
   *  token, or a token without the sign-in that names its approver.
   *  better-sqlite3 runs a transaction called inside another as a savepoint. */
  const saveSignIn = db.transaction(
    ({
      appId,
      refreshToken,
      scopes,
      approval,
    }: {
      appId: string
      refreshToken: string
      scopes: string[]
      approval: MemberApproval | null
    }): string => {
      const signInId = signIns.addSignIn({ appId, approval })
      saveRefreshToken({ token: refreshToken, signInId, scopes })
      return signInId
    },
  )

  /** Deletes a live refresh row and records its key as consumed in one
   *  transaction — a crash between the two would silently drop reuse
   *  detection for this token. */
  const consumeLiveRefreshRow = db.transaction(
    ({
      storageKey,
      signInId,
      expiresAt,
    }: {
      storageKey: string
      signInId: string
      expiresAt: number
    }): void => {
      deleteRefreshTokenStmt.run(storageKey)
      insertConsumedRefreshTokenStmt.run({ storageKey, signInId, expiresAt })
    },
  )

  type ConsumeRefreshTokenResult =
    | { status: "consumed"; signInId: string; scopes: string[]; storageKey: string }
    | { status: "reuse"; signInId: string }
    | { status: "not_found" }

  /** Refresh token rotation with sliding expiry.
   *  - Single-use: consumed on read, rejected past expires_at.
   *  - Sliding: each refresh resets expires_at to REFRESH_TOKEN_TTL_S from now.
   *  - Isolated: a different auth token derives a different key.
   *  - Reuse: a consumed, unexpired key presented again reports "reuse" —
   *    the caller ends the sign-in. */
  const consumeRefreshToken = ({
    token,
    appId,
  }: {
    token: string
    appId: string
  }): ConsumeRefreshTokenResult => {
    const storageKey = refreshTokenStorageKey(token)
    const nowSeconds = DateTime.now().toUnixInteger()

    const row = selectRefreshTokenStmt.get(storageKey)

    if (row && signIns.findTokenOwner(row.client_id)?.appId === appId) {
      if (row.expires_at < nowSeconds) {
        // An expired token was never presentable again, so its deletion
        // needs no consumed record — a later replay is a plain miss.
        deleteRefreshTokenStmt.run(storageKey)
        return { status: "not_found" }
      }
      consumeLiveRefreshRow({
        storageKey,
        signInId: row.client_id,
        expiresAt: row.expires_at,
      })
      return {
        status: "consumed",
        signInId: row.client_id,
        scopes: row.scopes.split(" "),
        storageKey,
      }
    }

    // Keyed on the token alone, unlike the live lookup: a consumed token
    // presented again means the sign-in that owns it is compromised, no matter
    // which app presents it. A live token from the wrong app stays a plain miss
    // — apps re-register routinely, and ending a sign-in over a confused app
    // would be trigger-happy.
    const consumedRow = selectConsumedRefreshTokenStmt.get(storageKey, nowSeconds)

    if (consumedRow) {
      return { status: "reuse", signInId: consumedRow.client_id }
    }
    return { status: "not_found" }
  }

  const isPendingRequestExpired = (pending: PendingAuthRequest): boolean => {
    return pending.expiresAt < DateTime.now()
  }

  const purgeExpiredPendingRequests = (): void => {
    const pendingCountBefore = pendingRequests.size

    // A Map iterates in insertion order. startAuthorization sets each request once,
    // under a fresh ID, with the same TTL, so the expired requests come first
    // and the walk stops at the first live one. Without the early stop, each
    // new request would walk the whole Map.
    for (const [requestId, pending] of pendingRequests) {
      if (!isPendingRequestExpired(pending)) break
      pendingRequests.delete(requestId)
    }
    const purgedRequestCount = pendingCountBefore - pendingRequests.size

    if (purgedRequestCount === 0) return
    oauthLogger.info("oauth_pending_requests_purged", { purgedRequestCount })
  }

  /** Every request is granted VAULT_SCOPE, whatever scope it names. The grant
   *  is set here, before the request is stored, so the code exchange and every
   *  later refresh read the same value. */
  const startAuthorization: OAuthProvider["startAuthorization"] = ({ app, request }) => {
    // /authorize needs no sign-in. Its rate limit bounds how fast requests
    // arrive; purging on each one, refused or not, keeps expired requests
    // from piling up.
    purgeExpiredPendingRequests()

    const { resource, ...requestedParams } = request
    assertResourceIsThisServer(resource, app.id)
    const requestId = randomUUID()
    const scopes = [VAULT_SCOPE]
    const heldRequest = { app, params: { ...requestedParams, scopes } }
    const requestBytes = Buffer.byteLength(JSON.stringify(heldRequest))

    if (requestBytes > MAX_PENDING_REQUEST_BYTES) {
      oauthLogger.warn("oauth_authorize_rejected", {
        clientId: app.id,
        reason: "params_too_large",
        requestBytes,
      })
      throw new OAuthError("invalid_request", "Authorization request parameters are too large")
    }
    pendingRequests.set(requestId, {
      // A copy, so the server keeps these fields and nothing else of the request.
      ...structuredClone(heldRequest),
      expiresAt: DateTime.now().plus({ seconds: PENDING_REQUEST_TTL_S }),
    })

    oauthLogger.info("oauth_authorize_started", {
      clientId: app.id,
      requestId,
      scopes: scopes.join(" "),
    })
    return requestId
  }

  /** Completes a sign-in and issues its first tokens.
   *  - The code must have been issued to the app that sends it
   *    (https://www.rfc-editor.org/rfc/rfc6749#section-4.1.3), which is checked
   *    before anything that would tell another app the code exists.
   *  - The token request's `redirect_uri` is not compared, because OAuth 2.1
   *    removed it. PKCE already stops an authorization code injected by an
   *    attacker, and /authorize accepts only S256 challenges.
   *    https://datatracker.ietf.org/doc/html/draft-ietf-oauth-v2-1-13#section-10.2
   *  - The code is consumed only after every check of the request passes, so a
   *    refused request leaves it for the app it was issued to. */
  const exchangeAuthorizationCode: OAuthProvider["exchangeAuthorizationCode"] = ({
    appId,
    code,
    codeVerifier,
    resource,
  }) => {
    const stored = authCodes.get(code)

    if (!stored || stored.expiresAt < DateTime.now()) {
      oauthLogger.warn("oauth_code_exchange_failed", {
        reason: "expired_or_invalid",
      })
      throw new OAuthError("invalid_grant", INVALID_AUTH_CODE_MESSAGE)
    }

    if (stored.app.id !== appId) {
      oauthLogger.warn("oauth_code_exchange_failed", {
        reason: "issued_to_another_client",
        clientId: stored.app.id,
        presenterClientId: appId,
      })
      throw new OAuthError("invalid_grant", INVALID_AUTH_CODE_MESSAGE)
    }

    if (!verifierMatchesChallenge({ codeVerifier, codeChallenge: stored.params.codeChallenge })) {
      oauthLogger.warn("oauth_code_exchange_failed", {
        reason: "wrong_verifier",
        clientId: appId,
      })
      throw new OAuthError("invalid_grant", "code_verifier does not match the challenge")
    }
    assertResourceIsThisServer(resource, appId)
    authCodes.delete(code)

    const { scopes } = stored.params
    const refreshToken = randomBytes(32).toString("hex")
    const signInId = saveSignIn({ appId, refreshToken, scopes, approval: stored.approval })
    const accessToken = issueAccessToken(signInId, scopes)

    oauthLogger.info("oauth_code_exchanged", {
      clientId: appId,
      signInId,
      clientName: stored.app.name ?? null,
      scopes: scopes.join(" "),
    })
    return {
      access_token: accessToken,
      token_type: "Bearer",
      expires_in: ACCESS_TOKEN_TTL_S,
      refresh_token: refreshToken,
      scope: scopes.join(" "),
    }
  }

  /** RFC 6749 §6: the refresh token must have been issued to the app that
   *  sends it, and a requested scope may narrow but never widen the scope
   *  originally granted.
   *  https://www.rfc-editor.org/rfc/rfc6749#section-6 */
  const exchangeRefreshToken: OAuthProvider["exchangeRefreshToken"] = ({
    appId,
    refreshToken,
    scopes,
    resource,
  }) => {
    // Checked before the refresh token is consumed, for the same reason
    // as the code exchange: a wrong resource must not consume the token.
    assertResourceIsThisServer(resource, appId)
    const consumed = consumeRefreshToken({ token: refreshToken, appId })

    if (consumed.status === "reuse") {
      // OAuth 2.1 rotation replay: the server cannot tell which presenter
      // is the attacker, so the whole sign-in ends — its person approves the
      // app once more.
      purgeExpiredRevocations()
      endSignIn(consumed.signInId)

      // Only the log needs the owner. It is looked up last, because reading a
      // damaged row can throw, and the sign-in has to end either way.
      const ownerAppId = signIns.findTokenOwner(consumed.signInId)?.appId
      oauthLogger.warn("oauth_refresh_token_reuse", {
        clientId: ownerAppId,
        signInId: consumed.signInId,
        ...(ownerAppId === appId ? {} : { presenterClientId: appId }),
      })
      throw new OAuthError("invalid_grant", INVALID_REFRESH_TOKEN_MESSAGE)
    }
    if (consumed.status === "not_found") {
      oauthLogger.warn("oauth_token_refresh_failed", {
        reason: "expired_or_invalid",
        clientId: appId,
      })
      throw new OAuthError("invalid_grant", INVALID_REFRESH_TOKEN_MESSAGE)
    }

    // An omitted or empty scope means the stored scope (RFC 6749 §6, linked
    // above). /token splits `scope=` into [""], so blank entries count
    // as empty.
    const requestedScopes = (scopes ?? []).filter((scope) => scope !== "")
    const grantedScopes = requestedScopes.length > 0 ? requestedScopes : consumed.scopes
    const requestedScopeWidens = grantedScopes.some((scope) => !consumed.scopes.includes(scope))

    if (requestedScopeWidens) {
      // A widening request consumes the token (misbehaving client). Delete
      // the consumed record so a retry is a plain miss, not a reuse signal.
      deleteConsumedRefreshTokenStmt.run(consumed.storageKey)
      oauthLogger.warn("oauth_token_refresh_failed", {
        reason: "scope_exceeds_grant",
        clientId: appId,
        signInId: consumed.signInId,
      })
      throw new OAuthError("invalid_scope", "Requested scope exceeds the granted scope")
    }
    const newRefreshToken = randomBytes(32).toString("hex")
    saveRefreshToken({
      token: newRefreshToken,
      signInId: consumed.signInId,
      scopes: grantedScopes,
    })
    const accessToken = issueAccessToken(consumed.signInId, grantedScopes)

    oauthLogger.info("oauth_token_refreshed", {
      clientId: appId,
      signInId: consumed.signInId,
      scopes: grantedScopes.join(" "),
    })
    return {
      access_token: accessToken,
      token_type: "Bearer",
      expires_in: ACCESS_TOKEN_TTL_S,
      refresh_token: newRefreshToken,
      scope: grantedScopes.join(" "),
    }
  }

  /** Checks in order:
   *  1. MCP_AUTH_TOKEN itself sent as the bearer token
   *  2. the list of revoked tokens
   *  3. the JWT
   *  4. whether the JWT was minted before its sign-in ended
   *
   *  Throws the SDK's OAuthError with the code invalid_token, the only error
   *  its requireBearerAuth answers with a 401. */
  const verifyAccessToken = async (token: string): Promise<AuthInfo> => {
    if (safeEqual(token, authToken)) {
      oauthLogger.debug("oauth_token_verified", { method: "static" })

      // The static token never expires, but the SDK's requireBearerAuth
      // rejects any AuthInfo without a numeric expiresAt ("Token has no
      // expiration time"). Hand it a far-future timestamp so the static
      // token is accepted while remaining effectively perpetual.
      return {
        token,
        clientId: "static",
        scopes: [VAULT_SCOPE],
        expiresAt: DateTime.now().plus({ years: 10 }).toUnixInteger(),
      }
    }

    if (selectRevokedTokenStmt.get(token)) {
      oauthLogger.warn("oauth_token_rejected", { reason: "revoked" })
      throw new SdkOAuthError(OAuthErrorCode.InvalidToken, "Token has been revoked")
    }

    const payload = verifyAccessJwt(token)

    if (!payload) {
      oauthLogger.warn("oauth_token_rejected", {
        reason: "invalid_or_expired",
      })
      throw new SdkOAuthError(OAuthErrorCode.InvalidToken, "Token expired or invalid")
    }

    const cutoff = selectCutoffStmt.get(payload.sub)

    // A token without a mint time can't be shown to be newer than the cutoff, so
    // it counts as older.
    const mintedAt = payload.iat ?? 0

    // Not `<=`: an earlier version could end a sign-in and start the next one
    // under the same ID within one second, and stored that second as the cutoff.
    const mintedBeforeCutoff = Boolean(cutoff && mintedAt < cutoff.revoked_at)

    if (mintedBeforeCutoff) {
      oauthLogger.warn("oauth_token_rejected", {
        reason: "sign_in_ended",
        signInId: payload.sub,
      })
      throw new SdkOAuthError(OAuthErrorCode.InvalidToken, "Token has been revoked")
    }
    oauthLogger.debug("oauth_token_verified", {
      method: "jwt",
      signInId: payload.sub,
    })
    return {
      token,
      clientId: payload.sub,
      scopes: payload.scope ? payload.scope.split(" ") : [],
      expiresAt: payload.exp,
    }
  }

  /** A token shown to /revoke, and the sign-in it was issued for. */
  type PresentedToken =
    | { type: "refresh_token"; signInId: string; storageKey: string }
    /** A refresh token that was already exchanged for a new one. */
    | { type: "consumed_refresh_token"; signInId: string }
    | { type: "access_token"; signInId: string }
    | { type: "unknown" }

  /** Only a currently-valid access JWT counts as an access token, so
   *  revoked_tokens never holds a refresh token or an arbitrary string in
   *  plaintext. */
  const identifyToken = (token: string): PresentedToken => {
    const storageKey = refreshTokenStorageKey(token)
    const liveRow = selectRefreshTokenStmt.get(storageKey)

    if (liveRow) return { type: "refresh_token", signInId: liveRow.client_id, storageKey }
    const consumedRow = selectConsumedRefreshTokenStmt.get(
      storageKey,
      DateTime.now().toUnixInteger(),
    )

    if (consumedRow) return { type: "consumed_refresh_token", signInId: consumedRow.client_id }
    const accessClaims = verifyAccessJwt(token)

    if (accessClaims) return { type: "access_token", signInId: accessClaims.sub }
    return { type: "unknown" }
  }

  /** Revokes a token and returns what it was, or `unknown` when nothing changed.
   *  - A token of another app's sign-in changes nothing.
   *  - An access token is revoked by itself.
   *  - A refresh token ends its whole sign-in, one already consumed included.
   *    Someone else may have used it first, and the app's person would otherwise
   *    sign out while that someone keeps access. */
  const revokePresentedToken = ({
    appId,
    token,
  }: {
    appId: string
    token: string
  }): PresentedToken => {
    const presented = identifyToken(token)

    if (presented.type === "unknown") return presented
    const owner = signIns.findTokenOwner(presented.signInId)

    if (owner?.appId !== appId) return { type: "unknown" }

    if (presented.type === "access_token") {
      purgeExpiredRevocations()
      insertRevokedTokenStmt.run(token, DateTime.now().toUnixInteger())
      return presented
    }

    if (!owner.mayHoldSeveralSignIns) {
      purgeExpiredRevocations()
      endSignIn(presented.signInId)
      return presented
    }

    // The row's other sign-ins have to stay connected, so a live token ends by
    // itself. A consumed one doesn't say which of them it came from.
    if (presented.type === "consumed_refresh_token") return { type: "unknown" }
    deleteRefreshTokenStmt.run(presented.storageKey)
    return presented
  }

  /** RFC 7009, how an app signs out. The app gets the same answer whatever its
   *  token stood for, so it learns nothing about a token that is not its own.
   *  https://www.rfc-editor.org/rfc/rfc7009 */
  const revokeToken: OAuthProvider["revokeToken"] = ({ appId, token }) => {
    const revoked = revokePresentedToken({ appId, token })
    oauthLogger.info("oauth_token_revoked", {
      clientId: appId,
      ...(revoked.type === "unknown" ? {} : { signInId: revoked.signInId }),
      tokenType: revoked.type,
    })
  }

  /** Deletes a request that has expired, and returns undefined for it. */
  const getPendingRequest = (
    requestId: string,
    reqLogger: Logger,
  ): PendingAuthRequest | undefined => {
    const pending = pendingRequests.get(requestId)

    if (!pending) return undefined
    if (isPendingRequestExpired(pending)) {
      pendingRequests.delete(requestId)
      reqLogger.info("oauth_request_expired")
      return undefined
    }
    return pending
  }

  /** Whose token a consent submission holds: MCP_AUTH_TOKEN, checked first and
   *  standing for no member, or one MEMBER_SECRETS entry's secret. An empty
   *  submission matches neither. */
  const matchConsentToken = (submittedToken: string): ConsentTokenMatch => {
    if (!submittedToken) return { status: "wrong_token" }
    if (safeEqual(submittedToken, authToken)) return { status: "matched", approval: null }

    const memberSecret = memberSecrets.find(({ secret }) => safeEqual(submittedToken, secret))

    if (!memberSecret) return { status: "wrong_token" }
    return { status: "matched", approval: memberSecretToMemberApproval(memberSecret) }
  }

  /** Issues the code when the submitted token may approve. A wrong token
   *  leaves the request pending, so the person can try again. The code carries
   *  who approved it, and only the app can redeem it (it holds the redirect
   *  target and the PKCE verifier), so no one else can start a sign-in under
   *  that name. */
  const approveRequest: OAuthProvider["approveRequest"] = (
    { requestId, submittedToken },
    reqLogger,
  ) => {
    const pending = getPendingRequest(requestId, reqLogger)

    // The consent route looked the request up earlier in the same synchronous
    // handler, so this runs only when the TTL lapses between the two lookups.
    // http-error-middleware.ts then answers 500.
    if (!pending) {
      reqLogger.warn("oauth_consent_approve_failed", {
        reason: "no_pending_request",
      })
      throw new Error("No pending request")
    }
    const tokenMatch = matchConsentToken(submittedToken)

    if (tokenMatch.status === "wrong_token") return tokenMatch
    pendingRequests.delete(requestId)

    const code = randomBytes(32).toString("hex")
    authCodes.set(code, {
      app: pending.app,
      params: pending.params,
      expiresAt: DateTime.now().plus({ seconds: AUTH_CODE_TTL_S }),
      approval: tokenMatch.approval,
    })
    const approvedBy = tokenMatch.approval?.name
    reqLogger.info("oauth_consent_approved", { approvedBy })
    return { status: "approved", code }
  }

  const denyRequest = (requestId: string): void => {
    pendingRequests.delete(requestId)
  }

  // This cleanup runs once per boot. registerClient repeats the sweep before each
  // registration.
  registrations.sweepNeverSignedInClients()
  purgeExpiredRevocations()
  endSignInsOfUnlistedMemberSecrets()

  return {
    getClient: (clientId) => registrations.getClient(clientId),
    registerClient: (metadata) => registrations.registerClient(metadata),
    startAuthorization,
    getPendingRequest,
    approveRequest,
    denyRequest,
    exchangeAuthorizationCode,
    exchangeRefreshToken,
    revokeToken,
    verifyAccessToken,
    resolveApprovedBy: (signInId) => signIns.getApprovedBy(signInId),
  }
}
