/** Stores refresh tokens, live and consumed, each under a key made from the token.
 *  In both tables client_id is the ID of the sign-in that owns the token, or of the
 *  app's registration in a row an earlier version wrote. */

import type Database from "better-sqlite3"

// Every stored refresh-token key starts with this prefix. Raw tokens
// are bare hex, so the prefix is what tells a keyed row from one written
// by a version that stored tokens in plaintext — including rows written
// after a rollback to such a version.
export const REFRESH_TOKEN_KEY_PREFIX = "hmac-sha256:"

export type RefreshTokensStore = {
  addToken: (token: {
    storageKey: string
    signInId: string
    scopes: string
    expiresAt: number
    /** Undefined leaves the row unmarked. */
    serverTokenFingerprint: string | undefined
  }) => void
  findToken: (
    storageKey: string,
  ) => { signInId: string; scopes: string; expiresAt: number } | undefined
  deleteToken: (storageKey: string) => void
  deleteExpiredTokens: (nowSeconds: number) => void
  deleteTokensBySignIn: (signInId: string) => void
  addConsumedToken: (token: { storageKey: string; signInId: string; expiresAt: number }) => void
  findUnexpiredConsumedToken: (
    storageKey: string,
    nowSeconds: number,
  ) => { signInId: string } | undefined
  deleteConsumedToken: (storageKey: string) => void
  deleteExpiredConsumedTokens: (nowSeconds: number) => void
  deleteConsumedTokensBySignIn: (signInId: string) => void
}

export const createRefreshTokensStore = (db: Database.Database): RefreshTokensStore => {
  const insertRefreshTokenStmt = db.prepare<
    [
      {
        storageKey: string
        signInId: string
        scopes: string
        expiresAt: number
        serverTokenFingerprint: string | null
      },
    ]
  >(`
    INSERT INTO refresh_tokens (token, client_id, scopes, expires_at, server_token_fingerprint)
    VALUES (@storageKey, @signInId, @scopes, @expiresAt, @serverTokenFingerprint)
  `)
  const selectRefreshTokenStmt = db.prepare<
    [string],
    { signInId: string; scopes: string; expiresAt: number }
  >(
    "SELECT client_id AS signInId, scopes, expires_at AS expiresAt FROM refresh_tokens WHERE token = ?",
  )
  const deleteRefreshTokenStmt = db.prepare<[string]>("DELETE FROM refresh_tokens WHERE token = ?")
  const deleteExpiredRefreshTokensStmt = db.prepare<[number]>(
    "DELETE FROM refresh_tokens WHERE expires_at < ?",
  )
  const deleteSignInRefreshTokensStmt = db.prepare<[string]>(
    "DELETE FROM refresh_tokens WHERE client_id = ?",
  )
  const insertConsumedRefreshTokenStmt = db.prepare<
    [{ storageKey: string; signInId: string; expiresAt: number }]
  >(
    "INSERT OR IGNORE INTO consumed_refresh_tokens (token, client_id, expires_at) VALUES (@storageKey, @signInId, @expiresAt)",
  )

  // The expires_at bound makes an expired replay a plain invalid_grant, not a
  // reuse that ends the sign-in, no matter when the purge last ran. Whoever comes
  // back that late signs in again, and a device that has renewed since stays
  // connected.
  const selectConsumedRefreshTokenStmt = db.prepare<[string, number], { signInId: string }>(
    "SELECT client_id AS signInId FROM consumed_refresh_tokens WHERE token = ? AND expires_at >= ?",
  )
  const deleteConsumedRefreshTokenStmt = db.prepare<[string]>(
    "DELETE FROM consumed_refresh_tokens WHERE token = ?",
  )
  const deleteExpiredConsumedTokensStmt = db.prepare<[number]>(
    "DELETE FROM consumed_refresh_tokens WHERE expires_at < ?",
  )
  const deleteSignInConsumedTokensStmt = db.prepare<[string]>(
    "DELETE FROM consumed_refresh_tokens WHERE client_id = ?",
  )

  return {
    addToken: ({ serverTokenFingerprint, ...token }) => {
      insertRefreshTokenStmt.run({
        ...token,
        serverTokenFingerprint: serverTokenFingerprint ?? null,
      })
    },
    findToken: (storageKey) => selectRefreshTokenStmt.get(storageKey),
    deleteToken: (storageKey) => {
      deleteRefreshTokenStmt.run(storageKey)
    },
    deleteExpiredTokens: (nowSeconds) => {
      deleteExpiredRefreshTokensStmt.run(nowSeconds)
    },
    deleteTokensBySignIn: (signInId) => {
      deleteSignInRefreshTokensStmt.run(signInId)
    },
    addConsumedToken: (token) => {
      insertConsumedRefreshTokenStmt.run(token)
    },
    findUnexpiredConsumedToken: (storageKey, nowSeconds) => {
      return selectConsumedRefreshTokenStmt.get(storageKey, nowSeconds)
    },
    deleteConsumedToken: (storageKey) => {
      deleteConsumedRefreshTokenStmt.run(storageKey)
    },
    deleteExpiredConsumedTokens: (nowSeconds) => {
      deleteExpiredConsumedTokensStmt.run(nowSeconds)
    },
    deleteConsumedTokensBySignIn: (signInId) => {
      deleteSignInConsumedTokensStmt.run(signInId)
    },
  }
}
