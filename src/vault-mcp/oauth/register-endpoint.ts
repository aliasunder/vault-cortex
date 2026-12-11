/** /register: dynamic client registration, which needs no sign-in
 *  (https://www.rfc-editor.org/rfc/rfc7591). */

import type { RequestHandler } from "express"
import type { OAuthServerProvider } from "@modelcontextprotocol/sdk/server/auth/provider.js"
import { OAuthClientMetadataSchema } from "@modelcontextprotocol/sdk/shared/auth.js"
import { listRefusedFields, OAuthError } from "./oauth-error.js"

export const createRegisterHandler = ({
  provider,
}: {
  provider: OAuthServerProvider
}): RequestHandler => {
  return async (req, res) => {
    // The schema refuses addresses that would run script in a browser
    // (javascript:, data: and vbscript:), and drops every field it does not
    // define, credentials the caller chose included.
    const result = OAuthClientMetadataSchema.safeParse(req.body ?? {})

    if (!result.success) {
      throw new OAuthError(
        "invalid_client_metadata",
        `Invalid or missing client metadata: ${listRefusedFields(result.error)}`,
      )
    }
    res.status(201).json(await provider.clientsStore.registerClient?.(result.data))
  }
}
