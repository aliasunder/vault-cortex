/** Issues, checks and revokes access tokens, which are only ever for this server.
 *  Each is an HS256 JWT, so the Lambda authorizer can check one too. */

import { DateTime } from "luxon"
// SdkOAuthError is for the bearer check on /mcp (see verifyAccessToken). Every
// sign-in endpoint refuses with the project's own OAuthError.
import { OAuthError as SdkOAuthError, OAuthErrorCode } from "@modelcontextprotocol/server"
import type { AuthInfo } from "@modelcontextprotocol/server"
import { canonicalResourceUri, safeEqual, tokenBindingForServer } from "../../../auth.js"
import { signJwt, verifyJwt, type JwtPayload } from "../../../jwt.js"
import type { Logger } from "../../../logger.js"
import type { RevocationsStore } from "../db/revocations-store.js"
import type { SignInsStore } from "../db/sign-ins-store.js"
import { OAuthError } from "../utils/oauth-error.js"

// 6 hours
export const ACCESS_TOKEN_TTL_S = 6 * 60 * 60
// The server has only this scope. Every new sign-in is granted it (see
// startAuthorization in pending-sign-ins.ts), the static token carries it (see
// verifyAccessToken), and the metadata advertises it as scopes_supported.
export const VAULT_SCOPE = "vault" as const

export type AccessTokens = {
  assertResourceIsThisServer: (resource: URL | undefined, appId: string) => void
  issueAccessToken: (signInId: string, scopes: string[]) => string
  /** Checks the signature, expiry, issuer and audience, but not whether the token
   *  was revoked, or its sign-in ended or is not stored. verifyAccessToken checks
   *  those too. */
  verifyAccessJwt: (token: string) => JwtPayload | null
  verifyAccessToken: (token: string) => Promise<AuthInfo>
  purgeExpiredRevocations: () => void
  revokeAccessToken: (token: string) => void
  revokeAccessTokensOfSignIn: (signInId: string) => void
}

export const createAccessTokens = ({
  authToken,
  serverUrl,
  signIns,
  revocations,
  oauthLogger,
}: {
  authToken: string
  serverUrl: URL
  signIns: Pick<SignInsStore, "isStored" | "getLastSignedInAt">
  revocations: RevocationsStore
  oauthLogger: Logger
}): AccessTokens => {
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

  const verifyAccessJwt = (token: string): JwtPayload | null => {
    return verifyJwt({
      token,
      secret: authToken,
      expectedIssuer: issuer,
      expectedAudience: audience,
    })
  }

  /** Checks in order:
   *  1. MCP_AUTH_TOKEN itself sent as the bearer token
   *  2. the list of revoked tokens
   *  3. the JWT
   *  4. whether the JWT was minted before its sign-in ended
   *  5. whether its sign-in is stored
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

    if (revocations.isTokenRevoked(token)) {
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

    const signInId = payload.sub
    const cutoff = revocations.findSignInCutoff(signInId)

    // A token without a mint time can't be shown to be newer than the cutoff, so
    // it counts as older.
    const mintedAt = payload.iat ?? 0

    // Not `<=`: an earlier version could end a sign-in and start the next one
    // under the same ID within one second, and stored that second as the cutoff.
    const mintedBeforeCutoff = Boolean(cutoff && mintedAt < cutoff)

    if (mintedBeforeCutoff) {
      oauthLogger.warn("oauth_token_rejected", {
        reason: "sign_in_ended",
        signInId,
      })
      throw new SdkOAuthError(OAuthErrorCode.InvalidToken, "Token has been revoked")
    }

    // The row is gone after the database was deleted or an older backup was
    // restored. getApprovedBy then finds no name, which means full access, so a
    // member that MEMBER_ACCESS limits would lose the limit.
    if (!signIns.isStored(signInId)) {
      oauthLogger.warn("oauth_token_rejected", {
        reason: "sign_in_not_stored",
        signInId,
      })
      throw new SdkOAuthError(OAuthErrorCode.InvalidToken, "Token expired or invalid")
    }
    oauthLogger.debug("oauth_token_verified", {
      method: "jwt",
      signInId,
    })
    return {
      token,
      clientId: signInId,
      scopes: payload.scope ? payload.scope.split(" ") : [],
      expiresAt: payload.exp,
    }
  }

  /** - A revoked access JWT outlives its revocation by at most its own
   *    lifetime, so rows older than that can never be presented again.
   *  - The same bound holds for an ended sign-in's cutoff: every token minted
   *    before it has expired by then.
   *  - Runs at boot and before each new revocation, the only times these
   *    tables grow, so no timer is needed. */
  const purgeExpiredRevocations = (): void => {
    const purgeBefore = DateTime.now().toUnixInteger() - ACCESS_TOKEN_TTL_S
    const purgedTokenCount = revocations.deleteTokensRevokedBefore(purgeBefore)

    if (purgedTokenCount > 0) {
      oauthLogger.info("oauth_revoked_tokens_purged", {
        purgedTokenCount,
        maxAgeSeconds: ACCESS_TOKEN_TTL_S,
      })
    }
    const purgedClientCount = revocations.deleteSignInCutoffsBefore(purgeBefore)

    if (purgedClientCount > 0) {
      oauthLogger.info("oauth_revoked_clients_purged", {
        purgedClientCount,
        maxAgeSeconds: ACCESS_TOKEN_TTL_S,
      })
    }
  }

  /** Revokes one token. After the server's clock was set back, the token can carry a
   *  later time than now. Its record then takes that time, or it would be purged
   *  before the token expires. */
  const revokeAccessToken = (token: string): void => {
    purgeExpiredRevocations()
    const mintedAt = verifyAccessJwt(token)?.iat ?? 0
    revocations.addRevokedToken(token, Math.max(DateTime.now().toUnixInteger(), mintedAt))
  }

  /** Sets a cutoff that refuses every access token issued for a sign-in that is
   *  ending.
   *  - A token records only the second it was minted in, and verifyAccessToken
   *    refuses one minted before the cutoff, so the cutoff is the next second. No
   *    later token meets it: an ended sign-in gets no more, and signing in again
   *    makes a new one.
   *  - After the server's clock was set back, a token can carry a later time than
   *    now, so the cutoff also lies past the newest time stamped for the sign-in.
   *  - It does not purge expired revocations as revokeAccessToken does, because one
   *    request can end several sign-ins. The boot cleanup (oauth-provider.ts) and
   *    active-sign-ins.ts both purge once before they end any. */
  const revokeAccessTokensOfSignIn = (signInId: string): void => {
    const now = DateTime.now().toUnixInteger()
    const newestMintTime = Math.max(now, signIns.getLastSignedInAt(signInId) ?? 0)
    revocations.setSignInCutoff(signInId, newestMintTime + 1)
  }

  return {
    assertResourceIsThisServer,
    issueAccessToken,
    verifyAccessJwt,
    verifyAccessToken,
    purgeExpiredRevocations,
    revokeAccessToken,
    revokeAccessTokensOfSignIn,
  }
}
