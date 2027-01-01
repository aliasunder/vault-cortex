/** Starts, checks and ends the sessions of the browsers that are signed in to the
 *  dashboard. They are in the database, so a browser stays signed in over a restart. */

import { createHmac, randomBytes, scryptSync } from "node:crypto"
import { DateTime } from "luxon"
import type { Logger } from "../../logger.js"
import { describeErrorForLog } from "../../utils/describe-error.js"
import type {
  DashboardSessionsStore,
  StoredDashboardSession,
} from "../oauth/db/dashboard-sessions-store.js"

// 256 random bits, past guessing.
const SESSION_ID_BYTES = 32

// How long a session lasts without use: 30 days where the owner ticked "Stay signed in on
// this browser", and 30 minutes anywhere else, which could be a shared computer.
const STAYING_IDLE_LIMIT_S = 30 * 24 * 60 * 60
const SHORT_IDLE_LIMIT_S = 30 * 60

// A page can send several requests at once, so a use is written down at most once a
// minute.
const USE_WRITE_INTERVAL_S = 60

// Keeps the sessions' key apart from anything else that is made from the same secrets.
const SESSIONS_KEY_SALT = "dashboard-sessions"

// As long as the SHA-256 digests it keys.
const SESSIONS_KEY_BYTES = 32

export type DashboardSession = { id: string; staysSignedIn: boolean }

export type DashboardSessions = {
  startSession: (params: { staysSignedIn: boolean }) => DashboardSession
  /** The first of these IDs whose session still counts. Writes nothing. */
  findSession: (sessionIds: ReadonlyArray<string>) => DashboardSession | undefined
  /** Finds the session as findSession does and writes the use down when it is time to.
   *  `useWasWritten` tells the caller to move the browser's end date too. */
  useSession: (
    sessionIds: ReadonlyArray<string>,
    logger: Logger,
  ) => { session: DashboardSession; useWasWritten: boolean } | undefined
  endSession: (session: DashboardSession) => void
  /** Ends the sessions of every browser, those under an earlier password included. */
  endAllSessions: () => void
}

/** How long a session counts after the last use that was written down. That is its limit
 *  without use, and one minute more, because a use within a minute of the last one isn't
 *  written down. */
export const sessionToLifetimeSeconds = ({
  staysSignedIn,
}: Pick<DashboardSession, "staysSignedIn">): number => {
  const idleLimit = staysSignedIn ? STAYING_IDLE_LIMIT_S : SHORT_IDLE_LIMIT_S
  return idleLimit + USE_WRITE_INTERVAL_S
}

const secondsSinceLastUse = ({ lastUsedAt }: StoredDashboardSession): number => {
  // Without its sign, because a clock that was ahead for a while leaves a last use in the
  // future. A small difference there signs nobody out, and a large one doesn't keep a
  // session for years.
  return Math.abs(DateTime.now().toUnixInteger() - lastUsedAt)
}

export const createDashboardSessions = ({
  store,
  authToken,
  dashboardPassword,
}: {
  store: DashboardSessionsStore
  authToken: string
  dashboardPassword: string | undefined
}): DashboardSessions => {
  // No row matches under another key, so a new token or a new password signs every browser
  // out. scrypt is slow on purpose, because an owner can have made up the password. It runs
  // once for each start and takes tens of milliseconds. JSON keeps the two secrets apart.
  const sessionsHmacKey = scryptSync(
    JSON.stringify([authToken, dashboardPassword ?? ""]),
    SESSIONS_KEY_SALT,
    SESSIONS_KEY_BYTES,
  )

  /** What a row holds in place of the ID, so a copy of the database signs nobody in. */
  const sessionIdToStorageKey = (sessionId: string): string => {
    return createHmac("sha256", sessionsHmacKey).update(sessionId).digest("hex")
  }

  const findStoredSession = (sessionIds: ReadonlyArray<string>) => {
    for (const id of sessionIds) {
      const stored = store.findSession(sessionIdToStorageKey(id))

      if (stored && secondsSinceLastUse(stored) <= sessionToLifetimeSeconds(stored)) {
        return { session: { id, staysSignedIn: stored.staysSignedIn }, stored }
      }
    }
    return undefined
  }

  /** Writes a use down and returns whether it could. A full disk must not keep the owner
   *  out of a page that only reads. */
  const writeUse = (session: DashboardSession, logger: Logger): boolean => {
    try {
      store.setLastUse(sessionIdToStorageKey(session.id), DateTime.now().toUnixInteger())
      return true
    } catch (error) {
      logger.error("dashboard_use_not_saved", describeErrorForLog(error))
      return false
    }
  }

  /** Deletes the rows past their lifetime, also those written under an earlier password.
   *  Only a sign-in does this. At the server's start, a full disk would stop the whole
   *  server for rows that open nothing. */
  const deletePastSessions = (): void => {
    const nowSeconds = DateTime.now().toUnixInteger()

    for (const staysSignedIn of [true, false]) {
      const lifetime = sessionToLifetimeSeconds({ staysSignedIn })
      // `latest` is ahead of now, because secondsSinceLastUse counts in both directions.
      store.deleteSessionsUsedOutside({
        staysSignedIn,
        earliest: nowSeconds - lifetime,
        latest: nowSeconds + lifetime,
      })
    }
  }

  return {
    startSession: ({ staysSignedIn }) => {
      deletePastSessions()
      const id = randomBytes(SESSION_ID_BYTES).toString("hex")
      store.addSession({
        storageKey: sessionIdToStorageKey(id),
        staysSignedIn,
        lastUsedAt: DateTime.now().toUnixInteger(),
      })
      return { id, staysSignedIn }
    },
    findSession: (sessionIds) => findStoredSession(sessionIds)?.session,
    useSession: (sessionIds, logger) => {
      const found = findStoredSession(sessionIds)

      if (!found) return undefined
      const { session, stored } = found
      const isTimeToWrite = secondsSinceLastUse(stored) >= USE_WRITE_INTERVAL_S
      return { session, useWasWritten: isTimeToWrite && writeUse(session, logger) }
    },
    endSession: ({ id }) => {
      store.deleteSession(sessionIdToStorageKey(id))
    },
    endAllSessions: () => {
      store.deleteAllSessions()
    },
  }
}
