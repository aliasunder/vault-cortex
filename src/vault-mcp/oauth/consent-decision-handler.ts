/** /oauth/decide: answers one submission of the consent form. An approval sends
 *  the browser back to the client with an authorization code. A denial, a wrong
 *  token and a request that is no longer open are each answered here, for a
 *  person to read. */

import type { RequestHandler } from "express"
import { removeTypedTokenWhitespace } from "../../auth.js"
import type { ClientIpResolver } from "../http/client-ip.js"
import type { Logger } from "../../logger.js"
import { renderClosedRequestPage } from "./pages/closed-request-page.js"
import { renderAccessDeniedPage, renderConsentPage } from "./pages/consent-page.js"
import type { OAuthProvider } from "./oauth-provider.js"

export const createConsentDecisionHandler = ({
  issuer,
  oauthProvider,
  resolveClientIp,
  logger,
}: {
  /** The discovery document's `issuer`, character for character. */
  issuer: string
  oauthProvider: OAuthProvider
  resolveClientIp: ClientIpResolver
  logger: Logger
}): RequestHandler => {
  return (req, res) => {
    const formFields: Record<string, unknown> = req.body ?? {}
    const { request_id: requestId, token, action } = formFields

    /** The form submits all three fields for either action; only approval checks the token. */
    const hasStringFields =
      typeof requestId === "string" && typeof token === "string" && typeof action === "string"

    if (!hasStringFields) {
      res.status(400).send("Invalid form submission.")
      return
    }

    const requestLogger = logger.child({ clientIp: resolveClientIp(req), requestId })
    const pendingRequest = oauthProvider.getPendingRequest(requestId, requestLogger)

    if (!pendingRequest) {
      requestLogger.warn("oauth_consent_expired")
      res.status(400).type("html").send(renderClosedRequestPage())
      return
    }

    const clientId = pendingRequest.app.id
    const consentLogger = requestLogger.child({ clientId })

    // - Any action but an explicit Approve denies, so an unexpected form value
    //   can never grant access.
    // - A denial is answered here, never by a redirect to the client's
    //   registered address. A denial needs no token and anyone can register an
    //   address, so a link to /authorize and a click on Deny would otherwise
    //   send a visitor from this server's domain to any site.
    if (action !== "approve") {
      consentLogger.info("oauth_consent_denied_by_user")
      oauthProvider.denyRequest(requestId)
      res.type("html").send(renderAccessDeniedPage())
      return
    }

    // Removing all whitespace lets a token copied from a wrapped terminal
    // line match, and never makes a wrong one match: no documented
    // MCP_AUTH_TOKEN and no accepted member secret contains whitespace.
    const submittedToken = removeTypedTokenWhitespace(token)
    const outcome = oauthProvider.approveRequest({ requestId, submittedToken }, consentLogger)

    if (outcome.status === "wrong_token") {
      // The request stays open, so the person can try again from the page sent here.
      consentLogger.warn("oauth_consent_bad_token")
      res.type("html").send(
        renderConsentPage({
          clientName: pendingRequest.app.name,
          clientId,
          publishedBy: pendingRequest.app.publishedBy,
          redirectUri: pendingRequest.params.redirectUri,
          requestId,
          error:
            "Invalid token or secret. Check that you copied all of it and nothing extra, then try again.",
        }),
      )
      return
    }

    const redirectUrl = new URL(pendingRequest.params.redirectUri)
    redirectUrl.searchParams.set("code", outcome.code)

    // An empty `state` counts as one the app left out.
    // https://www.rfc-editor.org/rfc/rfc6749#section-3.1
    if (pendingRequest.params.state) {
      redirectUrl.searchParams.set("state", pendingRequest.params.state)
    }

    // Lets a client that signs in to several servers check which one sent the
    // code before it redeems it. Clients refuse the sign-in when `iss`:
    // - differs from the discovery document's `issuer`, even by a trailing slash
    // - is missing, because that document says the server always sends it
    // https://www.rfc-editor.org/rfc/rfc9207#section-2.4
    redirectUrl.searchParams.set("iss", issuer)
    res.redirect(redirectUrl.toString())
  }
}
