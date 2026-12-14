/** The two ways an app introduces itself: with the ID and secret it was given
 *  when it registered, or with the address of its metadata document. */

import type { OAuthClientInformationFull } from "@modelcontextprotocol/server"

/** An app that registered. It always has a secret to check, because
 *  RegistrationsStore reads a row without one as missing. */
export type RegisteredClient = OAuthClientInformationFull & { client_secret: string }

/** Whether a `client_id` names a metadata document. The IDs /register hands out
 *  are UUIDs, so no ID is both. */
export const isDocumentUrl = (clientId: string): boolean => clientId.startsWith("https://")
