/** The `clients` table of oauth.db. It has one row per app that registered, and
 *  one per sign-in by an app with a metadata document. */

import type Database from "better-sqlite3"
import { randomBytes, randomUUID } from "node:crypto"
import { DateTime } from "luxon"
import type { OAuthClientInformationFull, OAuthClientMetadata } from "@modelcontextprotocol/server"
import type { Logger } from "../../../logger.js"
import { OAuthError } from "../utils/oauth-error.js"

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

// The sweep's partial index holds the issue time, read from the stored JSON,
// of each registration that never signed in. SQLite uses it only for a query
// that repeats the indexed expression and whose condition implies the
// index's, so the index and the sweep both build on these two constants.
const CLIENT_ISSUED_AT_EXPRESSION = "json_extract(data, '$.client_id_issued_at')"
const NEVER_SIGNED_IN_CONDITION = "signed_in_at IS NULL"

/** An app that registered. A row without a secret reads as missing, so every
 *  client the server hands out has one to check. */
export type RegisteredClient = OAuthClientInformationFull & {
  client_secret: string
  kind?: undefined
}

/** An app that publishes a metadata document. Its `client_id` is the document's
 *  address, which every copy of the app sends, and it has no secret. */
export type DocumentClient = { kind: "document"; client_id: string; client_name: string }

/** The JSON of a client row that stands for one sign-in by an app with a
 *  document. It has no secret, so getClient never returns it, and earlier
 *  versions of the server read it as no client too. */
type DocumentSignInData = { metadata_document_url: string; client_name: string }

/** What a client row records about a consent approved with a member secret:
 *  the member's name, and a keyed fingerprint of the secret, so a secret
 *  replaced under the same name no longer matches. */
export type MemberApproval = { name: string; secretFingerprint: string }

/** Whether a client has signed in, and if so the approval its current grant
 *  was issued under (null for MCP_AUTH_TOKEN). */
type SignedInGrant =
  { status: "never_signed_in" } | { status: "signed_in"; approval: MemberApproval | null }

/** Adds clients.signed_in_at to a database created before it existed and
 *  marks every existing client signed in. */
const addSignedInAtColumnAndMarkExistingClients = (db: Database.Database, logger: Logger): void => {
  // The column and its marks commit together. If the column committed
  // alone, the next boot would find it and skip the marks, and the sweep
  // would delete every signed-in client registered more than
  // NEVER_SIGNED_IN_CLIENT_MAX_AGE_S before the upgrade.
  const addColumnAndMarkClients = db.transaction((): number => {
    const hasSignedInAt = db
      .prepare("SELECT 1 FROM pragma_table_info('clients') WHERE name = 'signed_in_at'")
      .get()

    // A table prepareClientsTable has just created already has the column.
    if (hasSignedInAt) return 0
    db.exec("ALTER TABLE clients ADD COLUMN signed_in_at INTEGER")

    // Every row is marked because the old schema cannot tell which clients
    // signed in: one whose tokens were already purged looks like one that
    // never did.
    const { changes: markedClientCount } = db
      .prepare("UPDATE clients SET signed_in_at = ?")
      .run(DateTime.now().toUnixInteger())
    return markedClientCount
  })

  const markedClientCount = addColumnAndMarkClients()

  if (markedClientCount > 0) {
    logger.info("oauth_clients_marked_signed_in", { markedClientCount })
  }
}

/** Adds clients.approved_by and clients.approved_key to a database created
 *  before they existed. Existing rows keep NULL in both, which is what an
 *  approval with MCP_AUTH_TOKEN writes. */
const addApprovalColumns = (db: Database.Database): void => {
  // Both columns commit together. If one committed alone, the next boot would
  // find it and skip adding the other.
  const addColumns = db.transaction((): void => {
    const hasApprovedBy = db
      .prepare("SELECT 1 FROM pragma_table_info('clients') WHERE name = 'approved_by'")
      .get()

    // A table prepareClientsTable has just created already has both columns.
    if (hasApprovedBy) return
    db.exec("ALTER TABLE clients ADD COLUMN approved_by TEXT")
    db.exec("ALTER TABLE clients ADD COLUMN approved_key TEXT")
  })

  addColumns()
}

/** Creates the table, or brings one an earlier version created up to date. */
const prepareClientsTable = (db: Database.Database, logger: Logger): void => {
  db.exec(`
    CREATE TABLE IF NOT EXISTS clients (
      client_id TEXT PRIMARY KEY,
      data TEXT NOT NULL,
      signed_in_at INTEGER,
      approved_by TEXT,
      approved_key TEXT
    );
  `)

  addSignedInAtColumnAndMarkExistingClients(db, logger)
  addApprovalColumns(db)

  // A registration that never signed in and whose JSON SQLite's parser
  // refuses (nested past 1,000 levels) would stop the index build below,
  // and with it the boot. registerClient refuses such JSON, so only a
  // version without that check stored any. A signed-in row stays: the
  // index leaves it out, so neither the build nor the sweep parses it.
  const { changes: deletedUnreadableClientCount } = db
    .prepare(`DELETE FROM clients WHERE ${NEVER_SIGNED_IN_CONDITION} AND json_valid(data) = 0`)
    .run()

  if (deletedUnreadableClientCount > 0) {
    logger.warn("oauth_unreadable_clients_deleted", { deletedUnreadableClientCount })
  }

  // Lets the sweep, which runs before each registration is stored, read only
  // the rows it deletes instead of parsing every registration that never
  // signed in. It is created after:
  // - the migration, because its condition names signed_in_at;
  // - the delete above, because SQLite cannot build it over a row its JSON
  //   parser refuses.
  db.exec(`
    CREATE INDEX IF NOT EXISTS clients_never_signed_in_by_issued_at
    ON clients (${CLIENT_ISSUED_AT_EXPRESSION})
    WHERE ${NEVER_SIGNED_IN_CONDITION}
  `)
}

export class SqliteClientsStore {
  private readonly selectClientStmt: Database.Statement<[string], { data: string }>
  private readonly insertClientStmt: Database.Statement<[string, string]>
  private readonly markSignedInStmt: Database.Statement<[number, string]>
  private readonly deleteNeverSignedInClientsStmt: Database.Statement<[number]>
  private readonly jsonValidStmt: Database.Statement<[string], { valid: number }>
  private readonly recordApprovalStmt: Database.Statement<[string | null, string | null, string]>
  private readonly selectApprovedByStmt: Database.Statement<
    [string],
    { approved_by: string | null }
  >
  private readonly selectMemberApprovalsStmt: Database.Statement<
    [],
    { client_id: string; approved_by: string; approved_key: string }
  >
  private readonly selectSignedInApprovalStmt: Database.Statement<
    [string],
    { approved_by: string | null; approved_key: string | null }
  >

  constructor(
    db: Database.Database,
    private logger: Logger,
  ) {
    prepareClientsTable(db, logger)

    this.selectClientStmt = db.prepare("SELECT data FROM clients WHERE client_id = ?")
    this.insertClientStmt = db.prepare("INSERT INTO clients (client_id, data) VALUES (?, ?)")
    this.markSignedInStmt = db.prepare("UPDATE clients SET signed_in_at = ? WHERE client_id = ?")
    this.recordApprovalStmt = db.prepare(
      "UPDATE clients SET approved_by = ?, approved_key = ? WHERE client_id = ?",
    )
    this.selectApprovedByStmt = db.prepare("SELECT approved_by FROM clients WHERE client_id = ?")
    this.selectMemberApprovalsStmt = db.prepare(
      "SELECT client_id, approved_by, approved_key FROM clients WHERE approved_by IS NOT NULL AND approved_key IS NOT NULL",
    )
    this.selectSignedInApprovalStmt = db.prepare(
      "SELECT approved_by, approved_key FROM clients WHERE client_id = ? AND signed_in_at IS NOT NULL",
    )
    this.deleteNeverSignedInClientsStmt = db.prepare(`
      DELETE FROM clients
      WHERE ${NEVER_SIGNED_IN_CONDITION}
        AND ${CLIENT_ISSUED_AT_EXPRESSION} < ?
    `)
    this.jsonValidStmt = db.prepare("SELECT json_valid(?) AS valid")
  }

  /** Deletes every registration older than NEVER_SIGNED_IN_CLIENT_MAX_AGE_S
   *  that never signed in.
   *
   *  A swept client cannot recover on its own. /authorize answers its unknown
   *  ID with a page in the browser (authorize-handler.ts), where the client
   *  never sees the error, so the client keeps presenting that ID until its
   *  user follows the page and clears the saved sign-in. A client that
   *  signed in is therefore never swept. */
  sweepNeverSignedInClients(): void {
    const issuedBefore = DateTime.now().toUnixInteger() - NEVER_SIGNED_IN_CLIENT_MAX_AGE_S
    const { changes: sweptClientCount } = this.deleteNeverSignedInClientsStmt.run(issuedBefore)

    if (sweptClientCount === 0) return
    this.logger.info("oauth_clients_swept", {
      sweptClientCount,
      maxAgeSeconds: NEVER_SIGNED_IN_CLIENT_MAX_AGE_S,
    })
  }

  /** Stamps the time of the client's latest saved refresh token, and says
   *  whether the client's row still exists. The sweep reads only whether
   *  signed_in_at is set. */
  markSignedInIfRegistered(clientId: string): boolean {
    return this.markSignedInStmt.run(DateTime.now().toUnixInteger(), clientId).changes > 0
  }

  /** Records which member approved the client's latest consent; null
   *  clears it, for an approval with MCP_AUTH_TOKEN or a revoked grant. */
  recordApproval(clientId: string, approval: MemberApproval | null): void {
    this.recordApprovalStmt.run(
      approval?.name ?? null,
      approval?.secretFingerprint ?? null,
      clientId,
    )
  }

  /** The name of the member who approved the client's latest consent, or
   *  undefined when MCP_AUTH_TOKEN approved it or no such client is stored. It
   *  skips approved_key because createOAuthProvider, before it returns, clears
   *  every row whose member secret MEMBER_SECRETS no longer lists. */
  getApprovedBy(clientId: string): string | undefined {
    return this.selectApprovedByStmt.get(clientId)?.approved_by ?? undefined
  }

  /** The client's grant: `never_signed_in` when the client never signed in
   *  and so holds no grant, or `signed_in` with the approval its current grant
   *  was issued under, null for MCP_AUTH_TOKEN. */
  findSignedInApproval(clientId: string): SignedInGrant {
    const signedInClientRow = this.selectSignedInApprovalStmt.get(clientId)

    if (!signedInClientRow) return { status: "never_signed_in" }

    const memberApproval =
      signedInClientRow.approved_by && signedInClientRow.approved_key
        ? { name: signedInClientRow.approved_by, secretFingerprint: signedInClientRow.approved_key }
        : null
    return { status: "signed_in", approval: memberApproval }
  }

  listMemberApprovals(): ReadonlyArray<{ clientId: string } & MemberApproval> {
    return this.selectMemberApprovalsStmt.all().map((approvedClientRow) => {
      return {
        clientId: approvedClientRow.client_id,
        name: approvedClientRow.approved_by,
        secretFingerprint: approvedClientRow.approved_key,
      }
    })
  }

  getClient(clientId: string): RegisteredClient | undefined {
    const row = this.selectClientStmt.get(clientId)

    if (!row) return undefined
    const parsed: OAuthClientInformationFull = JSON.parse(row.data)
    const { client_secret: clientSecret } = parsed

    // registerClient always issues a secret, so a row without one is a sign-in
    // by an app with a metadata document, or database corruption. Treating it
    // as missing means no registered app is ever accepted without its secret.
    if (!clientSecret) return undefined
    return { ...parsed, client_secret: clientSecret }
  }

  /** Adds the row that stands for one sign-in by an app with a metadata
   *  document, and returns the row's new ID. Every copy of the app sends the
   *  same `client_id`, so a row per sign-in is what lets one person's sign-in
   *  end without ending anyone else's.
   *
   *  Call it in the transaction that saves the sign-in's refresh token
   *  (saveSignIn). The sweep skips a row with no issue time, so one left
   *  without a token would stay forever. */
  addDocumentSignIn(client: DocumentClient): string {
    const rowId = randomUUID()
    const signInData: DocumentSignInData = {
      metadata_document_url: client.client_id,
      client_name: client.client_name,
    }
    this.insertClientStmt.run(rowId, JSON.stringify(signInData))
    return rowId
  }

  /** The address of the document a row's sign-in was made with, or undefined
   *  for a registered app's row and for a row that does not exist. A registered
   *  app cannot put `metadata_document_url` in its own row, because /register
   *  drops every field its schema does not define. */
  findDocumentUrl(clientId: string): string | undefined {
    const row = this.selectClientStmt.get(clientId)

    if (!row) return undefined
    const parsed: Partial<DocumentSignInData> = JSON.parse(row.data)
    return parsed.metadata_document_url
  }

  /** Generates the client's credentials. Every client gets a secret that never
   *  expires, including one that registered with token_endpoint_auth_method
   *  "none". */
  registerClient(metadata: OAuthClientMetadata): RegisteredClient {
    const full: RegisteredClient = {
      ...metadata,
      token_endpoint_auth_method: "client_secret_post",
      client_id: randomUUID(),
      client_id_issued_at: DateTime.now().toUnixInteger(),
      client_secret: randomBytes(32).toString("hex"),
      // RFC 7591 §3.2.1 defines 0 as a secret that never expires.
      client_secret_expires_at: 0,
    }
    const serializedClient = JSON.stringify(full)

    // The cap counts UTF-8 bytes, which is what SQLite stores. String length
    // counts UTF-16 units, so it would undercount any character beyond ASCII.
    const storedBytes = Buffer.byteLength(serializedClient)

    if (storedBytes > MAX_STORED_CLIENT_BYTES) {
      this.logger.warn("oauth_client_registration_refused", { reason: "too_large", storedBytes })
      throw new OAuthError("invalid_client_metadata", "Client metadata is too large to store")
    }

    // The sweep's index reads each new registration with SQLite's JSON
    // parser, which refuses nesting past 1,000 levels:
    // - /register accepts any JSON as jwks, a client's inline public keys
    //   (https://www.rfc-editor.org/rfc/rfc7591#section-2);
    // - the INSERT below would fail on such JSON with a raw SQLite error,
    //   which /register would answer with a 500, not the 400 an OAuthError
    //   gets;
    // - the size cap above does not stop such JSON, since 1,001 levels fit in
    //   about 2 KB;
    // - asking SQLite itself keeps this check exact.
    const jsonValidRow = this.jsonValidStmt.get(serializedClient)

    if (!jsonValidRow) throw new Error("SELECT json_valid returned no row")
    const readableBySqlite = jsonValidRow.valid === 1

    if (!readableBySqlite) {
      this.logger.warn("oauth_client_registration_refused", { reason: "unreadable_json" })
      throw new OAuthError(
        "invalid_client_metadata",
        "Client metadata is nested too deeply to store",
      )
    }

    // The /register rate limit bounds how fast rows arrive; sweeping before
    // each insert bounds how long the ones that never sign in stay.
    this.sweepNeverSignedInClients()
    this.insertClientStmt.run(full.client_id, serializedClient)
    this.logger.info("oauth_client_registered", {
      clientId: full.client_id,
      clientName: full.client_name ?? null,
    })
    return full
  }
}
