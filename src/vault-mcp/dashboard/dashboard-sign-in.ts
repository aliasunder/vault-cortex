/** Tells whether a request comes from the signed-in owner, and signs the owner in and out. */

import type { Request, Response } from "express"
import { removeTypedTokenWhitespace, safeEqual } from "../../auth.js"
import type { Logger } from "../../logger.js"
import { isGuessableToken } from "../config.js"
import type { DashboardSession, DashboardSessions } from "./dashboard-sessions.js"
import type { SessionTransport } from "./session-transport.js"

type Visitor =
  | { status: "signed_in"; session: DashboardSession }
  /** The browser sent a session that no longer counts. */
  | { status: "session_ended" }
  | { status: "not_signed_in" }

/** What a form of the dashboard sent. */
type FormFields = Readonly<Record<string, unknown>>

export type DashboardSignIn = {
  /** Tells who sent a request, and writes down that their session was used. The answer then
   *  carries the session's new end date, or makes the browser forget an ended one. */
  identifyVisitor: (params: { req: Request; res: Response }, requestLogger: Logger) => Visitor
  /** Signs the browser in when the form's password is right, and returns whether it was.
   *  The answer is sent then. */
  signIn: (
    params: { formFields: FormFields; askedAddress: string; res: Response },
    requestLogger: Logger,
  ) => boolean
  signOutHere: (params: { session: DashboardSession; res: Response }, requestLogger: Logger) => void
  signOutEverywhere: (res: Response, requestLogger: Logger) => void
  /** Decides only what the limit on wrong passwords (dashboard-routes.ts) applies to.
   *  identifyVisitor and signIn check the request again themselves. */
  isExemptFromLimit: (req: Request) => boolean
}

/** Only the sign-in page's form has a password. */
export const isSignInForm = (formFields: FormFields): boolean => {
  return formFields.password !== undefined
}

export const createDashboardSignIn = ({
  authToken,
  dashboardPassword,
  sessions,
  transport,
}: {
  authToken: string
  dashboardPassword: string | undefined
  sessions: DashboardSessions
  transport: SessionTransport
}): DashboardSignIn => {
  // A dashboard password takes the token's place, so a program that holds the token alone
  // stays out. parseDashboardPassword refuses one with whitespace, which isRightPassword
  // removes from what was typed.
  const ownerPassword = dashboardPassword ?? authToken
  const passwordIsGuessable = isGuessableToken(ownerPassword)

  const isRightPassword = (typedPassword: unknown): boolean => {
    if (typeof typedPassword !== "string") return false
    return safeEqual(removeTypedTokenWhitespace(typedPassword), ownerPassword)
  }

  const identifyVisitor: DashboardSignIn["identifyVisitor"] = ({ req, res }, requestLogger) => {
    const sessionIds = transport.readSessionIds(req)

    if (sessionIds.length === 0) return { status: "not_signed_in" }
    const use = sessions.useSession(sessionIds, requestLogger)

    if (!use) {
      transport.clearSession(res)
      return { status: "session_ended" }
    }
    if (use.useWasWritten) transport.extendSession(res, use.session)
    return { status: "signed_in", session: use.session }
  }

  const signIn: DashboardSignIn["signIn"] = ({ formFields, askedAddress, res }, requestLogger) => {
    if (!isRightPassword(formFields.password)) {
      requestLogger.warn("dashboard_bad_password")
      return false
    }
    const staysSignedIn = formFields.stay_signed_in === "yes"
    const session = sessions.startSession({ staysSignedIn })
    transport.answerSignIn({ res, session, askedAddress })
    requestLogger.info("dashboard_signed_in", { staysSignedIn })
    return true
  }

  /** - A signed-in browser and a right password too long to guess are exempt. A limit that
   *    refused them would let anyone at the owner's address keep the owner from signing a
   *    stolen device out.
   *  - A right token short enough to guess is not exempt, because the limit is what keeps it
   *    from being guessed.
   *  - Nor is a wrong password from a signed-in browser, which could be somebody else's by
   *    now. */
  const isExemptFromLimit = (req: Request): boolean => {
    const formFields: FormFields = req.body ?? {}

    if (!isSignInForm(formFields)) {
      return sessions.findSession(transport.readSessionIds(req)) !== undefined
    }
    // Compared first, so the time an answer takes doesn't show whether the password is
    // short.
    const passwordIsRight = isRightPassword(formFields.password)
    return passwordIsRight && !passwordIsGuessable
  }

  return {
    identifyVisitor,
    signIn,
    signOutHere: ({ session, res }, requestLogger) => {
      sessions.endSession(session)
      transport.clearSession(res)
      requestLogger.info("dashboard_signed_out")
    },
    signOutEverywhere: (res, requestLogger) => {
      sessions.endAllSessions()
      transport.clearSession(res)
      requestLogger.info("dashboard_signed_out_everywhere")
    },
    isExemptFromLimit,
  }
}
