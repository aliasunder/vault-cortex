/**
 * OAuth 2.1 provider for vault-cortex.
 *
 * - Dynamic client registration (Claude Desktop, Perplexity self-register)
 * - Sign-ins by apps that publish a metadata document instead of registering
 *   (client-metadata-document.ts), each stored as a client row of its own
 * - Authorization code flow with PKCE
 * - JWT access tokens (HS256, verifiable by Lambda + Express)
 * - Backward-compatible static token verification (MCP_AUTH_TOKEN)
 * - SQLite persistence for refresh tokens + clients (survives restarts):
 *   - clients/sqlite-clients-store.ts owns the clients table
 *   - refresh tokens are stored keyed by an HMAC under MCP_AUTH_TOKEN, so
 *     rotating the token ends every session and the DB holds no usable token
 * - Pending consent requests and the codes an approval issues; redeeming a
 *   code approved with a member secret records the member's name on the
 *   client row, a code approved with a different secret first revokes a
 *   registered client's earlier grant, and the grants of a member secret no
 *   longer listed are revoked at boot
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
import {
  SqliteClientsStore,
  type DocumentClient,
  type MemberApproval,
  type RegisteredClient,
} from "./clients/sqlite-clients-store.js"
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
// Caps the JSON size of a consent request's stored parameters, counting in the
// name and address of an app with a metadata document. Real clients send under
// 2 KB, and a JWT used as `state` can reach about 4 KB. Without the cap, anyone
// could make a held request keep up to 100 KB, the default body limit of the
// express.urlencoded parsers on /authorize.
const MAX_PENDING_REQUEST_PARAMS_BYTES = 8 * 1024
// An unknown code, an expired one and one issued to another client all get this
// message, so a client learns nothing about a code that is not its own.
const INVALID_AUTH_CODE_MESSAGE = "Authorization code expired or invalid"
// The server has only this scope. Every new sign-in is granted it (see
// startAuthorization), the static token carries it (see verifyAccessToken), and the
// metadata advertises it as scopes_supported.
export const VAULT_SCOPE = "vault" as const

/** The app that sends a token request. One with a document sends only its
 *  address, so its name is not known there. */
export type TokenRequestClient = RegisteredClient | Omit<DocumentClient, "client_name">

/** The host an app's metadata document is on, or undefined for an app that
 *  registered. */
export const findDocumentHost = (client: RegisteredClient | DocumentClient): string | undefined => {
  return client.kind === "document" ? new URL(client.client_id).host : undefined
}

/** What a pending request and a code keep about their app:
 *  - a registered app's ID alone, because its registration is in the database
 *    and can run to MAX_STORED_CLIENT_BYTES;
 *  - the whole of an app with a document, because nothing is stored for it
 *    until it redeems a code. */
type ClientReference = Pick<RegisteredClient, "client_id" | "kind"> | DocumentClient

const toClientReference = (client: RegisteredClient | DocumentClient): ClientReference => {
  return client.kind === "document" ? client : { client_id: client.client_id }
}

/** What a sign-in request that passed /authorize's checks asks for. */
type SignInRequest = {
  redirectUri: string
  codeChallenge: string
  state: string | undefined
  resource: URL | undefined
}

type GrantedSignInRequest = SignInRequest & { scopes: string[] }

type PendingAuthRequest = {
  client: RegisteredClient | DocumentClient
  params: GrantedSignInRequest
  expiresAt: DateTime
}

type StoredPendingRequest = Omit<PendingAuthRequest, "client"> & { client: ClientReference }

/** Two approvals match when the name and the secret's fingerprint both do;
 *  null stands for MCP_AUTH_TOKEN. */
const isSameApproval = (
  earlierApproval: MemberApproval | null,
  approval: MemberApproval | null,
): boolean => {
  if (!earlierApproval || !approval) return earlierApproval === approval
  return (
    earlierApproval.name === approval.name &&
    earlierApproval.secretFingerprint === approval.secretFingerprint
  )
}

type StoredAuthCode = {
  client: ClientReference
  params: GrantedSignInRequest
  expiresAt: DateTime
  /** Who approved the consent, recorded on the client row only when the
   *  client redeems this code. */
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
  startAuthorization: (params: {
    client: RegisteredClient | DocumentClient
    request: SignInRequest
  }) => string
  getPendingRequest: (requestId: string, logger: Logger) => PendingAuthRequest | undefined
  approveRequest: (
    params: { requestId: string; submittedToken: string },
    logger: Logger,
  ) => ConsentOutcome
  denyRequest: (requestId: string) => void
  exchangeAuthorizationCode: (params: {
    client: TokenRequestClient
    code: string
    codeVerifier: string
    resource: URL | undefined
  }) => OAuthTokens
  exchangeRefreshToken: (params: {
    client: TokenRequestClient
    refreshToken: string
    scopes: ReadonlyArray<string> | undefined
    resource: URL | undefined
  }) => OAuthTokens
  revokeToken: (params: { client: TokenRequestClient; token: string }) => void
  /** Reads the bearer token of an MCP request. */
  verifyAccessToken: (token: string) => Promise<AuthInfo>
  /** The name of the member who approved the client's consent, or
   *  undefined when MCP_AUTH_TOKEN approved it or is itself the bearer token. */
  resolveApprovedBy: (clientId: string) => string | undefined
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
  const store = new SqliteClientsStore(db, oauthLogger)
  const pendingRequests = new Map<string, StoredPendingRequest>()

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
  const assertResourceIsThisServer = (resource: URL | undefined, clientId: string): void => {
    if (!resource) return
    const requestedResource = canonicalResourceUri(resource)

    // tokenBindingForServer builds audience with canonicalResourceUri too,
    // so both identifiers compare in canonical form.
    if (requestedResource === audience) return
    if (requestedResource === rootResourceUri) return
    oauthLogger.warn("oauth_resource_rejected", {
      clientId,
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
   *  them, so rotating MCP_AUTH_TOKEN ends every session, and a copied
   *  DB holds no token a client could present. */
  const refreshTokenStorageKey = (token: string): string => {
    const digest = createHmac("sha256", authToken)
      .update(REFRESH_TOKEN_KEY_LABEL + token)
      .digest("hex")
    return REFRESH_TOKEN_KEY_PREFIX + digest
  }

  /** What a client row stores for an approval with a member secret. The secret
   *  is kept as an HMAC under the auth token, so the database never holds it,
   *  and rotating MCP_AUTH_TOKEN changes every fingerprint, so the next start
   *  revokes every client a member approved. */
  const memberSecretToMemberApproval = ({ name, secret }: MemberSecret): MemberApproval => {
    const digest = createHmac("sha256", authToken)
      .update(MEMBER_SECRET_FINGERPRINT_LABEL + secret)
      .digest("hex")
    return { name, secretFingerprint: digest }
  }

  const insertRefreshTokenStmt = db.prepare<
    [{ storageKey: string; clientId: string; scopes: string; expiresAt: number }]
  >(
    "INSERT INTO refresh_tokens (token, client_id, scopes, expires_at) VALUES (@storageKey, @clientId, @scopes, @expiresAt)",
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
    [{ storageKey: string; clientId: string; expiresAt: number }]
  >(
    "INSERT OR IGNORE INTO consumed_refresh_tokens (token, client_id, expires_at) VALUES (@storageKey, @clientId, @expiresAt)",
  )

  // The expires_at bound makes an expired replay a plain invalid_grant no
  // matter when the purge last ran — past the token's own expiry no
  // legitimate holder exists, so there is no grant left to protect.
  const selectConsumedRefreshTokenStmt = db.prepare<[string, number], { client_id: string }>(
    "SELECT client_id FROM consumed_refresh_tokens WHERE token = ? AND expires_at >= ?",
  )
  const deleteExpiredConsumedTokensStmt = db.prepare<[number]>(
    "DELETE FROM consumed_refresh_tokens WHERE expires_at < ?",
  )
  const deleteConsumedRefreshTokenStmt = db.prepare<[string]>(
    "DELETE FROM consumed_refresh_tokens WHERE token = ?",
  )
  const deleteClientRefreshTokensStmt = db.prepare<[string]>(
    "DELETE FROM refresh_tokens WHERE client_id = ?",
  )
  const deleteClientConsumedTokensStmt = db.prepare<[string]>(
    "DELETE FROM consumed_refresh_tokens WHERE client_id = ?",
  )

  // revoked_clients is a mint-time cutoff, not a ban: only access tokens
  // with iat strictly before revoked_at are rejected, so a re-consented
  // client keeps working under the same client_id.
  const insertRevokedClientStmt = db.prepare<[string, number]>(
    "INSERT OR REPLACE INTO revoked_clients (client_id, revoked_at) VALUES (?, ?)",
  )
  const selectRevokedClientStmt = db.prepare<[string], { revoked_at: number }>(
    "SELECT revoked_at FROM revoked_clients WHERE client_id = ?",
  )
  const deleteExpiredRevokedClientsStmt = db.prepare<[number]>(
    "DELETE FROM revoked_clients WHERE revoked_at < ?",
  )
  /** - A revoked access JWT outlives its revocation by at most its own
   *    lifetime, so rows older than that can never be presented again.
   *  - The same bound holds for a client revocation: every token minted at
   *    or before it has expired by then.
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
    const { changes: purgedClientCount } = deleteExpiredRevokedClientsStmt.run(revocationCutoff)

    if (purgedClientCount > 0) {
      oauthLogger.info("oauth_revoked_clients_purged", {
        purgedClientCount,
        maxAgeSeconds: ACCESS_TOKEN_TTL_S,
      })
    }
  }

  /** Revokes everything the grant issued: the client's live refresh rows,
   *  its consumed-token history (so one consumed token cannot re-trigger
   *  revocation after the user re-consents), and — via the revoked_clients
   *  cutoff — every access token minted before it. One transaction:
   *  a partial write would leave refresh rows deleted with access tokens
   *  still valid, the exact state this control exists to prevent. Returns
   *  how many refresh rows it deleted. */
  const revokeClientGrant = db.transaction((ownerClientId: string): number => {
    const { changes: revokedRefreshTokenCount } = deleteClientRefreshTokensStmt.run(ownerClientId)
    deleteClientConsumedTokensStmt.run(ownerClientId)

    // A token minted in the cutoff's own second passes (see verifyAccessToken),
    // because a registered app can sign in again in that second under the same
    // ID. A document sign-in's row is never signed in to again, so its cutoff
    // is one second ahead and rejects that token too.
    const isDocumentSignIn = Boolean(store.findDocumentUrl(ownerClientId))
    const now = DateTime.now().toUnixInteger()
    const rejectTokensMintedBefore = isDocumentSignIn ? now + 1 : now
    insertRevokedClientStmt.run(ownerClientId, rejectTokensMintedBefore)
    return revokedRefreshTokenCount
  })

  /** Revokes the grant and clears the approval in one transaction, so a boot
   *  that revoked it finds nothing left to revoke on the next start.
   *  better-sqlite3 runs a transaction called inside another as a savepoint. */
  const revokeMemberGrant = db.transaction((clientId: string): void => {
    revokeClientGrant(clientId)
    store.recordApproval(clientId, null)
  })

  /** Revokes the grant of every client whose consent was approved with a
   *  member secret MEMBER_SECRETS no longer lists: a removed name, or a name
   *  whose secret changed. Runs once per boot, before any route is mounted. */
  const revokeGrantsOfUnlistedMemberSecrets = (): void => {
    const currentApprovals = memberSecrets.map(memberSecretToMemberApproval)
    const isStillListed = (approval: MemberApproval): boolean => {
      return currentApprovals.some((currentApproval) => isSameApproval(currentApproval, approval))
    }
    const unlistedApprovals = store
      .listMemberApprovals()
      .filter((approval) => !isStillListed(approval))

    if (unlistedApprovals.length === 0) return

    for (const { clientId } of unlistedApprovals) {
      revokeMemberGrant(clientId)
    }

    const unlistedNames = new Set(unlistedApprovals.map(({ name }) => name))
    oauthLogger.info("oauth_member_grants_revoked", {
      names: [...unlistedNames],
      revokedClientCount: unlistedApprovals.length,
    })
  }

  const issueAccessToken = (clientId: string, scopes: string[]): string => {
    const issuedAt = DateTime.now()
    return signJwt(
      {
        sub: clientId,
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
   *  - marks the token's client as signed in, so the client sweep never
   *    deletes it;
   *  - refuses with invalid_grant, saving nothing, when the client's
   *    registration is gone;
   *  - purges expired rows from refresh_tokens and consumed_refresh_tokens.
   *    A row in either table is only read when its own token is presented,
   *    so rows left by dormant clients — or made unreachable by rotating
   *    MCP_AUTH_TOKEN — would otherwise stay forever. */
  const saveRefreshTokenAndMarkSignedIn = db.transaction(
    ({ token, clientId, scopes }: { token: string; clientId: string; scopes: string[] }): void => {
      const now = DateTime.now()
      deleteExpiredRefreshTokensStmt.run(now.toUnixInteger())
      deleteExpiredConsumedTokensStmt.run(now.toUnixInteger())
      insertRefreshTokenStmt.run({
        storageKey: refreshTokenStorageKey(token),
        clientId,
        scopes: scopes.join(" "),
        expiresAt: now.plus({ seconds: REFRESH_TOKEN_TTL_S }).toUnixInteger(),
      })
      const clientStillRegistered = store.markSignedInIfRegistered(clientId)

      // A token is never saved without its client's row, the only place the
      // approving member's name is stored.
      // - Without the row, its sessions would carry no member name, and removing
      //   that member from MEMBER_SECRETS would not revoke it.
      // - This server's own sweep cannot delete the row in between, because
      //   /token checks the client and reaches this save without awaiting.
      //   Another process with the database open can, and so could the sweep
      //   if an await were added there.
      // - Throwing rolls the insert back.
      if (!clientStillRegistered) {
        oauthLogger.warn("oauth_token_not_saved", { reason: "client_removed", clientId })
        throw new OAuthError("invalid_grant", "Client is no longer registered")
      }
    },
  )

  /** Saves the sign-in a redeemed code completes: its refresh token and who
   *  approved its consent. Returns the ID of the client row it belongs to,
   *  which is the access token's `sub`: a registered app's own row, or a new
   *  one for an app with a metadata document.
   *  - One transaction, so a token is never saved while the row still names an
   *    earlier approval, and a new row is never left without its token.
   *  - A client row holds one approval, and removing a member revokes the
   *    grants of the rows that name them. So when a registered client that
   *    signed in under one approval is approved by another, its earlier grant
   *    is revoked first: otherwise those tokens would outlive their approver's
   *    removal and act under the new approver's name.
   *  - The caller mints the new access token after this returns, so the
   *    revocation's cutoff never falls after it. */
  const saveSignIn = db.transaction(
    ({
      client,
      token,
      scopes,
      approval,
    }: {
      client: ClientReference
      token: string
      scopes: string[]
      approval: MemberApproval | null
    }): string => {
      const ownerClientId =
        client.kind === "document" ? store.addDocumentSignIn(client) : client.client_id
      const currentGrant = store.findSignedInApproval(ownerClientId)

      // Never true for a sign-in with a metadata document, whose row is new.
      const approvalChanged =
        currentGrant.status === "signed_in" && !isSameApproval(currentGrant.approval, approval)

      if (approvalChanged) {
        purgeExpiredRevocations()
        const revokedRefreshTokenCount = revokeClientGrant(ownerClientId)

        // When a boot already revoked this grant, the row's approval is
        // cleared and its refresh tokens are gone, so the member's next
        // approval revokes nothing and nothing is logged.
        if (revokedRefreshTokenCount > 0) {
          oauthLogger.info("oauth_earlier_approval_revoked", {
            clientId: ownerClientId,
            revokedRefreshTokenCount,
          })
        }
      }

      saveRefreshTokenAndMarkSignedIn({ token, clientId: ownerClientId, scopes })
      store.recordApproval(ownerClientId, approval)
      return ownerClientId
    },
  )

  /** Whether a client row belongs to the app that sends a token request: it is
   *  the registered app's own, or a sign-in made with the app's document. */
  const isRowOfClient = (rowClientId: string, client: TokenRequestClient): boolean => {
    if (client.kind === "document") return store.findDocumentUrl(rowClientId) === client.client_id
    return rowClientId === client.client_id
  }

  /** Deletes a live refresh row and records its key as consumed in one
   *  transaction — a crash between the two would silently drop reuse
   *  detection for this token. */
  const consumeLiveRefreshRow = db.transaction(
    ({
      storageKey,
      clientId,
      expiresAt,
    }: {
      storageKey: string
      clientId: string
      expiresAt: number
    }): void => {
      deleteRefreshTokenStmt.run(storageKey)
      insertConsumedRefreshTokenStmt.run({ storageKey, clientId, expiresAt })
    },
  )

  type ConsumeRefreshTokenResult =
    | { status: "consumed"; ownerClientId: string; scopes: string[]; storageKey: string }
    | { status: "reuse"; ownerClientId: string }
    | { status: "not_found" }

  /** Refresh token rotation with sliding expiry.
   *  - Single-use: consumed on read, rejected past expires_at.
   *  - Sliding: each refresh resets expires_at to REFRESH_TOKEN_TTL_S from now.
   *  - Isolated: a different auth token derives a different key.
   *  - Reuse: a consumed, unexpired key presented again reports "reuse" —
   *    the caller revokes the grant. */
  const consumeRefreshToken = ({
    token,
    client,
  }: {
    token: string
    client: TokenRequestClient
  }): ConsumeRefreshTokenResult => {
    const storageKey = refreshTokenStorageKey(token)
    const nowSeconds = DateTime.now().toUnixInteger()

    const row = selectRefreshTokenStmt.get(storageKey)

    if (row && isRowOfClient(row.client_id, client)) {
      if (row.expires_at < nowSeconds) {
        // An expired token was never presentable again, so its deletion
        // needs no consumed record — a later replay is a plain miss.
        deleteRefreshTokenStmt.run(storageKey)
        return { status: "not_found" }
      }
      consumeLiveRefreshRow({
        storageKey,
        clientId: row.client_id,
        expiresAt: row.expires_at,
      })
      return {
        status: "consumed",
        ownerClientId: row.client_id,
        scopes: row.scopes.split(" "),
        storageKey,
      }
    }

    // Keyed on the token alone, unlike the live lookup: a consumed token
    // presented again means the RECORDED owner's grant is compromised no
    // matter which app presents it. A live token under the wrong
    // client stays a plain miss — clients re-register routinely, and
    // revoking on a confused client would be trigger-happy.
    const consumedRow = selectConsumedRefreshTokenStmt.get(storageKey, nowSeconds)

    if (consumedRow) {
      return { status: "reuse", ownerClientId: consumedRow.client_id }
    }
    return { status: "not_found" }
  }

  const isPendingRequestExpired = (pending: StoredPendingRequest): boolean => {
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
  const startAuthorization: OAuthProvider["startAuthorization"] = ({ client, request }) => {
    // /authorize needs no sign-in. Its rate limit bounds how fast requests
    // arrive; purging on each one, refused or not, keeps expired requests
    // from piling up.
    purgeExpiredPendingRequests()

    assertResourceIsThisServer(request.resource, client.client_id)
    const requestId = randomUUID()
    const scopes = [VAULT_SCOPE]
    const params = { ...request, scopes }
    // The name and address of an app with a document count toward the cap,
    // because a stranger chooses them. A registered app's ID does not, because
    // the server chose it.
    const cappedFields = client.kind === "document" ? { ...params, client } : params
    const paramsBytes = Buffer.byteLength(JSON.stringify(cappedFields))

    if (paramsBytes > MAX_PENDING_REQUEST_PARAMS_BYTES) {
      oauthLogger.warn("oauth_authorize_rejected", {
        clientId: client.client_id,
        reason: "params_too_large",
        paramsBytes,
      })
      throw new OAuthError("invalid_request", "Authorization request parameters are too large")
    }
    pendingRequests.set(requestId, {
      client: toClientReference(client),
      params,
      expiresAt: DateTime.now().plus({ seconds: PENDING_REQUEST_TTL_S }),
    })

    oauthLogger.info("oauth_authorize_started", {
      clientId: client.client_id,
      requestId,
      scopes: scopes.join(" "),
    })
    return requestId
  }

  /** Issues the tokens a sign-in ends with.
   *  - The code must have been issued to the authenticated client
   *    (https://www.rfc-editor.org/rfc/rfc6749#section-4.1.3), which is checked
   *    before anything that would tell another client the code exists.
   *  - The token request's `redirect_uri` is not compared, because OAuth 2.1
   *    removed it. PKCE already stops an authorization code injected by an
   *    attacker, and /authorize accepts only S256 challenges.
   *    https://datatracker.ietf.org/doc/html/draft-ietf-oauth-v2-1-13#section-10.2
   *  - The code is consumed only after every check of the request passes, so a
   *    refused request leaves it for the client it was issued to. */
  const exchangeAuthorizationCode: OAuthProvider["exchangeAuthorizationCode"] = ({
    client,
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

    if (stored.client.client_id !== client.client_id) {
      oauthLogger.warn("oauth_code_exchange_failed", {
        reason: "issued_to_another_client",
        clientId: stored.client.client_id,
        presenterClientId: client.client_id,
      })
      throw new OAuthError("invalid_grant", INVALID_AUTH_CODE_MESSAGE)
    }

    if (!verifierMatchesChallenge({ codeVerifier, codeChallenge: stored.params.codeChallenge })) {
      oauthLogger.warn("oauth_code_exchange_failed", {
        reason: "wrong_verifier",
        clientId: stored.client.client_id,
      })
      throw new OAuthError("invalid_grant", "code_verifier does not match the challenge")
    }
    assertResourceIsThisServer(resource, client.client_id)
    authCodes.delete(code)

    const { scopes } = stored.params
    const refreshToken = randomBytes(32).toString("hex")
    const ownerClientId = saveSignIn({
      client: stored.client,
      token: refreshToken,
      scopes,
      approval: stored.approval,
    })
    // Minted after the save, because the save may revoke the client's
    // earlier grant, and that cutoff rejects every token issued in an
    // earlier second; a token minted first could carry that earlier second.
    const accessToken = issueAccessToken(ownerClientId, scopes)

    // Later lines about a sign-in with a metadata document carry only the row's
    // ID, so this one ties the ID to the app.
    const documentLogFields =
      stored.client.kind === "document"
        ? { documentUrl: stored.client.client_id, clientName: stored.client.client_name }
        : {}
    oauthLogger.info("oauth_code_exchanged", {
      clientId: ownerClientId,
      scopes: scopes.join(" "),
      ...documentLogFields,
    })
    return {
      access_token: accessToken,
      token_type: "Bearer",
      expires_in: ACCESS_TOKEN_TTL_S,
      refresh_token: refreshToken,
      scope: scopes.join(" "),
    }
  }

  /** RFC 6749 §6: the refresh token must have been issued to the
   *  authenticated client, and a requested scope may narrow but never
   *  widen the scope originally granted.
   *  https://www.rfc-editor.org/rfc/rfc6749#section-6 */
  const exchangeRefreshToken: OAuthProvider["exchangeRefreshToken"] = ({
    client,
    refreshToken,
    scopes,
    resource,
  }) => {
    const presenterClientId = client.client_id

    // Checked before the refresh token is consumed, for the same reason
    // as the code exchange: a wrong resource must not consume the token.
    assertResourceIsThisServer(resource, presenterClientId)
    const consumed = consumeRefreshToken({ token: refreshToken, client })

    if (consumed.status === "reuse") {
      // OAuth 2.1 rotation replay: the server cannot tell which presenter
      // is the attacker, so the whole grant dies — the owner re-consents
      // once. The error matches the plain-miss message on purpose: a
      // distinct one would tell an attacker the replay was noticed.
      purgeExpiredRevocations()
      revokeClientGrant(consumed.ownerClientId)
      oauthLogger.warn("oauth_refresh_token_reuse", {
        clientId: consumed.ownerClientId,
        ...(isRowOfClient(consumed.ownerClientId, client) ? {} : { presenterClientId }),
      })
      throw new OAuthError("invalid_grant", "Refresh token expired or invalid")
    }
    if (consumed.status === "not_found") {
      oauthLogger.warn("oauth_token_refresh_failed", {
        reason: "expired_or_invalid",
        clientId: presenterClientId,
      })
      throw new OAuthError("invalid_grant", "Refresh token expired or invalid")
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
        clientId: consumed.ownerClientId,
      })
      throw new OAuthError("invalid_scope", "Requested scope exceeds the granted scope")
    }
    const newRefreshToken = randomBytes(32).toString("hex")
    saveRefreshTokenAndMarkSignedIn({
      token: newRefreshToken,
      clientId: consumed.ownerClientId,
      scopes: grantedScopes,
    })
    const accessToken = issueAccessToken(consumed.ownerClientId, grantedScopes)

    oauthLogger.info("oauth_token_refreshed", {
      clientId: consumed.ownerClientId,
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
   *  4. whether the JWT was minted before its client's grants were revoked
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

    const revokedClient = selectRevokedClientStmt.get(payload.sub)

    // Rejects a token minted strictly before the revocation:
    // - without iat the token cannot be proven newer, so it counts as
    //   minted at 0 and is rejected;
    // - a token minted in the second `revoked_at` names passes, so a
    //   registered client that signs in again within that second keeps
    //   working. An attacker who refreshed in that same second keeps one
    //   access token until it expires; their refresh tokens are already
    //   deleted;
    // - for a sign-in with a metadata document, revokeClientGrant sets
    //   `revoked_at` one second ahead, so none of its tokens pass.
    if (revokedClient && (payload.iat ?? 0) < revokedClient.revoked_at) {
      oauthLogger.warn("oauth_token_rejected", {
        reason: "client_revoked",
        clientId: payload.sub,
      })
      throw new SdkOAuthError(OAuthErrorCode.InvalidToken, "Token has been revoked")
    }
    oauthLogger.debug("oauth_token_verified", {
      method: "jwt",
      clientId: payload.sub,
    })
    return {
      token,
      clientId: payload.sub,
      scopes: payload.scope ? payload.scope.split(" ") : [],
      expiresAt: payload.exp,
    }
  }

  /** A token shown to /revoke, and the client row it was issued for. */
  type PresentedToken =
    | { type: "refresh_token"; ownerClientId: string; storageKey: string }
    /** A refresh token that was already exchanged for a new one. */
    | { type: "used_refresh_token"; ownerClientId: string }
    | { type: "access_token"; ownerClientId: string }
    | { type: "unknown" }

  /** Only a currently-valid access JWT counts as an access token, so
   *  revoked_tokens never holds a refresh token or an arbitrary string in
   *  plaintext. */
  const identifyToken = (token: string): PresentedToken => {
    const storageKey = refreshTokenStorageKey(token)
    const liveRow = selectRefreshTokenStmt.get(storageKey)

    if (liveRow) return { type: "refresh_token", ownerClientId: liveRow.client_id, storageKey }
    const usedRow = selectConsumedRefreshTokenStmt.get(storageKey, DateTime.now().toUnixInteger())

    if (usedRow) return { type: "used_refresh_token", ownerClientId: usedRow.client_id }
    const accessClaims = verifyAccessJwt(token)

    if (accessClaims) return { type: "access_token", ownerClientId: accessClaims.sub }
    return { type: "unknown" }
  }

  const revokeAccessToken = (token: string): void => {
    purgeExpiredRevocations()
    insertRevokedTokenStmt.run(token, DateTime.now().toUnixInteger())
  }

  /** Revokes one token of any registered app, and returns what it revoked. */
  const revokeForRegisteredApp = (token: string): PresentedToken["type"] => {
    const presented = identifyToken(token)

    switch (presented.type) {
      case "refresh_token":
        // An app with a metadata document signs out only by itself.
        if (store.findDocumentUrl(presented.ownerClientId)) return "unknown"
        deleteRefreshTokenStmt.run(presented.storageKey)
        return "refresh_token"
      case "access_token":
        if (store.findDocumentUrl(presented.ownerClientId)) return "unknown"
        revokeAccessToken(token)
        return "access_token"
      case "used_refresh_token":
      case "unknown":
        return "unknown"
    }
  }

  /** Signs out an app with a metadata document, and returns what it revoked.
   *  - Only a token from a sign-in made with that document counts.
   *  - A refresh token ends the whole sign-in, one already used included.
   *    Someone else may have used it first, and the app's person would
   *    otherwise sign out while that someone keeps access.
   *  - An access token is revoked by itself. */
  const revokeForDocumentApp = ({
    documentUrl,
    token,
  }: {
    documentUrl: string
    token: string
  }): PresentedToken["type"] => {
    const presented = identifyToken(token)

    if (presented.type === "unknown") return "unknown"
    if (store.findDocumentUrl(presented.ownerClientId) !== documentUrl) return "unknown"

    if (presented.type === "access_token") {
      revokeAccessToken(token)
      return "access_token"
    }
    purgeExpiredRevocations()
    revokeClientGrant(presented.ownerClientId)
    oauthLogger.info("oauth_document_sign_out", { clientId: presented.ownerClientId, documentUrl })
    return presented.type
  }

  /** RFC 7009, how an app signs out. A token the app may not revoke changes
   *  nothing, and the app gets the same answer either way, so it learns nothing
   *  about a token that is not its own.
   *  https://www.rfc-editor.org/rfc/rfc7009 */
  const revokeToken: OAuthProvider["revokeToken"] = ({ client, token }) => {
    const tokenType =
      client.kind === "document"
        ? revokeForDocumentApp({ documentUrl: client.client_id, token })
        : revokeForRegisteredApp(token)
    oauthLogger.info("oauth_token_revoked", { clientId: client.client_id, tokenType })
  }

  /** Deletes a request that has expired or whose client can no longer be
   *  loaded, and returns undefined for it. */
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
    const { client: clientReference, ...requestFields } = pending
    const client =
      clientReference.kind === "document"
        ? clientReference
        : store.getClient(clientReference.client_id)

    // The client sweep deleted the registration after the request started,
    // or getClient refused the row because it has no secret.
    if (!client) {
      pendingRequests.delete(requestId)
      reqLogger.info("oauth_request_client_missing", { clientId: clientReference.client_id })
      return undefined
    }
    return { ...requestFields, client }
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
   *  who approved it and the code exchange records that on the client row, so
   *  only a consent the client itself redeems (it holds the redirect target and
   *  the PKCE verifier) changes the name its sessions carry. */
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
      client: toClientReference(pending.client),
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

  // This cleanup runs once per boot. registerClient repeats the client sweep
  // before each registration.
  store.sweepNeverSignedInClients()
  purgeExpiredRevocations()
  revokeGrantsOfUnlistedMemberSecrets()

  return {
    getClient: (clientId) => store.getClient(clientId),
    registerClient: (metadata) => store.registerClient(metadata),
    startAuthorization,
    getPendingRequest,
    approveRequest,
    denyRequest,
    exchangeAuthorizationCode,
    exchangeRefreshToken,
    revokeToken,
    verifyAccessToken,
    resolveApprovedBy: (clientId) => store.getApprovedBy(clientId),
  }
}
