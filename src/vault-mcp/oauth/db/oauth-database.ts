/** Opens oauth.db and brings every table up to date. */

import Database from "better-sqlite3"
import type { Logger } from "../../../logger.js"
import { prepareClientsTable } from "./clients-table.js"
import { REFRESH_TOKEN_KEY_PREFIX } from "./refresh-tokens-store.js"

/** Migration for DBs created before sliding expiry: add expires_at
 *  with DEFAULT 0 so any pre-migration row is treated as expired on
 *  first read. Accepted trade-off — a one-time forced re-auth for any
 *  currently-active session — and it keeps the new column NOT NULL
 *  without an arbitrary backfill timestamp. */
const addRefreshTokenExpiryColumn = (db: Database.Database): void => {
  const hasExpiresAt = db
    .prepare("SELECT 1 FROM pragma_table_info('refresh_tokens') WHERE name = 'expires_at'")
    .get()

  if (hasExpiresAt) return
  db.exec("ALTER TABLE refresh_tokens ADD COLUMN expires_at INTEGER NOT NULL DEFAULT 0")
}

/** Adds refresh_tokens.server_token_fingerprint to a database created before it
 *  existed. Existing rows keep NULL, and so do rows an earlier version writes
 *  after a rollback. */
const addServerTokenFingerprintColumn = (db: Database.Database): void => {
  const hasFingerprint = db
    .prepare(
      "SELECT 1 FROM pragma_table_info('refresh_tokens') WHERE name = 'server_token_fingerprint'",
    )
    .get()

  if (hasFingerprint) return
  db.exec("ALTER TABLE refresh_tokens ADD COLUMN server_token_fingerprint TEXT")
}

export const createOAuthDatabase = (dbPath: string, logger: Logger): Database.Database => {
  const db = new Database(dbPath)
  db.pragma("journal_mode = WAL") // concurrent reads during writes

  // In these tables `client_id` is a sign-in's ID, or the app's registration in a
  // row an earlier version wrote. `token` is a key made from a refresh token
  // (refreshTokenStorageKey in sign-ins/active-sign-ins.ts), except in
  // revoked_tokens, which holds an access token itself. `revoked_clients` holds a
  // cutoff for each ended sign-in, and its older access tokens are refused.
  // `server_token_fingerprint` tells which MCP_AUTH_TOKEN a refresh token was saved
  // under (serverTokenFingerprint in sign-ins/active-sign-ins.ts). The browsers signed in
  // to the owner's dashboard are in `dashboard_sessions`, apart from every app.
  db.exec(`
    CREATE TABLE IF NOT EXISTS refresh_tokens (
      token TEXT PRIMARY KEY,
      client_id TEXT NOT NULL,
      scopes TEXT NOT NULL,
      expires_at INTEGER NOT NULL,
      server_token_fingerprint TEXT
    );
    CREATE TABLE IF NOT EXISTS revoked_tokens (
      token TEXT PRIMARY KEY,
      revoked_at INTEGER NOT NULL
    );
    CREATE TABLE IF NOT EXISTS consumed_refresh_tokens (
      token TEXT PRIMARY KEY,
      client_id TEXT NOT NULL,
      expires_at INTEGER NOT NULL
    );
    CREATE TABLE IF NOT EXISTS revoked_clients (
      client_id TEXT PRIMARY KEY,
      revoked_at INTEGER NOT NULL
    );
    CREATE TABLE IF NOT EXISTS dashboard_sessions (
      session_key TEXT PRIMARY KEY,
      stays_signed_in INTEGER NOT NULL,
      last_used_at INTEGER NOT NULL
    );
  `)

  addRefreshTokenExpiryColumn(db)
  addServerTokenFingerprintColumn(db)
  prepareClientsTable(db, logger)

  // Rows whose key lacks the prefix hold raw tokens written by a version
  // that stored them in plaintext; the keyed lookup can never match them,
  // so clear them on every boot. Each affected client re-authorizes once
  // through the consent page.
  const { changes: clearedPlaintextTokenCount } = db
    .prepare("DELETE FROM refresh_tokens WHERE token NOT LIKE ?")
    .run(`${REFRESH_TOKEN_KEY_PREFIX}%`)

  if (clearedPlaintextTokenCount > 0) {
    logger.info("oauth_refresh_tokens_cleared", {
      reason: "plaintext_rows",
      rows: clearedPlaintextTokenCount,
    })
  }
  return db
}
