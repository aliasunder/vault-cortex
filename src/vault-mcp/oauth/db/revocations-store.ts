/** Stores the access tokens revoked one by one, and a cutoff for each sign-in that
 *  ended. A cutoff is a revoked_clients row. Its client_id is the sign-in's ID, or
 *  the app's registration for tokens an earlier version issued, and an access token
 *  minted before its revoked_at is refused. */

import type Database from "better-sqlite3"

export type RevocationsStore = {
  addRevokedToken: (token: string, revokedAt: number) => void
  isTokenRevoked: (token: string) => boolean
  /** Returns how many it deleted. */
  deleteTokensRevokedBefore: (revokedBefore: number) => number
  setSignInCutoff: (signInId: string, cutoff: number) => void
  findSignInCutoff: (signInId: string) => number | undefined
  /** Returns how many it deleted. */
  deleteSignInCutoffsBefore: (cutoffBefore: number) => number
}

export const createRevocationsStore = (db: Database.Database): RevocationsStore => {
  const insertRevokedTokenStmt = db.prepare<[string, number]>(
    "INSERT OR IGNORE INTO revoked_tokens (token, revoked_at) VALUES (?, ?)",
  )
  const selectRevokedTokenStmt = db.prepare<[string]>(
    "SELECT 1 FROM revoked_tokens WHERE token = ?",
  )
  const deleteExpiredRevokedTokensStmt = db.prepare<[number]>(
    "DELETE FROM revoked_tokens WHERE revoked_at < ?",
  )
  const insertCutoffStmt = db.prepare<[string, number]>(
    "INSERT OR REPLACE INTO revoked_clients (client_id, revoked_at) VALUES (?, ?)",
  )
  const selectCutoffStmt = db.prepare<[string], { revoked_at: number }>(
    "SELECT revoked_at FROM revoked_clients WHERE client_id = ?",
  )
  const deleteExpiredCutoffsStmt = db.prepare<[number]>(
    "DELETE FROM revoked_clients WHERE revoked_at < ?",
  )

  return {
    addRevokedToken: (token, revokedAt) => {
      insertRevokedTokenStmt.run(token, revokedAt)
    },
    isTokenRevoked: (token) => Boolean(selectRevokedTokenStmt.get(token)),
    deleteTokensRevokedBefore: (revokedBefore) => {
      return deleteExpiredRevokedTokensStmt.run(revokedBefore).changes
    },
    setSignInCutoff: (signInId, cutoff) => {
      insertCutoffStmt.run(signInId, cutoff)
    },
    findSignInCutoff: (signInId) => selectCutoffStmt.get(signInId)?.revoked_at,
    deleteSignInCutoffsBefore: (cutoffBefore) => {
      return deleteExpiredCutoffsStmt.run(cutoffBefore).changes
    },
  }
}
