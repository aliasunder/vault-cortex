/** Stores the browsers that are signed in to the owner's dashboard. A row holds no
 *  session ID, only a key made from it (dashboard/dashboard-sessions.ts), and nothing
 *  about the browser, the device or the place. */

import type Database from "better-sqlite3"

export type StoredDashboardSession = {
  /** Whether "Stay signed in on this browser" was ticked. */
  staysSignedIn: boolean
  /** In Unix seconds. */
  lastUsedAt: number
}

export type DashboardSessionsStore = {
  addSession: (session: StoredDashboardSession & { storageKey: string }) => void
  findSession: (storageKey: string) => StoredDashboardSession | undefined
  /** Changes nothing when the row is gone, so a use never brings back a session that was
   *  just ended. */
  setLastUse: (storageKey: string, lastUsedAt: number) => void
  deleteSession: (storageKey: string) => void
  deleteAllSessions: () => void
  /** Deletes the sessions of one kind whose last use is outside the two times. */
  deleteSessionsUsedOutside: (range: {
    staysSignedIn: boolean
    earliest: number
    latest: number
  }) => void
}

// SQLite has no boolean, so a ticked box is stored as 1.
const toStoredFlag = (flag: boolean): number => (flag ? 1 : 0)

export const createDashboardSessionsStore = (db: Database.Database): DashboardSessionsStore => {
  const insertSessionStmt = db.prepare<
    [{ storageKey: string; staysSignedIn: number; lastUsedAt: number }]
  >(`
    INSERT INTO dashboard_sessions (session_key, stays_signed_in, last_used_at)
    VALUES (@storageKey, @staysSignedIn, @lastUsedAt)
  `)
  const selectSessionStmt = db.prepare<[string], { staysSignedIn: number; lastUsedAt: number }>(
    "SELECT stays_signed_in AS staysSignedIn, last_used_at AS lastUsedAt FROM dashboard_sessions WHERE session_key = ?",
  )
  const updateLastUseStmt = db.prepare<[{ storageKey: string; lastUsedAt: number }]>(
    "UPDATE dashboard_sessions SET last_used_at = @lastUsedAt WHERE session_key = @storageKey",
  )
  const deleteSessionStmt = db.prepare<[string]>(
    "DELETE FROM dashboard_sessions WHERE session_key = ?",
  )
  const deleteAllSessionsStmt = db.prepare<[]>("DELETE FROM dashboard_sessions")
  const deleteUsedOutsideStmt = db.prepare<
    [{ staysSignedIn: number; earliest: number; latest: number }]
  >(`
    DELETE FROM dashboard_sessions
    WHERE stays_signed_in = @staysSignedIn AND last_used_at NOT BETWEEN @earliest AND @latest
  `)

  return {
    addSession: ({ staysSignedIn, ...session }) => {
      insertSessionStmt.run({ ...session, staysSignedIn: toStoredFlag(staysSignedIn) })
    },
    findSession: (storageKey) => {
      const row = selectSessionStmt.get(storageKey)
      return row && { ...row, staysSignedIn: row.staysSignedIn === 1 }
    },
    setLastUse: (storageKey, lastUsedAt) => {
      updateLastUseStmt.run({ storageKey, lastUsedAt })
    },
    deleteSession: (storageKey) => {
      deleteSessionStmt.run(storageKey)
    },
    deleteAllSessions: () => {
      deleteAllSessionsStmt.run()
    },
    deleteSessionsUsedOutside: ({ staysSignedIn, ...range }) => {
      deleteUsedOutsideStmt.run({ ...range, staysSignedIn: toStoredFlag(staysSignedIn) })
    },
  }
}
