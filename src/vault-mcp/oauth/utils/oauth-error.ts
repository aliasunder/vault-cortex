/** The errors the sign-in endpoints refuse requests with, and the parameter
 *  reading that raises them. oauth/middleware/oauth-error-handler.ts answers them. */

import type { z } from "zod"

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
