/** The `clients` table of oauth.db: its columns, its upgrades and its index. It
 *  holds two kinds of row, told apart by the JSON in `data`:
 *  - a registration has a `client_secret` and no `app_id`
 *    (registrations-store.ts);
 *  - a sign-in has an `app_id` and no `client_secret` (sign-ins-store.ts).
 *
 *  `approved_by` is the member who approved a sign-in, and `approved_key` the
 *  fingerprint of their secret. A registration has them too when that member
 *  signed in with it on an earlier version.
 *
 *  Both are in one table because earlier versions of the server read a member's
 *  approval there. After a rollback they still end a removed member's
 *  sign-ins. */

import type Database from "better-sqlite3"
import { DateTime } from "luxon"
import type { Logger } from "../../../logger.js"

// The sweep's partial index holds the issue time, read from the stored JSON,
// of each registration that never signed in. SQLite uses it only for a query
// that repeats the indexed expression and whose condition implies the
// index's, so the index and the sweep both build on these two constants.
export const CLIENT_ISSUED_AT_EXPRESSION = "json_extract(data, '$.client_id_issued_at')"
export const NEVER_SIGNED_IN_CONDITION = "signed_in_at IS NULL"

/** Adds clients.signed_in_at to a database created before it existed and
 *  marks every existing client signed in. */
const addSignedInAtColumnAndMarkExistingClients = (db: Database.Database, logger: Logger): void => {
  // The column and its marks commit together. If the column committed
  // alone, the next boot would find it and skip the marks, and the sweep
  // would delete every signed-in client registered more than
  // NEVER_SIGNED_IN_CLIENT_MAX_AGE_S (registrations-store.ts) before the
  // upgrade.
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
export const prepareClientsTable = (db: Database.Database, logger: Logger): void => {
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
