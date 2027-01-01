import type Database from "better-sqlite3"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { recordingLogger, type LogCall } from "../../../__tests__/helpers/recording-logger.js"
import { logger } from "../../../logger.js"
import { createDashboardSessionsStore } from "../../oauth/db/dashboard-sessions-store.js"
import { createOAuthDatabase } from "../../oauth/db/oauth-database.js"
import { createDashboardSessions } from "../dashboard-sessions.js"

// Built on the documented local-dev placeholder (.gitleaks.toml allowlist).
const AUTH_TOKEN = "local-dev-token".padEnd(32, "-")
const PASSWORD = "dashboard".repeat(4)
const SIGNED_IN_AT = Date.parse("2026-03-01T09:00:00Z")

const SECOND_MS = 1000
const MINUTE_MS = 60 * SECOND_MS
const DAY_MS = 24 * 60 * MINUTE_MS

beforeEach(() => {
  vi.useFakeTimers({ toFake: ["Date"] })
  vi.setSystemTime(SIGNED_IN_AT)
})
afterEach(() => {
  vi.useRealTimers()
})

/** Starts the sessions of a server on the given database, as each start of it does. */
const startSessions = ({
  db = createOAuthDatabase(":memory:", logger),
  authToken = AUTH_TOKEN,
  dashboardPassword = PASSWORD,
}: {
  db?: Database.Database
  authToken?: string
  dashboardPassword?: string
} = {}) => {
  const sessions = createDashboardSessions({
    store: createDashboardSessionsStore(db),
    authToken,
    dashboardPassword,
  })
  const readRows = () => db.prepare("SELECT * FROM dashboard_sessions").all()
  return { db, sessions, readRows }
}

describe("how long a session lasts", () => {
  it.each([
    { label: "ticked, 30 days", staysSignedIn: true, limitMs: 30 * DAY_MS, tooLateMs: 31 * DAY_MS },
    {
      label: "not ticked, 30 minutes",
      staysSignedIn: false,
      limitMs: 30 * MINUTE_MS,
      tooLateMs: 32 * MINUTE_MS,
    },
  ])("$label after the last use", ({ staysSignedIn, limitMs, tooLateMs }) => {
    const { sessions } = startSessions()
    const session = sessions.startSession({ staysSignedIn })

    vi.setSystemTime(SIGNED_IN_AT + limitMs)
    const atTheLimit = sessions.findSession([session.id])
    vi.setSystemTime(SIGNED_IN_AT + tooLateMs)
    const tooLate = sessions.findSession([session.id])

    expect({ atTheLimit, tooLate }).toEqual({ atTheLimit: session, tooLate: undefined })
  })

  it.each([
    { label: "ticked", staysSignedIn: true, limitMs: 30 * DAY_MS },
    { label: "not ticked", staysSignedIn: false, limitMs: 30 * MINUTE_MS },
  ])("starts again with each use, $label", ({ staysSignedIn, limitMs }) => {
    const { sessions } = startSessions()
    const session = sessions.startSession({ staysSignedIn })
    const lateUse = SIGNED_IN_AT + limitMs - MINUTE_MS

    vi.setSystemTime(lateUse)
    const firstUse = sessions.useSession([session.id], logger)
    vi.setSystemTime(lateUse + limitMs)
    const secondUse = sessions.useSession([session.id], logger)

    const use = { session, useWasWritten: true }
    expect([firstUse, secondUse]).toEqual([use, use])
  })

  // The use that came 59 seconds after the sign-in is not in the database.
  it("counts from a use that came too soon to be written down", () => {
    const { sessions } = startSessions()
    const session = sessions.startSession({ staysSignedIn: false })
    const lastUse = SIGNED_IN_AT + 59 * SECOND_MS

    vi.setSystemTime(lastUse)
    const use = sessions.useSession([session.id], logger)
    vi.setSystemTime(lastUse + 30 * MINUTE_MS)

    expect(use).toEqual({ session, useWasWritten: false })
    expect(sessions.findSession([session.id])).toEqual(session)
  })

  it("writes a use down once a minute", () => {
    const { sessions, readRows } = startSessions()
    const session = sessions.startSession({ staysSignedIn: true })

    const writtenAfterSeconds = [59, 60, 61, 119, 120].map((seconds) => {
      vi.setSystemTime(SIGNED_IN_AT + seconds * SECOND_MS)
      return sessions.useSession([session.id], logger)?.useWasWritten
    })

    expect(writtenAfterSeconds).toEqual([false, true, false, false, true])
    expect(readRows()).toEqual([
      {
        session_key: expect.stringMatching(/^[0-9a-f]{64}$/),
        stays_signed_in: 1,
        last_used_at: SIGNED_IN_AT / SECOND_MS + 120,
      },
    ])
  })

  it.each([
    { label: "keeps a last use ten seconds ahead", aheadMs: 10 * SECOND_MS, isKept: true },
    { label: "keeps a last use ten minutes ahead", aheadMs: 10 * MINUTE_MS, isKept: true },
    { label: "drops a last use a year ahead", aheadMs: 365 * DAY_MS, isKept: false },
  ])("$label of a clock that was put back", ({ aheadMs, isKept }) => {
    const { sessions } = startSessions()
    const session = sessions.startSession({ staysSignedIn: true })

    vi.setSystemTime(SIGNED_IN_AT - aheadMs)

    expect(sessions.findSession([session.id])).toEqual(isKept ? session : undefined)
  })
})

describe("what ends a session", () => {
  it("signing one browser out keeps the other", () => {
    const { sessions } = startSessions()
    const phone = sessions.startSession({ staysSignedIn: true })
    const laptop = sessions.startSession({ staysSignedIn: true })

    sessions.endSession(phone)

    expect([phone, laptop].map(({ id }) => sessions.findSession([id]))).toEqual([undefined, laptop])
  })

  it("signing every browser out ends those under an earlier password too", () => {
    const earlier = startSessions({ dashboardPassword: "earlier".repeat(5) })
    const earlierSession = earlier.sessions.startSession({ staysSignedIn: true })
    const now = startSessions({ db: earlier.db })
    const session = now.sessions.startSession({ staysSignedIn: true })

    now.sessions.endAllSessions()

    expect(now.sessions.findSession([session.id])).toBeUndefined()
    expect(earlier.sessions.findSession([earlierSession.id])).toBeUndefined()
  })

  it("a use that is written down in the same moment brings no session back", () => {
    const { db, sessions, readRows } = startSessions()
    const session = sessions.startSession({ staysSignedIn: true })
    const store = createDashboardSessionsStore(db)
    vi.setSystemTime(SIGNED_IN_AT + 2 * MINUTE_MS)
    // The other server of a rollout ends the session after this one has read its row.
    const racingSessions = createDashboardSessions({
      store: {
        ...store,
        setLastUse: (storageKey, lastUsedAt) => {
          store.deleteAllSessions()
          store.setLastUse(storageKey, lastUsedAt)
        },
      },
      authToken: AUTH_TOKEN,
      dashboardPassword: PASSWORD,
    })

    const use = racingSessions.useSession([session.id], logger)

    expect(use).toEqual({ session, useWasWritten: true })
    expect(readRows()).toEqual([])
    expect(sessions.findSession([session.id])).toBeUndefined()
  })

  it.each([
    { label: "another token", settings: { authToken: "another-dev-token".padEnd(32, "-") } },
    { label: "another dashboard password", settings: { dashboardPassword: "other".repeat(8) } },
  ])("a start with $label knows no session, and the earlier value brings it back", (testCase) => {
    const before = startSessions()
    const session = before.sessions.startSession({ staysSignedIn: true })

    const changed = startSessions({ db: before.db, ...testCase.settings })
    const restored = startSessions({ db: before.db })

    expect(changed.sessions.findSession([session.id])).toBeUndefined()
    expect(restored.sessions.findSession([session.id])).toEqual(session)
  })

  it("a start without the dashboard password knows no session", () => {
    const before = startSessions()
    const session = before.sessions.startSession({ staysSignedIn: true })

    const changed = createDashboardSessions({
      store: createDashboardSessionsStore(before.db),
      authToken: AUTH_TOKEN,
      dashboardPassword: undefined,
    })

    expect(changed.findSession([session.id])).toBeUndefined()
  })

  it("a sign-in removes the rows past their limit, and no other", () => {
    const { db, sessions, readRows } = startSessions()
    sessions.startSession({ staysSignedIn: false })
    const stayingSession = sessions.startSession({ staysSignedIn: true })
    const inAYear = SIGNED_IN_AT + 365 * DAY_MS
    vi.setSystemTime(inAYear)
    createDashboardSessionsStore(db).addSession({
      storageKey: "written while the clock was a year ahead",
      staysSignedIn: true,
      lastUsedAt: inAYear / SECOND_MS,
    })
    vi.setSystemTime(SIGNED_IN_AT + DAY_MS)
    expect(readRows()).toHaveLength(3)

    sessions.endSession(sessions.startSession({ staysSignedIn: true }))

    expect(readRows()).toEqual([
      {
        session_key: expect.stringMatching(/^[0-9a-f]{64}$/),
        stays_signed_in: 1,
        last_used_at: SIGNED_IN_AT / SECOND_MS,
      },
    ])
    expect(sessions.findSession([stayingSession.id])).toEqual(stayingSession)
  })
})

describe("the sessions' IDs", () => {
  it("are found behind a false one that was sent first", () => {
    const { sessions } = startSessions()
    const session = sessions.startSession({ staysSignedIn: true })

    expect(sessions.findSession(["false", session.id])).toEqual(session)
    expect(sessions.findSession(["false", ""])).toBeUndefined()
  })

  it("are 256 random bits, and none is in the database", () => {
    const { sessions, readRows } = startSessions()

    const sessionIds = [true, false].map((staysSignedIn) => {
      return sessions.startSession({ staysSignedIn }).id
    })

    expect(sessionIds).toEqual([
      expect.stringMatching(/^[0-9a-f]{64}$/),
      expect.stringMatching(/^[0-9a-f]{64}$/),
    ])
    expect(new Set(sessionIds).size).toBe(2)
    const storedText = JSON.stringify(readRows())
    expect(readRows()).toHaveLength(2)
    expect(sessionIds.filter((id) => storedText.includes(id))).toEqual([])
  })
})

describe("a full disk", () => {
  it("does not stop the server's start, with a row past its limit in the database", () => {
    const { db, sessions, readRows } = startSessions()
    sessions.startSession({ staysSignedIn: false })
    db.exec(`
      CREATE TRIGGER disk_is_full BEFORE DELETE ON dashboard_sessions
      BEGIN SELECT RAISE(FAIL, 'database or disk is full'); END
    `)
    vi.setSystemTime(SIGNED_IN_AT + DAY_MS)

    startSessions({ db })

    expect(readRows()).toHaveLength(1)
  })

  it("keeps a signed-in browser signed in, with a line in the log", () => {
    const logs: LogCall[] = []
    const { db, sessions } = startSessions()
    const session = sessions.startSession({ staysSignedIn: true })
    db.exec(`
      CREATE TRIGGER disk_is_full BEFORE UPDATE ON dashboard_sessions
      BEGIN SELECT RAISE(FAIL, 'database or disk is full'); END
    `)
    vi.setSystemTime(SIGNED_IN_AT + 2 * MINUTE_MS)

    const use = sessions.useSession([session.id], recordingLogger(logs))

    expect(use).toEqual({ session, useWasWritten: false })
    expect(logs).toEqual([
      {
        level: "error",
        message: "dashboard_use_not_saved",
        data: { error: "[SqliteError]: database or disk is full" },
      },
    ])
  })
})
