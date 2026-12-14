/** The two kinds of app that can sign in: one that registered with this server,
 *  and one that names a metadata document instead. */

import type { OAuthClientInformationFull } from "@modelcontextprotocol/server"

/** An app that registered. It always has a secret to check, because ClientsStore
 *  reads a row without one as missing. */
export type RegisteredClient = OAuthClientInformationFull & {
  client_secret: string
  kind?: undefined
}

/** An app that publishes a metadata document. Its `client_id` is the document's
 *  address, which every copy of the app sends, and it has no secret. */
export type DocumentClient = { kind: "document"; client_id: string; client_name: string }

/** The app that sends a token request. One with a document sends only its
 *  address, so its name is not known there. */
export type TokenRequestClient = RegisteredClient | Omit<DocumentClient, "client_name">

/** Whether a `client_id` names a metadata document. The IDs /register hands out
 *  are UUIDs, so no ID is both. */
export const isDocumentUrl = (clientId: string): boolean => clientId.startsWith("https://")

/** The host an app's metadata document is on, or undefined for an app that
 *  registered. */
export const findDocumentHost = (client: RegisteredClient | DocumentClient): string | undefined => {
  return client.kind === "document" ? new URL(client.client_id).host : undefined
}
