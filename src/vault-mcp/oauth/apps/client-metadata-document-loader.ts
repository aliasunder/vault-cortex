/** Tells whether a `client_id` belongs to an app that signs in without
 *  registering, and loads that app's document. Such an app's `client_id` is the
 *  `https` address of a JSON document that describes it, a Client ID Metadata
 *  Document (CIMD). Loading one takes three steps:
 *  1. check the address;
 *  2. download the document (utils/fetch-public-json.ts);
 *  3. check what the document says.
 *
 *  The rules follow this IETF draft:
 *  https://datatracker.ietf.org/doc/html/draft-ietf-oauth-client-id-metadata-document-03 */

import { OAuthClientMetadataSchema } from "@modelcontextprotocol/core"
import { z } from "zod"
import { urlHasCredentials } from "../../../utils/url-has-credentials.js"
import { fetchPublicJson } from "../utils/fetch-public-json.js"
import { listRefusedFields } from "../utils/oauth-error.js"

/** What a sign-in needs from an app's document. */
type ClientMetadataDocument = { clientName: string; redirectUris: ReadonlyArray<string> }

export type DocumentLoadResult =
  | { status: "loaded"; document: ClientMetadataDocument }
  /** The address breaks a rule, so nothing was downloaded. */
  | { status: "url_refused"; reason: string }
  /** `detail` is for the log only: it can name a private address. */
  | { status: "not_loaded"; host: string; detail: string }
  | { status: "not_valid"; host: string; detail: string }

type DocumentUrlCheck =
  { status: "accepted"; url: URL } | Extract<DocumentLoadResult, { status: "url_refused" }>

/** Whether a `client_id` names a metadata document. The IDs /register hands out
 *  are UUIDs, so no ID is both. */
export const isDocumentUrl = (clientId: string): boolean => clientId.startsWith("https://")

/** A host name ending in a dot reaches the same server as one without. */
const hostnameWithoutFinalDot = (url: URL): string => url.hostname.replace(/\.$/, "")

/** Checks an app's address before anything is downloaded from it.
 *  - It must be spelled the way `URL` writes it back. The server compares the
 *    text with the `client_id` inside the document and downloads from the
 *    parsed address, and this keeps the two the same: no dot segments, hidden
 *    characters or upper-case host.
 *  - It must not be on this server. A stranger could otherwise make the server
 *    call itself, and the rate limiter in oauth-routes.ts would count those
 *    calls against the server's own IP. */
const checkDocumentUrl = (documentUrl: string, serverUrl: URL): DocumentUrlCheck => {
  const url = URL.parse(documentUrl)

  if (url?.href !== documentUrl) {
    return { status: "url_refused", reason: "it is not a URL in normalized form" }
  }
  // Looks for the character, because an empty fragment leaves `URL.hash` empty.
  if (documentUrl.includes("#")) return { status: "url_refused", reason: "it has a fragment" }
  if (urlHasCredentials(url)) return { status: "url_refused", reason: "it has a user name" }
  if (url.pathname === "/") return { status: "url_refused", reason: "it has no path" }
  if (hostnameWithoutFinalDot(url) === hostnameWithoutFinalDot(serverUrl)) {
    return { status: "url_refused", reason: "it is on this server" }
  }
  return { status: "accepted", url }
}

/** The fields this server reads. It ignores every other one, an app's keys and
 *  secrets included, because it never asks such an app to authenticate. */
const ClientMetadataDocumentSchema = z.object({
  client_id: z.string(),
  client_name: z.string(),
  // The SDK's schema, which /register uses too. It refuses a `javascript:`,
  // `data:` or `vbscript:` address.
  redirect_uris: OAuthClientMetadataSchema.shape.redirect_uris.min(1),
  grant_types: z
    .array(z.string())
    .refine((grantTypes) => grantTypes.includes("authorization_code"))
    .optional(),
  response_types: z
    .array(z.string())
    .refine((responseTypes) => responseTypes.includes("code"))
    .optional(),
  token_endpoint_auth_method: z.string().optional(),
  token_endpoint_auth_methods_supported: z.array(z.string()).optional(),
})

const parseDocument = ({
  json,
  documentUrl,
  host,
}: {
  json: unknown
  documentUrl: string
  host: string
}): Extract<DocumentLoadResult, { status: "loaded" | "not_valid" }> => {
  const result = ClientMetadataDocumentSchema.safeParse(json)

  if (!result.success) {
    return {
      status: "not_valid",
      host,
      detail: `refused fields: ${listRefusedFields(result.error)}`,
    }
  }
  const metadata = result.data

  if (metadata.client_id !== documentUrl) {
    return { status: "not_valid", host, detail: "client_id is not the document's address" }
  }

  // The list replaces the single field when both are present, and an app that
  // names no method uses "none" (section 5 of the draft).
  const authMethods = metadata.token_endpoint_auth_methods_supported ?? [
    metadata.token_endpoint_auth_method ?? "none",
  ]

  if (!authMethods.includes("none")) {
    return {
      status: "not_valid",
      host,
      detail: 'the app must authenticate, and this server accepts only "none"',
    }
  }
  return {
    status: "loaded",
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

  if (urlCheck.status === "url_refused") return urlCheck
  const { url } = urlCheck
  const download = await fetchPublicJson(url)

  if (download.status === "failed") {
    return {
      status: "not_loaded",
      host: url.host,
      detail: `${download.reason}: ${download.detail}`,
    }
  }
  return parseDocument({ json: download.json, documentUrl, host: url.host })
}
