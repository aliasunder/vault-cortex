/** The errors the sign-in endpoints refuse requests with, and the Express
 *  error handler that answers them. */

import type { ErrorRequestHandler, NextFunction, Request, Response } from "express"
import type { z } from "zod"
import type { ClientIpResolver } from "../../client-ip.js"
import type { Logger } from "../../logger.js"
import { describeErrorForLog } from "../../utils/describe-error.js"
import { isHttpClientError } from "../../utils/is-http-client-error.js"

/** The `error` value a client reads to decide what to do next.
 *  - Token requests: https://www.rfc-editor.org/rfc/rfc6749#section-5.2
 *  - Registration: https://www.rfc-editor.org/rfc/rfc7591#section-3.2.2
 *  - `invalid_target`: https://www.rfc-editor.org/rfc/rfc8707#section-2 */
type OAuthErrorCode =
  | "invalid_client"
  | "invalid_client_metadata"
  | "invalid_grant"
  | "invalid_request"
  | "invalid_scope"
  | "invalid_target"
  | "unsupported_grant_type"

/** A refused sign-in request. The client receives both the code and the
 *  message, so a message never says why a credential failed beyond what the
 *  client may know. */
export class OAuthError extends Error {
  constructor(
    readonly code: OAuthErrorCode,
    message: string,
  ) {
    super(message)
    this.name = "OAuthError"
  }
}

/** The names of the fields a schema refused, for an error_description. Only
 *  names the schema defines appear, never a value the client sent. */
export const listRefusedFields = (schemaError: z.ZodError): string => {
  // An issue with the whole body, such as a JSON list sent in place of an
  // object, has an empty path.
  const fieldNames = schemaError.issues.map((issue) => issue.path.join(".") || "request body")
  return [...new Set(fieldNames)].join(", ")
}

/** Reads a sign-in request's parameters. A missing body reads as an empty
 *  one, so the refusal names the parameters the request lacks. */
export const parseParameters = <Schema extends z.ZodType>(
  schema: Schema,
  parameters: unknown,
): z.infer<Schema> => {
  const result = schema.safeParse(parameters ?? {})

  if (!result.success) {
    throw new OAuthError(
      "invalid_request",
      `Invalid or missing parameter: ${listRefusedFields(result.error)}`,
    )
  }
  return result.data
}

/** Answers what an endpoint's middleware or handler threw:
 *  - an OAuthError with its code and message;
 *  - a request body the parser refused, by passing the error on to
 *    http-error-middleware.ts, which answers refused bodies on every route;
 *  - anything else with a 500 that says nothing about the cause, which is
 *    logged. */
export const createOAuthErrorHandler = ({
  resolveClientIp,
  logger,
}: {
  resolveClientIp: ClientIpResolver
  logger: Logger
}): ErrorRequestHandler => {
  return (error: unknown, req: Request, res: Response, next: NextFunction): void => {
    if (isHttpClientError(error)) {
      next(error)
      return
    }
    const requestContext = { clientIp: resolveClientIp(req), path: req.baseUrl }

    if (error instanceof OAuthError) {
      logger.warn("oauth_request_refused", {
        ...requestContext,
        error: error.code,
        errorDescription: error.message,
      })
      // invalid_client too: a 401 is required only for a client that signs in
      // with an Authorization header, and these endpoints read the secret from
      // the form (https://www.rfc-editor.org/rfc/rfc6749#section-5.2).
      res.status(400).json({ error: error.code, error_description: error.message })
      return
    }
    logger.error("oauth_request_failed", {
      ...requestContext,
      ...describeErrorForLog(error),
      stack: error instanceof Error ? error.stack : undefined,
    })
    res.status(500).json({ error: "server_error", error_description: "Internal Server Error" })
  }
}
