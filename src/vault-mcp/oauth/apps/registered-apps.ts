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
 * assertClientSecret is adapted from `server/auth/middleware/clientAuth.ts` in
 * @modelcontextprotocol/sdk 1.32.2.
 */

/** Finds an app that registered by its ID, and checks its secret. */

import { DateTime } from "luxon"
import { safeEqual } from "../../../auth.js"
import type { AppLookup } from "../authorize-handler.js"
import type { OAuthProvider } from "../oauth-provider.js"
import { renderUnknownClientPage } from "../pages/unknown-client-page.js"
import { OAuthError } from "../utils/oauth-error.js"

export const findRegisteredApp = (oauthProvider: OAuthProvider, clientId: string): AppLookup => {
  const client = oauthProvider.getClient(clientId)

  // A browser reaches this page when the MCP client that opened it holds a
  // client_id the server no longer stores: the server's data was reset, or
  // the registration never signed in and was deleted. The person can recover
  // by reconnecting.
  if (!client) {
    return {
      status: "refused",
      httpStatus: 400,
      page: renderUnknownClientPage(),
      logFields: { reason: "unknown_client" },
    }
  }
  return {
    status: "found",
    app: { id: client.client_id, name: client.client_name, publishedBy: undefined },
    redirectUris: client.redirect_uris,
  }
}

/** Refuses a registered client unless the secret it sent matches its own. */
export const assertClientSecret = (
  oauthProvider: OAuthProvider,
  { clientId, submittedSecret }: { clientId: string; submittedSecret: string | undefined },
): void => {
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
}
