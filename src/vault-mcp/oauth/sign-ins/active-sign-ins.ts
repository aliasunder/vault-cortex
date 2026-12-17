/** Starts, renews and ends a sign-in through its refresh tokens. They are in the
 *  database, so a sign-in survives a restart. */

import type Database from "better-sqlite3"
import { createHmac, randomBytes } from "node:crypto"
import { DateTime } from "luxon"
import type { OAuthTokens } from "@modelcontextprotocol/server"
import type { Logger } from "../../../logger.js"
import { REFRESH_TOKEN_KEY_PREFIX, type RefreshTokensStore } from "../db/refresh-tokens-store.js"
import type { RevocationsStore } from "../db/revocations-store.js"
import type { MemberApproval, SignInsStore } from "../db/sign-ins-store.js"
import { OAuthError } from "../utils/oauth-error.js"
import { ACCESS_TOKEN_TTL_S, type AccessTokens } from "./access-tokens.js"

// 60 days. Sliding (inactivity) expiry — each use rotates the token
// AND resets the countdown, so a daily user never sees it and a
// dormant client re-auths after 60 days. Bounds the blast radius of
// a leaked refresh token without inconveniencing active sessions.
const REFRESH_TOKEN_TTL_S = 60 * 24 * 60 * 60
// Prepended to the token before hashing. JWTs are signed with HMAC-SHA256
// under the same key (see jwt.ts), and the label keeps the two uses apart:
// no refresh-token storage key is ever computed over a JWT's signing input.
const REFRESH_TOKEN_KEY_LABEL = "refresh-token:"
// A consumed refresh token shown again gets the same message as an unknown one,
// because a different one would tell an attacker the replay was noticed.
const INVALID_REFRESH_TOKEN_MESSAGE = "Refresh token expired or invalid"

/** What a person approved for an app, once the app has redeemed its code. */
export type ApprovedSignIn = {
  appId: string
  appName: string | undefined
  scopes: string[]
  /** Null for MCP_AUTH_TOKEN. */
  approval: MemberApproval | null
}

type ConsumeRefreshTokenResult =
  | { status: "consumed"; signInId: string; scopes: string[]; storageKey: string }
  | { status: "reuse"; signInId: string }
  | { status: "not_found" }

/** A token shown to /revoke, and the sign-in it was issued for. */
type PresentedToken =
  | { type: "refresh_token"; signInId: string; storageKey: string }
  /** A refresh token that was already exchanged for a new one. */
  | { type: "consumed_refresh_token"; signInId: string }
  | { type: "access_token"; signInId: string }
  | { type: "unknown" }

export type ActiveSignIns = {
  startSignInFromCode: (approvedSignIn: ApprovedSignIn) => OAuthTokens
  exchangeRefreshToken: (params: {
    appId: string
    refreshToken: string
    scopes: ReadonlyArray<string> | undefined
    resource: URL | undefined
  }) => OAuthTokens
  revokeToken: (params: { appId: string; token: string }) => void
  endSignIn: (signInId: string) => void
}

const buildTokenResponse = ({
  accessToken,
  refreshToken,
  scopes,
}: {
  accessToken: string
  refreshToken: string
  scopes: ReadonlyArray<string>
}): OAuthTokens => {
  return {
    access_token: accessToken,
    token_type: "Bearer",
    expires_in: ACCESS_TOKEN_TTL_S,
    refresh_token: refreshToken,
    scope: scopes.join(" "),
  }
}

export const createActiveSignIns = ({
  authToken,
  db,
  signIns,
  refreshTokens,
  revocations,
  accessTokens,
  oauthLogger,
}: {
  authToken: string
  /** The connection the three stores were built on, so a transaction here covers
   *  what all of them write. */
  db: Database.Database
  signIns: SignInsStore
  refreshTokens: RefreshTokensStore
  revocations: RevocationsStore
  accessTokens: AccessTokens
  oauthLogger: Logger
}): ActiveSignIns => {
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
      refreshTokens.deleteExpiredTokens(now.toUnixInteger())
      refreshTokens.deleteExpiredConsumedTokens(now.toUnixInteger())
      refreshTokens.addToken({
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

  const startSignInFromCode: ActiveSignIns["startSignInFromCode"] = ({
    appId,
    appName,
    scopes,
    approval,
  }) => {
    const refreshToken = randomBytes(32).toString("hex")
    const signInId = saveSignIn({ appId, refreshToken, scopes, approval })
    const accessToken = accessTokens.issueAccessToken(signInId, scopes)

    oauthLogger.info("oauth_code_exchanged", {
      clientId: appId,
      signInId,
      clientName: appName ?? null,
      scopes: scopes.join(" "),
    })
    return buildTokenResponse({ accessToken, refreshToken, scopes })
  }

  /** Ends a sign-in: deletes its refresh tokens, the consumed ones included, and
   *  sets a cutoff that refuses every access token issued for it.
   *  - One transaction, because a partial write would leave the refresh tokens
   *    deleted and the access tokens still valid.
   *  - A token records only the second it was minted in, and verifyAccessToken
   *    refuses one minted before the cutoff, so the cutoff is the next second. No
   *    later token meets it: an ended sign-in gets no more, and signing in again
   *    makes a new one.
   *  - The row stays, so its approval is cleared. A start after its member is
   *    removed would otherwise end the sign-in again.
   *  - Given the ID of a registration from an earlier version, it ends every
   *    sign-in kept under that registration. */
  const endSignIn = db.transaction((signInId: string): void => {
    refreshTokens.deleteTokensBySignIn(signInId)
    refreshTokens.deleteConsumedTokensBySignIn(signInId)
    revocations.setSignInCutoff(signInId, DateTime.now().toUnixInteger() + 1)
    signIns.clearApproval(signInId)
  })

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
      refreshTokens.deleteToken(storageKey)
      refreshTokens.addConsumedToken({ storageKey, signInId, expiresAt })
    },
  )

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

    const row = refreshTokens.findToken(storageKey)

    if (row && signIns.findTokenOwner(row.client_id)?.appId === appId) {
      if (row.expires_at < nowSeconds) {
        // An expired token was never presentable again, so its deletion
        // needs no consumed record — a later replay is a plain miss.
        refreshTokens.deleteToken(storageKey)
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
    const consumedRow = refreshTokens.findUnexpiredConsumedToken(storageKey, nowSeconds)

    if (consumedRow) {
      return { status: "reuse", signInId: consumedRow.client_id }
    }
    return { status: "not_found" }
  }

  /** RFC 6749 §6: the refresh token must have been issued to the app that
   *  sends it, and a requested scope may narrow but never widen the scope
   *  originally granted.
   *  https://www.rfc-editor.org/rfc/rfc6749#section-6 */
  const exchangeRefreshToken: ActiveSignIns["exchangeRefreshToken"] = ({
    appId,
    refreshToken,
    scopes,
    resource,
  }) => {
    // Checked before the refresh token is consumed, so a wrong resource leaves
    // the token usable.
    accessTokens.assertResourceIsThisServer(resource, appId)
    const consumed = consumeRefreshToken({ token: refreshToken, appId })

    if (consumed.status === "reuse") {
      // OAuth 2.1 rotation replay: the server cannot tell which presenter
      // is the attacker, so the whole sign-in ends — its person approves the
      // app once more.
      accessTokens.purgeExpiredRevocations()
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
      // A widening request consumes the token (misbehaving client), so the app
      // has to sign in again. Delete the consumed record so a retry is a plain
      // miss, not a reuse signal.
      refreshTokens.deleteConsumedToken(consumed.storageKey)
      oauthLogger.warn("oauth_token_refresh_failed", {
        reason: "scope_exceeds_grant",
        clientId: appId,
        signInId: consumed.signInId,
      })
      throw new OAuthError("invalid_scope", "Requested scope exceeds the granted scope")
    }
    const newRefreshToken = randomBytes(32).toString("hex")

    // The old token was consumed in a transaction of its own. After a crash
    // between the two, a retry counts as reuse and the person signs in again.
    saveRefreshToken({
      token: newRefreshToken,
      signInId: consumed.signInId,
      scopes: grantedScopes,
    })
    const accessToken = accessTokens.issueAccessToken(consumed.signInId, grantedScopes)

    oauthLogger.info("oauth_token_refreshed", {
      clientId: appId,
      signInId: consumed.signInId,
      scopes: grantedScopes.join(" "),
    })
    return buildTokenResponse({
      accessToken,
      refreshToken: newRefreshToken,
      scopes: grantedScopes,
    })
  }

  /** Only a currently-valid access JWT counts as an access token, so
   *  revoked_tokens never holds a refresh token or an arbitrary string in
   *  plaintext. */
  const identifyToken = (token: string): PresentedToken => {
    const storageKey = refreshTokenStorageKey(token)
    const liveRow = refreshTokens.findToken(storageKey)

    if (liveRow) return { type: "refresh_token", signInId: liveRow.client_id, storageKey }
    const consumedRow = refreshTokens.findUnexpiredConsumedToken(
      storageKey,
      DateTime.now().toUnixInteger(),
    )

    if (consumedRow) return { type: "consumed_refresh_token", signInId: consumedRow.client_id }
    const accessClaims = accessTokens.verifyAccessJwt(token)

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
      accessTokens.revokeAccessToken(token)
      return presented
    }

    if (!owner.mayHoldSeveralSignIns) {
      accessTokens.purgeExpiredRevocations()
      endSignIn(presented.signInId)
      return presented
    }

    // The owner is a registration from an earlier version. Its other sign-ins have
    // to stay connected, so a live token ends by itself. A consumed one doesn't
    // say which of them it came from.
    if (presented.type === "consumed_refresh_token") return { type: "unknown" }
    refreshTokens.deleteToken(presented.storageKey)
    return presented
  }

  /** RFC 7009, how an app signs out. The app gets the same answer whatever its
   *  token stood for, so it learns nothing about a token that is not its own.
   *  https://www.rfc-editor.org/rfc/rfc7009 */
  const revokeToken: ActiveSignIns["revokeToken"] = ({ appId, token }) => {
    const revoked = revokePresentedToken({ appId, token })
    oauthLogger.info("oauth_token_revoked", {
      clientId: appId,
      ...(revoked.type === "unknown" ? {} : { signInId: revoked.signInId }),
      tokenType: revoked.type,
    })
  }

  return { startSignInFromCode, exchangeRefreshToken, revokeToken, endSignIn }
}
