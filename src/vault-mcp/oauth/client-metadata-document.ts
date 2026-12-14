/** The rules for an app whose `client_id` is the `https` address of a JSON
 *  document describing it, a Client ID Metadata Document. They decide which
 *  addresses the server downloads from and which documents it accepts.
 *  https://datatracker.ietf.org/doc/html/draft-ietf-oauth-client-id-metadata-document-03 */

import { OAuthClientMetadataSchema } from "@modelcontextprotocol/sdk/shared/auth.js"
import { z } from "zod"
import { isLoopbackHostname } from "../../utils/is-loopback-hostname.js"
import { urlHasCredentials } from "../../utils/url-has-credentials.js"
import { fetchPublicJson } from "./utils/fetch-public-json.js"
import { listRefusedFields } from "./utils/oauth-error.js"
import { isIpHostname } from "./utils/public-address.js"

// The longest address a known app uses is under 60 characters.
const MAX_DOCUMENT_URL_LENGTH = 2048

/** What a sign-in needs from an app's document. */
type ClientMetadataDocument = { clientName: string; redirectUris: ReadonlyArray<string> }

type DocumentUrlCheck = { status: "accepted"; url: URL } | { status: "refused"; reason: string }

export type DocumentLoadResult =
  | { status: "loaded"; document: ClientMetadataDocument }
  /** The address breaks a rule, so nothing was downloaded. */
  | { status: "url_refused"; reason: string }
  /** `reason` is for the log only: it can name a private address. */
  | { status: "not_loaded"; host: string; reason: string }
  | { status: "not_valid"; host: string; reason: string }

/** Whether a `client_id` names a metadata document. The IDs /register hands out
 *  are UUIDs, so no ID is both. */
export const isDocumentUrl = (clientId: string): boolean => clientId.startsWith("https://")

/** A host name ending in a dot reaches the same server as one without. */
const hostnameWithoutFinalDot = (url: URL): string => url.hostname.replace(/\.$/, "")

/** Checks an app's address before anything is downloaded from it.
 *  - It must be spelled the way `URL` writes it back. The server compares the
 *    text and downloads from the parsed address, and this keeps the two the
 *    same: no dot segments, hidden characters or upper-case host.
 *  - It must not be on this server. A stranger could otherwise make the server
 *    call itself and use up the sign-in requests its own IP is allowed. */
const checkDocumentUrl = (documentUrl: string, serverUrl: URL): DocumentUrlCheck => {
  if (documentUrl.length > MAX_DOCUMENT_URL_LENGTH) {
    return { status: "refused", reason: `it is over ${MAX_DOCUMENT_URL_LENGTH} characters long` }
  }
  const url = URL.parse(documentUrl)

  if (url?.href !== documentUrl) {
    return { status: "refused", reason: "it is not a URL in normalized form" }
  }
  // Looks for the character, because an empty fragment leaves `URL.hash` empty.
  if (documentUrl.includes("#")) return { status: "refused", reason: "it has a fragment" }
  if (urlHasCredentials(url)) return { status: "refused", reason: "it has a user name" }
  if (url.pathname === "/") return { status: "refused", reason: "it has no path" }
  if (isIpHostname(url.hostname)) {
    return { status: "refused", reason: "its host is an IP address" }
  }
  if (hostnameWithoutFinalDot(url) === hostnameWithoutFinalDot(serverUrl)) {
    return { status: "refused", reason: "it is on this server" }
  }
  return { status: "accepted", url }
}

/** A document is public, so a method that needs a shared secret cannot work for
 *  its app, and the draft forbids listing one. */
const isSharedSecretMethod = (authMethod: string): boolean => {
  return authMethod.startsWith("client_secret_")
}

const AuthMethodSchema = z.string().refine((authMethod) => !isSharedSecretMethod(authMethod))

/** The fields this server reads. It ignores every other one, the app's public
 *  keys included, because it checks no signature from an app. */
const ClientMetadataDocumentSchema = z.object({
  client_id: z.string(),
  // Shown on the approval page, so a blank one would name no app.
  client_name: z.string().trim().min(1),
  redirect_uris: OAuthClientMetadataSchema.shape.redirect_uris.min(1),
  grant_types: z
    .array(z.string())
    .refine((grantTypes) => grantTypes.includes("authorization_code"))
    .optional(),
  response_types: z
    .array(z.string())
    .refine((responseTypes) => responseTypes.includes("code"))
    .optional(),
  token_endpoint_auth_method: AuthMethodSchema.optional(),
  token_endpoint_auth_methods_supported: z.array(AuthMethodSchema).optional(),
  client_secret: z.never().optional(),
  client_secret_expires_at: z.never().optional(),
})

const parseDocument = (
  json: unknown,
  documentUrl: string,
):
  | { status: "valid"; document: ClientMetadataDocument }
  | { status: "not_valid"; reason: string } => {
  const result = ClientMetadataDocumentSchema.safeParse(json)

  if (!result.success) {
    return { status: "not_valid", reason: `refused fields: ${listRefusedFields(result.error)}` }
  }
  const metadata = result.data

  if (metadata.client_id !== documentUrl) {
    return { status: "not_valid", reason: "client_id is not the document's address" }
  }

  // The list replaces the single field when both are present, and an app that
  // names no method uses "none" (section 5 of the draft).
  const authMethods = metadata.token_endpoint_auth_methods_supported ?? [
    metadata.token_endpoint_auth_method ?? "none",
  ]

  if (!authMethods.includes("none")) {
    return {
      status: "not_valid",
      reason: 'the app must authenticate, and this server accepts only "none"',
    }
  }
  return {
    status: "valid",
    document: { clientName: metadata.client_name, redirectUris: metadata.redirect_uris },
  }
}

/** Downloads an app's document and checks it. The server keeps no copy: it
 *  needs a document once per sign-in, and apps sign in a few times a month. */
export const loadClientMetadataDocument = async ({
  documentUrl,
  serverUrl,
}: {
  documentUrl: string
  serverUrl: URL
}): Promise<DocumentLoadResult> => {
  const urlCheck = checkDocumentUrl(documentUrl, serverUrl)

  if (urlCheck.status === "refused") return { status: "url_refused", reason: urlCheck.reason }
  const { url } = urlCheck
  const download = await fetchPublicJson({ url })

  if (download.status === "failed") {
    return {
      status: "not_loaded",
      host: url.host,
      reason: `${download.reason}: ${download.detail}`,
    }
  }
  const parsed = parseDocument(download.json, documentUrl)

  if (parsed.status === "not_valid") {
    return { status: "not_valid", host: url.host, reason: parsed.reason }
  }
  return { status: "loaded", document: parsed.document }
}

/** A loopback address without its port, or undefined for any other address and
 *  for one not spelled the way `URL` writes it back. */
const removeLoopbackPort = (redirectUri: string): string | undefined => {
  const url = URL.parse(redirectUri)

  if (url?.href !== redirectUri || !isLoopbackHostname(url.hostname)) return undefined
  url.port = ""
  return url.href
}

/** Whether a requested redirect address is the one in an app's document. The
 *  texts must be equal, except that a loopback address may use another port,
 *  because an app on the person's computer listens on whichever port is free.
 *  https://www.rfc-editor.org/rfc/rfc8252#section-7.3 */
export const documentRedirectUriMatches = ({
  requestedUri,
  registeredUri,
}: {
  requestedUri: string
  registeredUri: string
}): boolean => {
  if (requestedUri === registeredUri) return true
  const requestedWithoutPort = removeLoopbackPort(requestedUri)
  return (
    requestedWithoutPort !== undefined && requestedWithoutPort === removeLoopbackPort(registeredUri)
  )
}
