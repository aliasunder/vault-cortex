/** Finds an app by the address of its metadata document, and refuses one that sends
 *  credentials. */

import type { AppLookup } from "../authorize-handler.js"
import {
  renderDocumentNotLoadedPage,
  renderDocumentNotValidPage,
} from "../pages/unusable-document-page.js"
import { OAuthError } from "../utils/oauth-error.js"
import { loadClientMetadataDocument } from "./client-metadata-document-loader.js"

/** Downloads the app's document and reads the app's name and redirect
 *  addresses from it. */
export const findDocumentApp = async (documentUrl: string, serverUrl: URL): Promise<AppLookup> => {
  const result = await loadClientMetadataDocument({ documentUrl, serverUrl })

  switch (result.status) {
    // Only an app whose developer built the address wrongly gets here, so this
    // refusal has no page of its own.
    case "url_refused":
      throw new OAuthError(
        "invalid_request",
        `client_id can't be used as a metadata document address: ${result.reason}`,
      )
    // 503 and not 502, because Cloudflare replaces a server's 502 page with its
    // own.
    case "not_loaded":
      return {
        status: "refused",
        httpStatus: 503,
        page: renderDocumentNotLoadedPage(result.host),
        logFields: {
          reason: "document_not_loaded",
          clientId: documentUrl,
          detail: result.detail,
        },
      }
    case "not_valid":
      return {
        status: "refused",
        httpStatus: 400,
        page: renderDocumentNotValidPage(result.host),
        logFields: {
          reason: "document_not_valid",
          clientId: documentUrl,
          detail: result.detail,
        },
      }
    case "loaded":
      return {
        status: "found",
        app: {
          id: documentUrl,
          name: result.document.clientName,
          publishedBy: new URL(documentUrl).host,
        },
        redirectUris: result.document.redirectUris,
      }
  }
}

export const assertNoClientAuthentication = ({
  submittedSecret,
  clientAssertion,
  authorizationHeader,
}: {
  submittedSecret: string | undefined
  clientAssertion: unknown
  authorizationHeader: string | undefined
}): void => {
  // An app that authenticates expects the server to check it, and the server
  // has nothing to check it against.
  // https://datatracker.ietf.org/doc/html/draft-ietf-oauth-client-id-metadata-document-03#section-5
  const sendsAuthentication = Boolean(submittedSecret || clientAssertion || authorizationHeader)

  if (sendsAuthentication) {
    throw new OAuthError(
      "invalid_client",
      "A client with a metadata document must not authenticate here",
    )
  }
}
