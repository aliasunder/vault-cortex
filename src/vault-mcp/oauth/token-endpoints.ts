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

import { createHash } from "node:crypto"
import type { RequestHandler } from "express"
import { DateTime } from "luxon"
import { z } from "zod"
import type { OAuthServerProvider } from "@modelcontextprotocol/sdk/server/auth/provider.js"
import { OAuthTokenRevocationRequestSchema } from "@modelcontextprotocol/sdk/shared/auth.js"
import type {
  OAuthClientInformationFull,
  OAuthTokens,
} from "@modelcontextprotocol/sdk/shared/auth.js"
import { safeEqual } from "../../auth.js"
import { OAuthError, parseParameters } from "./oauth-error.js"

// A repeated parameter reaches these schemas as an array, so every parameter
// is listed, even one the server ignores, and an array is refused.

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

/** The client whose ID and secret the form carries. Runs before any other
 *  check, so a caller without the secret learns nothing about a grant. */
const authenticateClient = async ({
  provider,
  form,
}: {
  provider: OAuthServerProvider
  form: unknown
}): Promise<OAuthClientInformationFull> => {
  const { client_id: clientId, client_secret: submittedSecret } = parseParameters(
    ClientCredentialsSchema,
    form,
  )
  const client = await provider.clientsStore.getClient(clientId)

  // getClient treats a stored client without a secret as missing, so no
  // client passes unauthenticated.
  if (!client?.client_secret) throw new OAuthError("invalid_client", "Invalid client_id")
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

/** Whether a PKCE verifier hashes to the challenge the sign-in started with.
 *  https://www.rfc-editor.org/rfc/rfc7636#section-4.6 */
const verifierMatchesChallenge = ({
  codeVerifier,
  codeChallenge,
}: {
  codeVerifier: string
  codeChallenge: string
}): boolean => {
  return safeEqual(createHash("sha256").update(codeVerifier).digest("base64url"), codeChallenge)
}

export const createTokenHandler = ({
  provider,
}: {
  provider: OAuthServerProvider
}): RequestHandler => {
  const redeemCode = async (
    client: OAuthClientInformationFull,
    form: unknown,
  ): Promise<OAuthTokens> => {
    const { code, code_verifier: codeVerifier, resource } = parseParameters(CodeGrantSchema, form)
    const codeChallenge = await provider.challengeForAuthorizationCode(client, code)

    if (!verifierMatchesChallenge({ codeVerifier, codeChallenge })) {
      throw new OAuthError("invalid_grant", "code_verifier does not match the challenge")
    }
    return provider.exchangeAuthorizationCode(
      client,
      code,
      undefined,
      undefined,
      resource ? new URL(resource) : undefined,
    )
  }

  const refreshTokens = (
    client: OAuthClientInformationFull,
    form: unknown,
  ): Promise<OAuthTokens> => {
    const grant = parseParameters(RefreshGrantSchema, form)
    return provider.exchangeRefreshToken(
      client,
      grant.refresh_token,
      grant.scope?.split(" "),
      grant.resource ? new URL(grant.resource) : undefined,
    )
  }

  return async (req, res) => {
    const client = await authenticateClient({ provider, form: req.body })
    const { grant_type: grantType } = parseParameters(GrantTypeSchema, req.body)

    switch (grantType) {
      case "authorization_code":
        res.json(await redeemCode(client, req.body))
        return
      case "refresh_token":
        res.json(await refreshTokens(client, req.body))
        return
      default:
        throw new OAuthError(
          "unsupported_grant_type",
          "The grant type is not supported by this authorization server.",
        )
    }
  }
}

export const createRevokeHandler = ({
  provider,
}: {
  provider: OAuthServerProvider
}): RequestHandler => {
  return async (req, res) => {
    const client = await authenticateClient({ provider, form: req.body })
    const request = parseParameters(OAuthTokenRevocationRequestSchema, req.body)
    await provider.revokeToken?.(client, request)

    // A token the server does not know gets the same answer as a revoked one
    // (https://www.rfc-editor.org/rfc/rfc7009#section-2.2).
    res.json({})
  }
}
