/** The Express error handler that answers a refused sign-in request. */

import type { ErrorRequestHandler, NextFunction, Request, Response } from "express"
import type { ClientIpResolver } from "../../http/client-ip.js"
import type { Logger } from "../../../logger.js"
import { OAuthError } from "../utils/oauth-error.js"

/** Answers a refused sign-in request with its code and message, as JSON or on a
 *  page. Everything else an endpoint throws goes on to the server's own error handler
 *  (http/middleware/error-handler.ts), which answers a body the parser refused
 *  and logs an unexpected failure, as it does for every route. */
export const createOAuthErrorHandler = ({
  renderRefusalPage,
  resolveClientIp,
  logger,
}: {
  /** The page for a browser, or undefined for an endpoint that only programs call. */
  renderRefusalPage: ((reason: string) => string) | undefined
  resolveClientIp: ClientIpResolver
  logger: Logger
}): ErrorRequestHandler => {
  return (error: unknown, req: Request, res: Response, next: NextFunction): void => {
    if (!(error instanceof OAuthError)) {
      next(error)
      return
    }
    logger.warn("oauth_request_refused", {
      clientIp: resolveClientIp(req),
      path: req.baseUrl,
      error: error.code,
      errorDescription: error.message,
    })

    // A browser that opens an address prefers HTML. A request without a preference,
    // which sends `*/*` or no Accept header, gets the first type in this list.
    const prefersPage = req.accepts(["json", "html"]) === "html"

    if (renderRefusalPage && prefersPage) {
      const reason = `${error.code}: ${error.message}`
      res.status(400).type("html").send(renderRefusalPage(reason))
      return
    }

    // invalid_client too: a 401 is required only for a client that signs in
    // with an Authorization header, and these endpoints read the secret from
    // the form (https://www.rfc-editor.org/rfc/rfc6749#section-5.2).
    res.status(400).json({ error: error.code, error_description: error.message })
  }
}
