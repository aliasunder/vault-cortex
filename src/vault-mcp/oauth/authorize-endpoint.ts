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
 * Adapted from `server/auth/handlers/authorize.ts` in
 * @modelcontextprotocol/sdk 1.32.2.
 */

/** /authorize: checks a sign-in request and shows the consent page.
 *
 *  Every refusal is answered here and never by a redirect to the client's
 *  registered address. Anyone can register an address, so such a redirect
 *  would send a visitor from this server's domain to any site. RFC 9700
 *  §4.11.2 permits refusing to redirect. */

import type { RequestHandler } from "express"
import { z } from "zod"
import type { ClientIpResolver } from "../../client-ip.js"
import type { Logger } from "../../logger.js"
import { isLoopbackHostname } from "../../utils/is-loopback-hostname.js"
import { renderConsentPage } from "./pages/consent-page.js"
import { OAuthError, parseParameters } from "./utils/oauth-error.js"
import type { OAuthProvider } from "./oauth-provider.js"
import { renderUnknownClientPage } from "./pages/unknown-client-page.js"

/** Whether a requested redirect address is the registered one. A native
 *  client listens on whatever loopback port is free, so for two loopback
 *  addresses the port may differ; the scheme, host, path and query must match.
 *  https://www.rfc-editor.org/rfc/rfc8252#section-7.3 */
const redirectUriMatches = ({
  requestedUri,
  registeredUri,
}: {
  requestedUri: string
  registeredUri: string
}): boolean => {
  if (requestedUri === registeredUri) return true

  const requested = URL.parse(requestedUri)
  const registered = URL.parse(registeredUri)

  if (!requested || !registered) return false

  const matchesApartFromPort =
    requested.protocol === registered.protocol &&
    requested.hostname === registered.hostname &&
    requested.pathname === registered.pathname &&
    requested.search === registered.search
  return matchesApartFromPort && isLoopbackHostname(registered.hostname)
}

/** Where the code goes: the requested address when the client registered it,
 *  or the client's only address when the request names none. */
const resolveRedirectUri = ({
  requestedUri,
  registeredUris,
}: {
  requestedUri: string | undefined
  registeredUris: ReadonlyArray<string>
}): string => {
  if (requestedUri !== undefined) {
    const isRegistered = registeredUris.some((registeredUri) => {
      return redirectUriMatches({ requestedUri, registeredUri })
    })

    if (!isRegistered) throw new OAuthError("invalid_request", "Unregistered redirect_uri")
    return requestedUri
  }
  const [onlyUri, ...otherUris] = registeredUris

  if (onlyUri === undefined || otherUris.length > 0) {
    throw new OAuthError(
      "invalid_request",
      "redirect_uri must be specified when client has multiple registered URIs",
    )
  }
  return onlyUri
}

// A repeated parameter reaches these schemas as an array, so every parameter
// is listed, even `scope`, which the server ignores, and an array is refused.

/** Read first: they decide who is asking and where the code would go. */
const ClientParametersSchema = z.object({
  client_id: z.string(),
  // Not z.url(), which trims the address: it is compared and used as sent.
  redirect_uri: z.string().refine(URL.canParse).optional(),
})

const SignInParametersSchema = z.object({
  response_type: z.literal("code"),
  code_challenge: z.string(),
  // The "plain" method would send the verifier itself through the browser.
  code_challenge_method: z.literal("S256"),
  scope: z.string().optional(),
  state: z.string().optional(),
  resource: z.url().optional(),
})

export const createAuthorizeHandler = ({
  oauthProvider,
  resolveClientIp,
  logger,
}: {
  oauthProvider: OAuthProvider
  resolveClientIp: ClientIpResolver
  logger: Logger
}): RequestHandler => {
  return (req, res) => {
    const parameters: unknown = req.method === "POST" ? req.body : req.query
    const { client_id: clientId, redirect_uri: requestedUri } = parseParameters(
      ClientParametersSchema,
      parameters,
    )
    const client = oauthProvider.getClient(clientId)

    // A browser reaches this page when the MCP client that opened it holds a
    // client_id the server no longer stores: the server's data was reset, or
    // the registration never signed in and was deleted. Only this refusal gets
    // a page, because the person can recover by reconnecting. Every other one
    // answers a request the client built wrongly.
    if (!client) {
      logger.warn("oauth_authorize_rejected", {
        clientIp: resolveClientIp(req),
        reason: "unknown_client",
      })
      res.status(400).type("html").send(renderUnknownClientPage())
      return
    }
    const redirectUri = resolveRedirectUri({ requestedUri, registeredUris: client.redirect_uris })
    const signIn = parseParameters(SignInParametersSchema, parameters)

    const requestId = oauthProvider.startAuthorization({
      client,
      request: {
        redirectUri,
        codeChallenge: signIn.code_challenge,
        state: signIn.state,
        resource: signIn.resource ? new URL(signIn.resource) : undefined,
      },
    })
    res.type("html").send(
      renderConsentPage({
        clientName: client.client_name,
        clientId: client.client_id,
        redirectUri,
        requestId,
      }),
    )
  }
}
