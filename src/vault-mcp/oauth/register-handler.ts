/** /register: dynamic client registration, which needs no sign-in
 *  (https://www.rfc-editor.org/rfc/rfc7591). */

import type { RequestHandler } from "express"
import { OAuthClientMetadataSchema } from "@modelcontextprotocol/sdk/shared/auth.js"
import { listRefusedFields, OAuthError } from "./utils/oauth-error.js"
import type { OAuthProvider } from "./oauth-provider.js"

export const createRegisterHandler = (oauthProvider: OAuthProvider): RequestHandler => {
  return (req, res) => {
    // - The schema refuses an address that would run script in a browser
    //   (javascript:, data: or vbscript:) in every field but policy_uri, which
    //   it takes as any text. A page must never turn that one into a link.
    // - It drops every field it does not define, credentials the caller chose
    //   included.
    const result = OAuthClientMetadataSchema.safeParse(req.body ?? {})

    if (!result.success) {
      throw new OAuthError(
        "invalid_client_metadata",
        `Invalid or missing client metadata: ${listRefusedFields(result.error)}`,
      )
    }
    res.status(201).json(oauthProvider.registerClient(result.data))
  }
}
