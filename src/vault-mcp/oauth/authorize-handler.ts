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
 *  This server answers every refusal itself, never with a redirect to the client's
 *  registered address. Anyone can register an address, so such a redirect
 *  would send a visitor from this server's domain to any site. RFC 9700
 *  §4.11.2 permits refusing to redirect. */

import type { RequestHandler } from "express"
import { z } from "zod"
import type { ClientIpResolver } from "../http/client-ip.js"
import type { Logger } from "../../logger.js"
import { isLoopbackHostname } from "../../utils/is-loopback-hostname.js"
import { isDocumentUrl } from "./apps/client-metadata-document-loader.js"
import { findDocumentApp } from "./apps/metadata-document-apps.js"
import { findRegisteredApp } from "./apps/registered-apps.js"
import type { OAuthProvider } from "./oauth-provider.js"
import { renderConsentPage } from "./pages/consent-page.js"
import type { SignInApp } from "./sign-ins/pending-sign-ins.js"
import { OAuthError, parseParameters } from "./utils/oauth-error.js"

/** The app that asks to sign in, or the page that says why it can't. */
export type AppLookup =
  | {
      status: "found"
      app: SignInApp
      redirectUris: ReadonlyArray<string>
    }
  | {
      status: "refused"
      httpStatus: 400 | 503
      page: string
      logFields: { reason: string; clientId?: string; detail?: string }
    }

/** Whether a requested redirect address is the registered one.
 *  - A native client listens on whatever loopback port is free, so for two
 *    loopback addresses the port may differ; the scheme, host, path and query
 *    must match. https://www.rfc-editor.org/rfc/rfc8252#section-7.3
 *  - Two spellings that URL parsing reads as the same loopback host, such as
 *    `LOCALHOST` and `localhost`, match too; `localhost` and `127.0.0.1` do
 *    not. Any other address must be the same text. */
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
  if (requestedUri) {
    const isRegistered = registeredUris.some((registeredUri) => {
      return redirectUriMatches({ requestedUri, registeredUri })
    })

    if (!isRegistered) throw new OAuthError("invalid_request", "Unregistered redirect_uri")
    return requestedUri
  }
  const [onlyUri, ...otherUris] = registeredUris

  if (!onlyUri || otherUris.length > 0) {
    throw new OAuthError(
      "invalid_request",
      "redirect_uri must be specified when client has multiple registered URIs",
    )
  }
  return onlyUri
}

/** Matches an S256 challenge, a SHA-256 hash in base64url without padding. A sign-in with
 *  any other challenge could be approved and never finish.
 *  https://www.rfc-editor.org/rfc/rfc7636#section-4.2 */
const S256_CHALLENGE_RE = /^[A-Za-z0-9_-]{43}$/

// A repeated parameter reaches this schema as an array, so every parameter is
// listed, even `scope`, which the server ignores, and an array is refused.
const AuthorizeParametersSchema = z.object({
  client_id: z.string().min(1),
  // Not z.url(), which trims the address: it is compared and used as sent.
  redirect_uri: z.string().refine(URL.canParse).optional(),
  response_type: z.literal("code"),
  code_challenge: z.string().regex(S256_CHALLENGE_RE),
  // The "plain" method would send the verifier itself through the browser.
  code_challenge_method: z.literal("S256"),
  scope: z.string().optional(),
  state: z.string().optional(),
  resource: z.url().optional(),
})

export const createAuthorizeHandler = ({
  serverUrl,
  cimdEnabled,
  oauthProvider,
  resolveClientIp,
  logger,
}: {
  serverUrl: URL
  /** Whether an app can sign in with a Client ID Metadata Document (CIMD). When
   *  false, its address is looked up as a registered ID, and the page for an
   *  unknown one tells the person to add the server again, which makes the app
   *  register. */
  cimdEnabled: boolean
  oauthProvider: OAuthProvider
  resolveClientIp: ClientIpResolver
  logger: Logger
}): RequestHandler => {
  return async (req, res) => {
    const parameters: unknown = req.method === "POST" ? req.body : req.query
    // Every parameter is checked before the app is looked up, because an address
    // copied only in part often ends inside client_id:
    // - Looking that up would tell the person that the server doesn't know their
    //   app, or that its document didn't load.
    // - The cut also drops the parameters after client_id, so parseParameters
    //   refuses the address first.
    const {
      client_id: clientId,
      redirect_uri: requestedUri,
      code_challenge: codeChallenge,
      state,
      resource,
    } = parseParameters(AuthorizeParametersSchema, parameters)
    const lookup =
      cimdEnabled && isDocumentUrl(clientId)
        ? await findDocumentApp(clientId, serverUrl)
        : findRegisteredApp(oauthProvider, clientId)

    // - A lookup is refused for an app the server doesn't know and for a metadata
    //   document it can't load or use. Each has its own page, because the person can
    //   act on it or needs to know the app is at fault.
    // - Every other refusal, startAuthorization's included, is an OAuthError, which
    //   oauth/middleware/oauth-error-handler.ts answers.
    if (lookup.status === "refused") {
      logger.warn("oauth_authorize_rejected", {
        clientIp: resolveClientIp(req),
        ...lookup.logFields,
      })
      res.status(lookup.httpStatus).type("html").send(lookup.page)
      return
    }
    const { app, redirectUris } = lookup
    const redirectUri = resolveRedirectUri({
      requestedUri,
      registeredUris: redirectUris,
    })

    const requestId = oauthProvider.startAuthorization({
      app,
      request: {
        redirectUri,
        codeChallenge,
        state,
        resource: resource ? new URL(resource) : undefined,
      },
    })
    res.type("html").send(
      renderConsentPage({
        clientName: app.name,
        clientId: app.id,
        publishedBy: app.publishedBy,
        redirectUri,
        requestId,
      }),
    )
  }
}
