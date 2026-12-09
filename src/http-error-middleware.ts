import type { ErrorRequestHandler, NextFunction, Request, Response } from "express"
import { logger } from "./logger.js"
import { headerAsString, type ClientIpResolver } from "./auth.js"
import { describeError } from "./utils/describe-error.js"
import { isHttpClientError } from "./utils/is-http-client-error.js"

/** The `type` body-parser gives the error for a body over its size limit. */
const BODY_TOO_LARGE_ERROR_TYPE = "entity.too.large"

/** Request-body errors get a short 4xx warning; server failures retain their stack. */
export const createErrorMiddleware = ({
  resolveClientIp,
}: {
  resolveClientIp: ClientIpResolver
}): ErrorRequestHandler => {
  return (err: Error, req: Request, res: Response, _next: NextFunction): void => {
    const requestContext = {
      sessionId: headerAsString(req.headers["mcp-session-id"]),
      clientIp: resolveClientIp(req),
      method: req.method,
      path: req.path,
    }

    // Routes answer other client errors themselves, so exposed 4xx errors
    // reaching this handler can use a short body error.
    if (isHttpClientError(err)) {
      logger.warn("request_body_rejected", {
        ...requestContext,
        type: "type" in err ? err.type : err.name,
        status: err.status,
      })
      const error =
        "type" in err && err.type === BODY_TOO_LARGE_ERROR_TYPE
          ? "request body too large"
          : "invalid request body"

      if (!res.headersSent) res.status(err.status).json({ error })
      return
    }

    logger.error("unhandled_error", {
      ...requestContext,
      error: describeError(err),
      stack: err.stack,
    })
    if (!res.headersSent) {
      res.status(500).json({ error: "internal server error" })
    }
  }
}
