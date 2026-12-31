/** Starts, renews and ends a sign-in through its refresh tokens. They are in the
 *  database, so a sign-in survives a restart. */

import type Database from "better-sqlite3"
import { createHmac, randomBytes } from "node:crypto"
import { DateTime } from "luxon"
import type { OAuthTokens } from "@modelcontextprotocol/server"
import type { Logger } from "../../../logger.js"
import { isGuessableToken } from "../../config.js"
import { REFRESH_TOKEN_KEY_PREFIX, type RefreshTokensStore } from "../db/refresh-tokens-store.js"
import type { SignInApproval, SignInDate, SignInsStore } from "../db/sign-ins-store.js"
import { OAuthError } from "../utils/oauth-error.js"
import { ACCESS_TOKEN_TTL_S, type AccessTokens } from "./access-tokens.js"

// 60 days. Sliding (inactivity) expiry — each use rotates the token
// AND resets the countdown, so a daily user never sees it and a
// dormant client re-auths after 60 days. Bounds the blast radius of
// a leaked refresh token without inconveniencing active sessions.
// listSignIns works out the last renewal from this value, so changing it
// misdates sign-ins until their next renewal.
const REFRESH_TOKEN_TTL_S = 60 * 24 * 60 * 60
// Prepended to the token before hashing. Access-token JWTs are signed with
// HMAC-SHA256 under the same key, MCP_AUTH_TOKEN (see jwt.ts), and the label
// keeps the two uses apart: no refresh-token storage key is ever computed over
// a JWT's signing input.
const REFRESH_TOKEN_KEY_LABEL = "refresh-token:"
// The text hashed under MCP_AUTH_TOKEN to make that token's fingerprint. It equals
// no labelled refresh token, no labelled member secret (member-approvals.ts) and no
// JWT's signing input, the other values hashed under the same key.
const SERVER_TOKEN_FINGERPRINT_LABEL = "server-token"
// A consumed refresh token shown again gets the same message as an unknown one,
// because a different one would tell an attacker the replay was noticed.
const INVALID_REFRESH_TOKEN_MESSAGE = "Refresh token expired or invalid"

/** What a person approved for an app. */
export type ApprovedSignIn = {
  appId: string
  appName: string | undefined
  scopes: string[]
  approval: SignInApproval
}

/** A sign-in as the owner sees it on the sign-ins page. */
export type ListedSignIn = {
  id: string
  /** The ID the app registered with, or its metadata document's address. */
  appId: string
  appName: string | undefined
  date: SignInDate | undefined
  /** The member who approved it, or undefined for MCP_AUTH_TOKEN. */
  approvedBy: string | undefined
  lastRenewedAt: DateTime
  /** How many sign-ins end with this one. An app's registration from an earlier
   *  version can hold several. */
  signInCount: number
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
  startSignIn: (approvedSignIn: ApprovedSignIn) => OAuthTokens
  exchangeRefreshToken: (params: {
    appId: string
    refreshToken: string
    scopes: ReadonlyArray<string> | undefined
    resource: URL | undefined
  }) => OAuthTokens
  revokeToken: (params: { appId: string; token: string }) => void
  endSignIn: (signInId: string) => void
  listSignIns: () => ReadonlyArray<ListedSignIn>
  signOut: (signInIds: ReadonlyArray<string>, logger: Logger) => ReadonlyArray<ListedSignIn>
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
  accessTokens,
  oauthLogger,
}: {
  authToken: string
  /** The connection every store was built on, so a transaction here also covers
   *  what accessTokens writes. */
  db: Database.Database
  signIns: SignInsStore
  refreshTokens: RefreshTokensStore
  accessTokens: AccessTokens
  oauthLogger: Logger
}): ActiveSignIns => {
  /** Marks a refresh token with the MCP_AUTH_TOKEN it was saved under. After that
   *  token changes, the row stays until it expires and nothing else tells it from
   *  one that still works. A token short enough to guess gets no fingerprint,
   *  because anyone with a copy of the database could test guesses against it. */
  const serverTokenFingerprint = isGuessableToken(authToken)
    ? undefined
    : createHmac("sha256", authToken).update(SERVER_TOKEN_FINGERPRINT_LABEL).digest("hex")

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
        serverTokenFingerprint,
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
   *  and returns its ID and first access token.
   *  - One transaction, so a sign-in is never left without a token, or a token
   *    without the sign-in that names its approver. better-sqlite3 runs a
   *    transaction called inside another as a savepoint.
   *  - The access token is made before saveRefreshToken stamps the sign-in, so the
   *    stamp is never earlier than the token (see revokeAccessTokensOfSignIn). */
  const saveSignIn = db.transaction(
    (
      { appId, appName, scopes, approval }: ApprovedSignIn,
      refreshToken: string,
    ): { signInId: string; accessToken: string } => {
      const signInId = signIns.addSignIn({ appId, appName, approval })
      const accessToken = accessTokens.issueAccessToken(signInId, scopes)
      saveRefreshToken({ token: refreshToken, signInId, scopes })
      return { signInId, accessToken }
    },
  )

  const startSignIn: ActiveSignIns["startSignIn"] = (approvedSignIn) => {
    const { appId, appName, scopes } = approvedSignIn
    const refreshToken = randomBytes(32).toString("hex")
    const { signInId, accessToken } = saveSignIn(approvedSignIn, refreshToken)

    oauthLogger.info("oauth_code_exchanged", {
      clientId: appId,
      signInId,
      clientName: appName ?? null,
      scopes: scopes.join(" "),
    })
    return buildTokenResponse({ accessToken, refreshToken, scopes })
  }

  /** Ends a sign-in: deletes its refresh tokens, the consumed ones included, and
   *  revokes every access token issued for it.
   *  - One transaction, because a partial write would leave the refresh tokens
   *    deleted and the access tokens still valid.
   *  - The row stays, so its approval is cleared. Otherwise
   *    endSignInsOfUnlistedMemberSecrets would find the removed member's approval
   *    at every later boot and end the sign-in again.
   *  - Given the ID of a registration from an earlier version, it ends every
   *    sign-in kept under that registration. */
  const endSignIn = db.transaction((signInId: string): void => {
    refreshTokens.deleteTokensBySignIn(signInId)
    refreshTokens.deleteConsumedTokensBySignIn(signInId)
    accessTokens.revokeAccessTokensOfSignIn(signInId)
    signIns.clearApproval(signInId)
  })

  /** Ends sign-ins after removing the expired revocations. Each ending adds one,
   *  and without this the old ones would stay until the next boot. */
  const purgeAndEndSignIns = (signInIds: ReadonlyArray<string>): void => {
    accessTokens.purgeExpiredRevocations()

    for (const signInId of signInIds) {
      endSignIn(signInId)
    }
  }

  const listRenewableSignIns = () => {
    return signIns.listRenewableSignIns({
      nowSeconds: DateTime.now().toUnixInteger(),
      serverTokenFingerprint,
    })
  }

  /** Removes a refresh token of a registration from an earlier version, used or not,
   *  and ends the registration when none of its sign-ins can renew.
   *  - While another sign-in can renew, the registration stays on the owner's list,
   *    and signing it out there refuses every access token issued for it.
   *  - With none left it is off the list, and an access token issued before would
   *    work on for hours with nothing to end it.
   *  - One transaction, because a partial write would leave exactly that. */
  const removeTokenOfRegistration = db.transaction(
    ({ registrationId, storageKey }: { registrationId: string; storageKey: string }): void => {
      refreshTokens.deleteToken(storageKey)
      refreshTokens.deleteConsumedToken(storageKey)
      const canRenew = listRenewableSignIns().some(({ ownerId }) => ownerId === registrationId)

      if (!canRenew) purgeAndEndSignIns([registrationId])
    },
  )

  /** Ends a sign-in whose app asked to renew with a wider scope. Its refresh token
   *  is used up already, so the app has to sign in again, and its access token
   *  would otherwise work on for hours with nothing left to list or renew.
   *
   *  A registration from an earlier version may hold other sign-ins, which have to
   *  stay connected. There the record of the used token goes too, because with it a
   *  retry would count as a replay and end them all. */
  const endRefusedSignIn = (signInId: string, storageKey: string): void => {
    if (signIns.findTokenOwner(signInId)?.mayHoldSeveralSignIns) {
      removeTokenOfRegistration({ registrationId: signInId, storageKey })
      return
    }
    purgeAndEndSignIns([signInId])
  }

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
    const isUnusedTokenOfThisApp = row && signIns.findTokenOwner(row.signInId)?.appId === appId

    if (isUnusedTokenOfThisApp) {
      if (row.expiresAt < nowSeconds) {
        // An expired token was never presentable again, so its deletion
        // needs no consumed record — a later replay is a plain miss.
        refreshTokens.deleteToken(storageKey)
        return { status: "not_found" }
      }
      consumeLiveRefreshRow({
        storageKey,
        signInId: row.signInId,
        expiresAt: row.expiresAt,
      })
      return {
        status: "consumed",
        signInId: row.signInId,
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
      return { status: "reuse", signInId: consumedRow.signInId }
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
      purgeAndEndSignIns([consumed.signInId])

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
      endRefusedSignIn(consumed.signInId, consumed.storageKey)
      oauthLogger.warn("oauth_token_refresh_failed", {
        reason: "scope_exceeds_grant",
        clientId: appId,
        signInId: consumed.signInId,
      })
      throw new OAuthError("invalid_scope", "Requested scope exceeds the granted scope")
    }
    const newRefreshToken = randomBytes(32).toString("hex")

    // Made before the save stamps the sign-in, so the stamp is never earlier than it.
    const accessToken = accessTokens.issueAccessToken(consumed.signInId, grantedScopes)

    // The old token was consumed in a transaction of its own. After a crash
    // between the two, a retry counts as reuse and the person signs in again.
    saveRefreshToken({
      token: newRefreshToken,
      signInId: consumed.signInId,
      scopes: grantedScopes,
    })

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

  /** Only a currently-valid access JWT counts as an access token. A revoked
   *  access token is stored in revoked_tokens as it is, so this keeps a refresh
   *  token or an arbitrary string out of that table. */
  const identifyToken = (token: string): PresentedToken => {
    const storageKey = refreshTokenStorageKey(token)
    const liveRow = refreshTokens.findToken(storageKey)

    if (liveRow) return { type: "refresh_token", signInId: liveRow.signInId, storageKey }
    const consumedRow = refreshTokens.findUnexpiredConsumedToken(
      storageKey,
      DateTime.now().toUnixInteger(),
    )

    if (consumedRow) return { type: "consumed_refresh_token", signInId: consumedRow.signInId }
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

    // Only an app's registration from an earlier version may hold several sign-ins.
    if (!owner.mayHoldSeveralSignIns) {
      purgeAndEndSignIns([presented.signInId])
      return presented
    }

    // The registration's other sign-ins have to stay connected, so only the live
    // token shown is removed. A consumed one doesn't say which of them it came from.
    if (presented.type === "consumed_refresh_token") return { type: "unknown" }
    removeTokenOfRegistration({
      registrationId: presented.signInId,
      storageKey: presented.storageKey,
    })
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

  const listSignIns: ActiveSignIns["listSignIns"] = () => {
    return listRenewableSignIns().map((signIn) => ({
      id: signIn.ownerId,
      appId: signIn.appId,
      appName: signIn.appName,
      date: signIn.date,
      approvedBy: signIn.approvedBy,
      // The signed_in_at column of a registration also moves when its app signs in
      // anew, so the date comes from the token itself.
      lastRenewedAt: DateTime.fromSeconds(signIn.newestExpiresAt).minus({
        seconds: REFRESH_TOKEN_TTL_S,
      }),
      // Each renewal replaces a sign-in's refresh token, so every unused token is
      // one sign-in.
      signInCount: signIn.refreshTokenCount,
    }))
  }

  /** Ends the sign-ins the owner chose and returns the ones it ended. An ID that
   *  listSignIns does not return changes nothing: it already ended, or it names no
   *  sign-in. */
  const signOut: ActiveSignIns["signOut"] = (signInIds, logger) => {
    const chosenSignIns = listSignIns().filter(({ id }) => signInIds.includes(id))

    if (chosenSignIns.length === 0) return []
    const chosenSignInIds = chosenSignIns.map(({ id }) => id)
    purgeAndEndSignIns(chosenSignInIds)
    logger.info("oauth_signed_out_by_owner", { signInIds: chosenSignInIds })
    return chosenSignIns
  }

  return { startSignIn, exchangeRefreshToken, revokeToken, endSignIn, listSignIns, signOut }
}
