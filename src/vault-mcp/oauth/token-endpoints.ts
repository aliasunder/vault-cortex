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

/** /token and /revoke, the two endpoints a client calls with its own
 *  credentials. */

import type { RequestHandler } from "express"
import { DateTime } from "luxon"
import { z } from "zod"
import type { OAuthTokens } from "@modelcontextprotocol/server"
import { safeEqual } from "../../auth.js"
import { OAuthError, parseParameters } from "./oauth-error.js"
import type { OAuthProvider, RegisteredClient } from "./oauth-provider.js"

// A repeated parameter reaches these schemas as an array, and an array is
// refused. So every parameter is listed, even the two the server ignores:
// - `redirect_uri` (exchangeAuthorizationCode in oauth-provider.ts says why);
// - `token_type_hint`.

const ClientCredentialsSchema = z.object({
  client_id: z.string(),
  client_secret: z.string().optional(),
})

const GrantTypeSchema = z.object({ grant_type: z.string() })

const CodeGrantSchema = z.object({
  code: z.string(),
  code_verifier: z.string(),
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

/** The client whose ID and secret the form carries. Runs before any other
 *  check, so a caller without the secret learns nothing about a grant. */
const authenticateClient = (oauthProvider: OAuthProvider, form: unknown): RegisteredClient => {
  const { client_id: clientId, client_secret: submittedSecret } = parseParameters(
    ClientCredentialsSchema,
    form,
  )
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

const redeemCode = (
  oauthProvider: OAuthProvider,
  { client, form }: { client: RegisteredClient; form: unknown },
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
  { client, form }: { client: RegisteredClient; form: unknown },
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
    const client = authenticateClient(oauthProvider, req.body)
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
    const client = authenticateClient(oauthProvider, req.body)
    const { token } = parseParameters(RevocationSchema, req.body)
    oauthProvider.revokeToken({ client, token })

    // A token the server does not know gets the same answer as a revoked one
    // (https://www.rfc-editor.org/rfc/rfc7009#section-2.2).
    res.json({})
  }
}
