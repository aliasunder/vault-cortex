/** Holds consent requests (the sign-in requests that wait for a person's approval)
 *  and the codes an approval turns them into. Both are kept in memory only, so a
 *  restart ends them. */

import { createHash, randomBytes, randomUUID } from "node:crypto"
import { DateTime } from "luxon"
import { safeEqual } from "../../../auth.js"
import type { Logger } from "../../../logger.js"
import type { SignInApproval } from "../db/sign-ins-store.js"
import { OAuthError } from "../utils/oauth-error.js"
import { VAULT_SCOPE, type AccessTokens } from "./access-tokens.js"
import type { ApprovedSignIn } from "./active-sign-ins.js"
import type { MemberApprovals } from "./member-approvals.js"

// 10 minutes — OAuth spec recommends short auth code lifetimes.
const AUTH_CODE_TTL_S = 10 * 60
// 10 minutes for the user to approve a consent request before it expires.
const PENDING_REQUEST_TTL_S = 10 * 60
// Caps the JSON size of what a consent request keeps: its parameters and its
// app's ID, name and publisher. Real clients send under 2 KB, and a JWT used as
// `state` can reach about 4 KB. Without the cap, anyone could make a held
// request keep up to 100 KB, the default body limit of the express.urlencoded
// parser that oauth-routes.ts puts on /authorize.
const MAX_PENDING_REQUEST_BYTES = 8 * 1024
// Bounds the memory all held requests take together.
// - 20,000 requests of the largest size were measured at up to 345 MB of heap.
// - That fits the 2 GB tiers the hosted deploy guides recommend. A server with
//   the search models loaded, the most sessions MAX_MCP_SESSIONS allows
//   (mcp-core/session-handler.ts) and this many requests used about 1.1 GB.
const MAX_PENDING_REQUESTS = 20_000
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
type HeldSignInParams = Omit<SignInRequest, "resource"> & { scopes: string[] }

type PendingRequest = {
  app: SignInApp
  params: HeldSignInParams
  expiresAt: DateTime
}

type StoredAuthCode = {
  /** The sign-in gets its database row only when the app redeems this code. */
  approvedSignIn: ApprovedSignIn
  codeChallenge: string
  expiresAt: DateTime
}

/** What a consent submission's token did: approved the request, or matched
 *  neither MCP_AUTH_TOKEN nor a member secret. */
type ConsentOutcome = { status: "approved"; code: string } | { status: "wrong_token" }

/** What an app sends to exchange its code for tokens. */
export type CodeExchangeRequest = {
  appId: string
  code: string
  codeVerifier: string
  resource: URL | undefined
}

export type PendingSignIns = {
  startAuthorization: (params: { app: SignInApp; request: SignInRequest }) => string
  getPendingRequest: (requestId: string, logger: Logger) => PendingRequest | undefined
  approveRequest: (
    params: { requestId: string; submittedToken: string },
    logger: Logger,
  ) => ConsentOutcome
  denyRequest: (requestId: string) => void
  redeemCode: (request: CodeExchangeRequest) => ApprovedSignIn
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

/** The member's name for the consent log line, or undefined for the server's
 *  token, so the line leaves the field out. */
const approvingMemberName = (approval: SignInApproval): string | undefined => {
  switch (approval.approver) {
    case "server_token":
      return undefined
    case "member":
      return approval.name
    default: {
      const unhandledApproval: never = approval
      throw new Error(`unhandled sign-in approver: ${JSON.stringify(unhandledApproval)}`)
    }
  }
}

export const createPendingSignIns = ({
  accessTokens,
  memberApprovals,
  oauthLogger,
}: {
  accessTokens: AccessTokens
  memberApprovals: MemberApprovals
  oauthLogger: Logger
}): PendingSignIns => {
  // Iterates oldest first, because a Map keeps insertion order and
  // startAuthorization sets each request once, under a fresh ID.
  const pendingRequests = new Map<string, PendingRequest>()

  // Iterates oldest first, as pendingRequests does. Only a consent approved
  // with MCP_AUTH_TOKEN or a member secret adds a code, so it needs no limit on
  // its size.
  const authCodes = new Map<string, StoredAuthCode>()

  const isPendingRequestExpired = (pending: PendingRequest): boolean => {
    return pending.expiresAt < DateTime.now()
  }

  const purgeExpiredPendingRequests = (): void => {
    const pendingCountBefore = pendingRequests.size

    // Every request gets the same TTL, so the expired requests come first and
    // the walk stops at the first live one. Without the early stop, each new
    // request would walk the whole Map.
    for (const [requestId, pending] of pendingRequests) {
      if (!isPendingRequestExpired(pending)) break
      pendingRequests.delete(requestId)
    }
    const purgedRequestCount = pendingCountBefore - pendingRequests.size

    if (purgedRequestCount === 0) return
    oauthLogger.info("oauth_pending_requests_purged", { purgedRequestCount })
  }

  /** Drops the codes no app redeemed in time. As in purgeExpiredPendingRequests,
   *  the expired ones come first. */
  const purgeExpiredAuthCodes = (): void => {
    const codeCountBefore = authCodes.size

    for (const [code, stored] of authCodes) {
      if (stored.expiresAt >= DateTime.now()) break
      authCodes.delete(code)
    }
    const purgedCodeCount = codeCountBefore - authCodes.size

    if (purgedCodeCount === 0) return
    oauthLogger.info("oauth_auth_codes_purged", { purgedCodeCount })
  }

  /** Makes room for one more request. A person who answers a dropped request gets
   *  the page in pages/closed-request-page.ts and starts the sign-in again from
   *  their app. */
  const dropOldestPendingRequestIfFull = (): void => {
    if (pendingRequests.size < MAX_PENDING_REQUESTS) return

    const [oldestRequestId] = pendingRequests.keys()

    if (!oldestRequestId) throw new Error("a full request Map has no first key")

    pendingRequests.delete(oldestRequestId)
    oauthLogger.warn("oauth_pending_request_dropped", { requestId: oldestRequestId })
  }

  /** Every request is granted VAULT_SCOPE, whatever scope it names. The grant
   *  is set here, before the request is stored, so the code exchange and every
   *  later refresh read the same value. */
  const startAuthorization: PendingSignIns["startAuthorization"] = ({ app, request }) => {
    // /authorize needs no sign-in. Its rate limit bounds how fast requests
    // arrive. This purge keeps expired requests from piling up, and it runs
    // before the checks below, so a request they refuse purges too.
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

    // - A full Map drops its oldest request and never refuses the new one, so it
    //   can't keep a person from starting a sign-in.
    // - The drop runs after the checks above, so a refused request drops nothing.
    dropOldestPendingRequestIfFull()
    pendingRequests.set(requestId, {
      // The copy must cover every string of `heldRequest`:
      // - `app` is the caller's object. A later change to that object must not
      //   change the app the person is asked to approve.
      // - V8 can keep a parameter as a slice of the request body it was read
      //   from, and a slice keeps the whole body in memory. The size cap counts
      //   only the parameter.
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

  /** Deletes a request that has expired, and returns undefined for it. */
  const getPendingRequest = (requestId: string, reqLogger: Logger): PendingRequest | undefined => {
    const pending = pendingRequests.get(requestId)

    if (!pending) return undefined
    if (isPendingRequestExpired(pending)) {
      pendingRequests.delete(requestId)
      reqLogger.info("oauth_request_expired")
      return undefined
    }
    return pending
  }

  /** Issues the code when the submitted token may approve. A wrong token
   *  leaves the request pending, so the person can try again. The code carries
   *  who approved it, and only the app can redeem it (the app holds the
   *  redirect target and the PKCE verifier), so no one else can start a sign-in under
   *  that name. */
  const approveRequest: PendingSignIns["approveRequest"] = (
    { requestId, submittedToken },
    reqLogger,
  ) => {
    const pending = getPendingRequest(requestId, reqLogger)

    // consent-decision-handler.ts looked the request up earlier in the same
    // synchronous handler, so this runs only when the TTL lapses between the two
    // lookups. http/middleware/error-handler.ts then answers 500.
    if (!pending) {
      reqLogger.warn("oauth_consent_approve_failed", {
        reason: "no_pending_request",
      })
      throw new Error("No pending request")
    }
    const tokenMatch = memberApprovals.matchConsentToken(submittedToken)

    if (tokenMatch.status === "wrong_token") return { status: "wrong_token" }
    pendingRequests.delete(requestId)
    purgeExpiredAuthCodes()

    const code = randomBytes(32).toString("hex")
    authCodes.set(code, {
      approvedSignIn: {
        appId: pending.app.id,
        appName: pending.app.name,
        scopes: pending.params.scopes,
        approval: tokenMatch.approval,
      },
      codeChallenge: pending.params.codeChallenge,
      expiresAt: DateTime.now().plus({ seconds: AUTH_CODE_TTL_S }),
    })
    const approvedBy = approvingMemberName(tokenMatch.approval)
    reqLogger.info("oauth_consent_approved", { approvedBy })
    return { status: "approved", code }
  }

  const denyRequest = (requestId: string): void => {
    pendingRequests.delete(requestId)
  }

  /** Returns what was approved with a code, and uses the code up.
   *  - The code must have been issued to the app that sends it
   *    (https://www.rfc-editor.org/rfc/rfc6749#section-4.1.3), which is checked
   *    before anything that would tell another app the code exists.
   *  - The token request's `redirect_uri` is not compared, because OAuth 2.1
   *    removed it. PKCE already stops an authorization code injected by an
   *    attacker, and /authorize accepts only S256 challenges.
   *    https://datatracker.ietf.org/doc/html/draft-ietf-oauth-v2-1-13#section-10.2
   *  - The code is consumed only after every check of the request passes, so a
   *    refused request leaves it for the app it was issued to. */
  const redeemCode: PendingSignIns["redeemCode"] = ({ appId, code, codeVerifier, resource }) => {
    const stored = authCodes.get(code)

    if (!stored || stored.expiresAt < DateTime.now()) {
      oauthLogger.warn("oauth_code_exchange_failed", {
        reason: "expired_or_invalid",
      })
      throw new OAuthError("invalid_grant", INVALID_AUTH_CODE_MESSAGE)
    }

    if (stored.approvedSignIn.appId !== appId) {
      oauthLogger.warn("oauth_code_exchange_failed", {
        reason: "issued_to_another_client",
        clientId: stored.approvedSignIn.appId,
        presenterClientId: appId,
      })
      throw new OAuthError("invalid_grant", INVALID_AUTH_CODE_MESSAGE)
    }

    if (!verifierMatchesChallenge({ codeVerifier, codeChallenge: stored.codeChallenge })) {
      oauthLogger.warn("oauth_code_exchange_failed", {
        reason: "wrong_verifier",
        clientId: appId,
      })
      throw new OAuthError("invalid_grant", "code_verifier does not match the challenge")
    }
    accessTokens.assertResourceIsThisServer(resource, appId)
    authCodes.delete(code)
    return stored.approvedSignIn
  }

  return { startAuthorization, getPendingRequest, approveRequest, denyRequest, redeemCode }
}
