/** The discovery documents a client reads before it signs in, and the route
 *  that serves one. */

import cors from "cors"
import { Router } from "express"
import type {
  OAuthMetadata,
  OAuthProtectedResourceMetadata,
} from "@modelcontextprotocol/sdk/shared/auth.js"
import { tokenBindingForServer } from "../../auth.js"
import { allowMethods } from "./utils/allow-methods-middleware.js"
import { VAULT_SCOPE } from "./oauth-provider.js"

type DiscoveryDocuments = {
  /** https://www.rfc-editor.org/rfc/rfc8414 */
  authorizationServer: OAuthMetadata
  /** https://www.rfc-editor.org/rfc/rfc9728, for the server's root address. */
  rootResource: OAuthProtectedResourceMetadata
  /** The same for the MCP endpoint. RFC 9728 §3.3 requires a document's
   *  `resource` to equal the address its own path derives from. This one is
   *  served at /.well-known/oauth-protected-resource/mcp, so its `resource`
   *  ends in /mcp. */
  mcpResource: OAuthProtectedResourceMetadata
}

export const createDiscoveryDocuments = ({
  serverUrl,
  serviceDocumentationUrl,
}: {
  serverUrl: URL
  serviceDocumentationUrl: string
}): DiscoveryDocuments => {
  // The same derivation the provider mints tokens from, so the documents and
  // the tokens can't disagree.
  const { issuer, audience } = tokenBindingForServer(serverUrl)
  const documentationHref = new URL(serviceDocumentationUrl).href
  const endpointUrl = (path: string): string => new URL(path, serverUrl).href

  const rootResource = {
    // `https://host/`, with a final slash that mcpResource's `https://host/mcp`
    // lacks. The provider compares a client's `resource` without that slash.
    resource: issuer,
    authorization_servers: [issuer],
    scopes_supported: [VAULT_SCOPE],
    resource_documentation: documentationHref,
  }

  return {
    authorizationServer: {
      issuer,
      service_documentation: documentationHref,
      authorization_endpoint: endpointUrl("/authorize"),
      response_types_supported: ["code"],
      code_challenge_methods_supported: ["S256"],
      token_endpoint: endpointUrl("/token"),
      // Every registration is issued a secret and must send it, so "none" is
      // not offered.
      token_endpoint_auth_methods_supported: ["client_secret_post"],
      grant_types_supported: ["authorization_code", "refresh_token"],
      scopes_supported: [VAULT_SCOPE],
      revocation_endpoint: endpointUrl("/revoke"),
      revocation_endpoint_auth_methods_supported: ["client_secret_post"],
      registration_endpoint: endpointUrl("/register"),
      // Clients refuse a redirect without `iss` once they read this, so every
      // redirect to a client must carry it. The server sends only one, after
      // an approval (consent-decision-endpoint.ts).
      // https://www.rfc-editor.org/rfc/rfc9207#section-3
      authorization_response_iss_parameter_supported: true,
    },
    rootResource,
    mcpResource: { ...rootResource, resource: audience },
  }
}

/** Serves one document to a page on any origin, which is how browser-based
 *  MCP clients read it. */
export const createDocumentRoute = (
  document: OAuthMetadata | OAuthProtectedResourceMetadata,
): Router => {
  const route = Router()
  route.use(cors())
  // cors() answers an OPTIONS request first. OPTIONS is listed here only for
  // the 405's Allow header.
  route.use(allowMethods(["GET", "OPTIONS"]))
  route.get("/", (_req, res) => {
    res.json(document)
  })
  return route
}
