/** The registrations in the `clients` table: one row per app that registered. */

import type Database from "better-sqlite3"
import { randomBytes, randomUUID } from "node:crypto"
import { DateTime } from "luxon"
import type { OAuthClientInformationFull, OAuthClientMetadata } from "@modelcontextprotocol/server"
import type { Logger } from "../../../logger.js"
import { OAuthError } from "../utils/oauth-error.js"
import { CLIENT_ISSUED_AT_EXPRESSION, NEVER_SIGNED_IN_CONDITION } from "./clients-table.js"

// Caps the UTF-8 size of a stored client registration:
// - /register's body cap (REGISTRATION_BODY_LIMIT_BYTES in oauth-routes.ts)
//   limits what is parsed, and the stored form of a parsed body can be longer
//   than the body, so storage has its own cap.
// - The extra 1 KB over the body cap covers the credentials registerClient
//   adds (under 300 bytes). Real clients store under 500 bytes.
const MAX_STORED_CLIENT_BYTES = 9 * 1024

// A registration older than this that never signed in is swept. A client
// has signed in once the server has saved a refresh token for it.
// - The sweep exists because /register needs no sign-in, so the age bounds
//   how much disk anyone can fill through it. Clients also register more
//   than once per connect, and only one of those registrations signs in.
// - An hour cuts off only a late sign-in. A consent request and an
//   authorization code each live ten minutes, so a sign-in the sweep cuts
//   off reached /authorize more than 40 minutes after registering. Consent
//   follows registration within two minutes in practice.
const NEVER_SIGNED_IN_CLIENT_MAX_AGE_S = 60 * 60

/** An app that registered. It always has a secret to check, because getClient
 *  reads a row without one as missing. */
export type RegisteredClient = OAuthClientInformationFull & { client_secret: string }

type RegistrationsStore = {
  sweepNeverSignedInClients: () => void
  getClient: (clientId: string) => RegisteredClient | undefined
  registerClient: (metadata: OAuthClientMetadata) => RegisteredClient
}

export const createRegistrationsStore = (
  db: Database.Database,
  logger: Logger,
): RegistrationsStore => {
  const selectClientStmt = db.prepare<[string], { data: string }>(
    "SELECT data FROM clients WHERE client_id = ?",
  )
  const insertClientStmt = db.prepare<[string, string]>(
    "INSERT INTO clients (client_id, data) VALUES (?, ?)",
  )
  const deleteNeverSignedInClientsStmt = db.prepare<[number]>(`
    DELETE FROM clients
    WHERE ${NEVER_SIGNED_IN_CONDITION}
      AND ${CLIENT_ISSUED_AT_EXPRESSION} < ?
  `)
  const jsonValidStmt = db.prepare<[string], { valid: number }>("SELECT json_valid(?) AS valid")

  /** Deletes every registration older than NEVER_SIGNED_IN_CLIENT_MAX_AGE_S
   *  that never signed in.
   *
   *  A swept client cannot recover on its own. /authorize answers its unknown
   *  ID with a page in the browser (authorize-handler.ts), where the client
   *  never sees the error, so the client keeps presenting that ID until its
   *  user follows the page and clears the saved sign-in. A client that
   *  signed in is therefore never swept. */
  const sweepNeverSignedInClients = (): void => {
    const issuedBefore = DateTime.now().toUnixInteger() - NEVER_SIGNED_IN_CLIENT_MAX_AGE_S
    const { changes: sweptClientCount } = deleteNeverSignedInClientsStmt.run(issuedBefore)

    if (sweptClientCount === 0) return
    logger.info("oauth_clients_swept", {
      sweptClientCount,
      maxAgeSeconds: NEVER_SIGNED_IN_CLIENT_MAX_AGE_S,
    })
  }

  return {
    sweepNeverSignedInClients,

    getClient: (clientId) => {
      const row = selectClientStmt.get(clientId)

      if (!row) return undefined
      const parsed: OAuthClientInformationFull = JSON.parse(row.data)
      const { client_secret: clientSecret } = parsed

      // registerClient always issues a secret, so a row without one is a sign-in
      // or database corruption. Treating it as missing means no registered app is
      // ever accepted without its secret.
      if (!clientSecret) return undefined
      return { ...parsed, client_secret: clientSecret }
    },

    /** Stores an app's registration and returns it with its new credentials.
     *  Every client gets a secret that never expires, including one that
     *  registered with token_endpoint_auth_method "none". */
    registerClient: (metadata) => {
      const registeredClient: RegisteredClient = {
        ...metadata,
        token_endpoint_auth_method: "client_secret_post",
        client_id: randomUUID(),
        client_id_issued_at: DateTime.now().toUnixInteger(),
        client_secret: randomBytes(32).toString("hex"),
        // RFC 7591 §3.2.1 defines 0 as a secret that never expires.
        client_secret_expires_at: 0,
      }
      const serializedClient = JSON.stringify(registeredClient)

      // The cap counts UTF-8 bytes, which is what SQLite stores. String length
      // counts UTF-16 units, so it would undercount any character beyond ASCII.
      const storedBytes = Buffer.byteLength(serializedClient)

      if (storedBytes > MAX_STORED_CLIENT_BYTES) {
        logger.warn("oauth_client_registration_refused", { reason: "too_large", storedBytes })
        throw new OAuthError("invalid_client_metadata", "Client metadata is too large to store")
      }

      // SQLite's JSON parser refuses nesting past 1,000 levels, which fit in about
      // 2 KB, and /register accepts any JSON as jwks, a client's inline public keys
      // (https://www.rfc-editor.org/rfc/rfc7591#section-2). Without this check the
      // INSERT below would fail with a raw SQLite error, and /register would answer
      // with a 500, not the 400 an OAuthError gets.
      const jsonValidRow = jsonValidStmt.get(serializedClient)

      if (!jsonValidRow) throw new Error("SELECT json_valid returned no row")
      const readableBySqlite = jsonValidRow.valid === 1

      if (!readableBySqlite) {
        logger.warn("oauth_client_registration_refused", { reason: "unreadable_json" })
        throw new OAuthError(
          "invalid_client_metadata",
          "Client metadata is nested too deeply to store",
        )
      }

      // The /register rate limit bounds how fast rows arrive; sweeping before
      // each insert bounds how long the ones that never sign in stay.
      sweepNeverSignedInClients()
      insertClientStmt.run(registeredClient.client_id, serializedClient)
      logger.info("oauth_client_registered", {
        clientId: registeredClient.client_id,
        clientName: registeredClient.client_name ?? null,
      })
      return registeredClient
    },
  }
}
