/** The Express error handler for the full server and setup mode: a rejected
 *  request body gets a short 4xx and a one-line warning, and any other
 *  failure is logged with its stack before a 500. */

import type { ErrorRequestHandler, NextFunction, Request, Response } from "express"
import { logger } from "../../../logger.js"
import type { ClientIpResolver } from "../client-ip.js"
import { headerAsString } from "../utils/header-as-string.js"
import { describeErrorForLog } from "../../../utils/describe-error.js"

/** The `type` body-parser gives the error for a body over its size limit. */
const BODY_TOO_LARGE_ERROR_TYPE = "entity.too.large"

type HttpClientError = {
  status: number
  expose: true
}

/** Recognises public 4xx errors from http-errors without trusting their message. */
const isHttpClientError = (error: unknown): error is HttpClientError => {
  if (typeof error !== "object" || error === null) return false
  if (!("status" in error) || !("expose" in error)) return false
  return (
    typeof error.status === "number" &&
    Number.isInteger(error.status) &&
    error.status >= 400 &&
    error.status < 500 &&
    error.expose === true
  )
}

/** Request-body errors get a short 4xx warning; server failures retain their stack. */
export const createErrorHandler = ({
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

    // Routes answer other client errors themselves, so a 4xx error that
    // http-errors marks `expose` (a body-parser rejection) can get a short
    // body error here.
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
      ...describeErrorForLog(err),
      stack: err.stack,
    })
    if (!res.headersSent) {
      res.status(500).json({ error: "internal server error" })
    }
  }
}
