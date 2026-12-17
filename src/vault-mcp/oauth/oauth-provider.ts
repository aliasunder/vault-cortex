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

import { createHash, createHmac, randomUUID, randomBytes } from "node:crypto"
import { DateTime } from "luxon"
import type { OAuthClientMetadata, OAuthTokens } from "@modelcontextprotocol/server"
import { safeEqual } from "../../auth.js"
import { openOAuthDatabase } from "./db/oauth-database.js"
import { createRefreshTokensStore } from "./db/refresh-tokens-store.js"
import { createRegistrationsStore, type RegisteredClient } from "./db/registrations-store.js"
import { createRevocationsStore } from "./db/revocations-store.js"
import { createSignInsStore, type MemberApproval } from "./db/sign-ins-store.js"
import { createAccessTokens, VAULT_SCOPE, type AccessTokens } from "./sign-ins/access-tokens.js"
import { createActiveSignIns, type ActiveSignIns } from "./sign-ins/active-sign-ins.js"
import { OAuthError } from "./utils/oauth-error.js"
import type { Logger } from "../../logger.js"
import type { MemberSecret } from "../config.js"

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

// Prepended to a member secret before hashing, for the same reason:
// a fingerprint never equals a refresh-token key or a JWT signature.
const MEMBER_SECRET_FINGERPRINT_LABEL = "member-secret:"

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
  exchangeRefreshToken: ActiveSignIns["exchangeRefreshToken"]
  revokeToken: ActiveSignIns["revokeToken"]
  /** Reads the bearer token of an MCP request. Its `clientId` is the sign-in's
   *  ID, or "static" for MCP_AUTH_TOKEN. */
  verifyAccessToken: AccessTokens["verifyAccessToken"]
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
  const db = openOAuthDatabase(dbPath, oauthLogger)
  const registrations = createRegistrationsStore(db, oauthLogger)
  const signIns = createSignInsStore(db)
  const refreshTokens = createRefreshTokensStore(db)
  const revocations = createRevocationsStore(db)
  const accessTokens = createAccessTokens({ authToken, serverUrl, revocations, oauthLogger })
  const activeSignIns = createActiveSignIns({
    authToken,
    db,
    signIns,
    refreshTokens,
    revocations,
    accessTokens,
    oauthLogger,
  })
  const pendingRequests = new Map<string, PendingAuthRequest>()

  // Only a consent approved with MCP_AUTH_TOKEN or a member secret
  // adds a code, so this Map grows only with unredeemed sign-ins by people
  // holding one of them. Unlike pendingRequests, it needs no purge of
  // expired entries.
  const authCodes = new Map<string, StoredAuthCode>()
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
      activeSignIns.endSignIn(ownerId)
    }

    const unlistedNames = new Set(unlistedApprovals.map(({ name }) => name))
    oauthLogger.info("oauth_member_grants_revoked", {
      names: [...unlistedNames],
      endedSignInCount: unlistedApprovals.length,
    })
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
    accessTokens.assertResourceIsThisServer(resource, app.id)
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
    accessTokens.assertResourceIsThisServer(resource, appId)
    authCodes.delete(code)
    return activeSignIns.startSignInFromCode({
      appId,
      appName: stored.app.name,
      scopes: stored.params.scopes,
      approval: stored.approval,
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
  accessTokens.purgeExpiredRevocations()
  endSignInsOfUnlistedMemberSecrets()

  return {
    getClient: (clientId) => registrations.getClient(clientId),
    registerClient: (metadata) => registrations.registerClient(metadata),
    startAuthorization,
    getPendingRequest,
    approveRequest,
    denyRequest,
    exchangeAuthorizationCode,
    exchangeRefreshToken: activeSignIns.exchangeRefreshToken,
    revokeToken: activeSignIns.revokeToken,
    verifyAccessToken: accessTokens.verifyAccessToken,
    resolveApprovedBy: (signInId) => signIns.getApprovedBy(signInId),
  }
}
