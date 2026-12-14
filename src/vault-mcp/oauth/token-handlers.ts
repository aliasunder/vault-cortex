/*
 * MIT License
 *
 * Copyright (c) 2024 Anthropic, PBC
 *
 * Permission is hereby granted, free of charge, to any person obtaining a copy
 * of this software and associated documentation files (the "Software"), to deal
 * in the Software without restriction, including without limitation the rights
 * to use, copy, modify, merge, publish, distribute, sublicense, and/or sell
 * copies of the Software, and to permit persons to whom the Software is
 * furnished to do so, subject to the following conditions:
 *
 * The above copyright notice and this permission notice shall be included in all
 * copies or substantial portions of the Software.
 *
 * THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR
 * IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY,
 * FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE
 * AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER
 * LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM,
 * OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE
 * SOFTWARE.
 *
 * Adapted from `server/auth/handlers/token.ts`, `server/auth/handlers/revoke.ts`
 * and `server/auth/middleware/clientAuth.ts` in @modelcontextprotocol/sdk 1.32.2.
 */

/** /token and /revoke, the two endpoints an app calls directly, not through the
 *  person's browser. */

import type { Request, RequestHandler } from "express"
import { DateTime } from "luxon"
import { z } from "zod"
import type { OAuthTokens } from "@modelcontextprotocol/server"
import { safeEqual } from "../../auth.js"
import { isDocumentUrl } from "./client-metadata-document-loader.js"
import type { RegisteredClient } from "./clients/sqlite-clients-store.js"
import type { OAuthProvider, TokenRequestClient } from "./oauth-provider.js"
import { OAuthError, parseParameters } from "./utils/oauth-error.js"

// A repeated parameter reaches these schemas as an array, and an array is
// refused. So every parameter is listed, even the two the server ignores:
// - `redirect_uri` (exchangeAuthorizationCode in oauth-provider.ts says why);
// - `token_type_hint`.

const ClientCredentialsSchema = z.object({
  client_id: z.string(),
  client_secret: z.string().optional(),
  // Any value is read, an array included, because authenticateClient checks only
  // whether one was sent.
  client_assertion: z.unknown().optional(),
})

const GrantTypeSchema = z.object({ grant_type: z.string() })

/** Matches a PKCE verifier of the length and characters every client must use.
 *  An app with a metadata document has no secret, so its verifier is what keeps
 *  its code from anyone else, and a short one could be guessed.
 *  https://www.rfc-editor.org/rfc/rfc7636#section-4.1 */
const CODE_VERIFIER_RE = /^[A-Za-z0-9\-._~]{43,128}$/

const CodeGrantSchema = z.object({
  code: z.string(),
  code_verifier: z.string().regex(CODE_VERIFIER_RE),
  redirect_uri: z.string().optional(),
  resource: z.url().optional(),
})

const RefreshGrantSchema = z.object({
  refresh_token: z.string(),
  scope: z.string().optional(),
  resource: z.url().optional(),
})

const RevocationSchema = z.object({
  token: z.string(),
  token_type_hint: z.string().optional(),
})

/** The registered client, once the secret it sent matches its own. */
const authenticateRegisteredClient = (
  oauthProvider: OAuthProvider,
  { clientId, submittedSecret }: { clientId: string; submittedSecret: string | undefined },
): RegisteredClient => {
  const client = oauthProvider.getClient(clientId)

  if (!client) throw new OAuthError("invalid_client", "Invalid client_id")
  if (!submittedSecret) throw new OAuthError("invalid_client", "Client secret is required")

  if (!safeEqual(submittedSecret, client.client_secret)) {
    throw new OAuthError("invalid_client", "Invalid client_secret")
  }

  // RFC 7591 §3.2.1 defines an expiry of 0 as a secret that never expires.
  const secretExpiresAt = client.client_secret_expires_at ?? 0

  if (secretExpiresAt !== 0 && secretExpiresAt < DateTime.now().toUnixInteger()) {
    throw new OAuthError("invalid_client", "Client secret has expired")
  }
  return client
}

/** The app that sends the request. Runs before any other check, so a caller
 *  without a registered app's secret learns nothing about its grant. An app
 *  with a metadata document has no secret. Its code is protected by PKCE, and
 *  its refresh token by being used once. */
const authenticateClient = (oauthProvider: OAuthProvider, req: Request): TokenRequestClient => {
  const {
    client_id: clientId,
    client_secret: submittedSecret,
    client_assertion: clientAssertion,
  } = parseParameters(ClientCredentialsSchema, req.body)

  // - CIMD_ENABLED is not checked, so turning it off leaves the sign-ins
  //   already made with a document working.
  // - Only /authorize checks the address rules. Here the address is compared
  //   with the stored one, and nothing is downloaded.
  if (!isDocumentUrl(clientId)) {
    return authenticateRegisteredClient(oauthProvider, { clientId, submittedSecret })
  }

  // An app that authenticates expects the server to check it, and the server
  // has nothing to check it against.
  // https://datatracker.ietf.org/doc/html/draft-ietf-oauth-client-id-metadata-document-03#section-5
  const sendsAuthentication = Boolean(
    submittedSecret || clientAssertion || req.headers.authorization,
  )

  if (sendsAuthentication) {
    throw new OAuthError(
      "invalid_client",
      "A client with a metadata document must not authenticate here",
    )
  }
  return { kind: "document", client_id: clientId }
}

const redeemCode = (
  oauthProvider: OAuthProvider,
  { client, form }: { client: TokenRequestClient; form: unknown },
): OAuthTokens => {
  const tokenRequest = parseParameters(CodeGrantSchema, form)
  return oauthProvider.exchangeAuthorizationCode({
    client,
    code: tokenRequest.code,
    codeVerifier: tokenRequest.code_verifier,
    resource: tokenRequest.resource ? new URL(tokenRequest.resource) : undefined,
  })
}

const refreshTokens = (
  oauthProvider: OAuthProvider,
  { client, form }: { client: TokenRequestClient; form: unknown },
): OAuthTokens => {
  const tokenRequest = parseParameters(RefreshGrantSchema, form)
  return oauthProvider.exchangeRefreshToken({
    client,
    refreshToken: tokenRequest.refresh_token,
    scopes: tokenRequest.scope?.split(" "),
    resource: tokenRequest.resource ? new URL(tokenRequest.resource) : undefined,
  })
}

/** Nothing here awaits between checking the client and saving its tokens, so
 *  the cleanup that deletes registrations that never signed in cannot delete
 *  this one in between (see saveRefreshTokenAndMarkSignedIn in
 *  oauth-provider.ts). */
export const createTokenHandler = (oauthProvider: OAuthProvider): RequestHandler => {
  return (req, res) => {
    const client = authenticateClient(oauthProvider, req)
    const { grant_type: grantType } = parseParameters(GrantTypeSchema, req.body)

    switch (grantType) {
      case "authorization_code":
        res.json(redeemCode(oauthProvider, { client, form: req.body }))
        return
      case "refresh_token":
        res.json(refreshTokens(oauthProvider, { client, form: req.body }))
        return
      default:
        throw new OAuthError(
          "unsupported_grant_type",
          "The grant type is not supported by this authorization server.",
        )
    }
  }
}

export const createRevokeHandler = (oauthProvider: OAuthProvider): RequestHandler => {
  return (req, res) => {
    const client = authenticateClient(oauthProvider, req)
    const { token } = parseParameters(RevocationSchema, req.body)
    oauthProvider.revokeToken({ client, token })

    // A token the server does not know gets the same answer as a revoked one
    // (https://www.rfc-editor.org/rfc/rfc7009#section-2.2).
    res.json({})
  }
}
