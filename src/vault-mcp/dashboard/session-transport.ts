/** How a browser keeps its dashboard session and sends it back. PUBLIC_URL decides between
 *  two ways, and no other code asks which one it is:
 *  - On https, a cookie. No script on a page can read it, and every page works without
 *    scripts.
 *  - On http://localhost, the browser's storage for that one port, and a header that the
 *    pages' script sends. A cookie there would reach every other port, so a page of any
 *    other program on the computer could collect it. */

import type { Request, Response } from "express"
import { escapeHtml } from "../../utils/escape-html.js"
import { headerAsString } from "../http/utils/header-as-string.js"
import { readCookieValues } from "../http/utils/read-cookie-values.js"
import { sessionToLifetimeSeconds, type DashboardSession } from "./dashboard-sessions.js"
import { COOKIE_SESSION_SCRIPT, SIGNED_IN_MARK } from "./utils/cookie-session-script.js"
import { renderNotKeptNotice } from "./utils/not-kept-notice.js"
import { SESSION_HEADER, STORAGE_SESSION_SCRIPT } from "./utils/storage-session-script.js"

const COOKIE_NAME = "vault_cortex_dashboard"

export type SessionTransport = {
  /** The session IDs a request carries. Another site on the same host can add one, so several
   *  can come, and at most one of them counts. */
  readSessionIds: (req: Request) => string[]
  /** Answers a right password: hands the new session to the browser, which then opens the
   *  address it asked for. The answer itself shows no page. Safari sends a form again when
   *  the page it led to is reloaded, and this one holds the password. */
  answerSignIn: (params: { res: Response; session: DashboardSession }) => void
  /** Moves the end date the browser keeps for a session that is in use. */
  extendSession: (res: Response, session: DashboardSession) => void
  /** Makes the browser forget its session. */
  clearSession: (res: Response) => void
  /** Browser code that every page of the dashboard needs for this. */
  pageScripts: ReadonlyArray<string>
  /** What the sign-in page says to a browser that can keep no session. */
  signInNoticesHtml: string
}

const createCookieTransport = ({
  serverUrl,
  cookiePaths,
}: {
  serverUrl: URL
  cookiePaths: ReadonlyArray<string>
}): SessionTransport => {
  // A browser sends a cookie to every port of a host, so two servers on one host need two
  // names.
  const cookieName = serverUrl.port ? `${COOKIE_NAME}_${serverUrl.port}` : COOKIE_NAME

  // Lax and not strict, so that a link to the dashboard in a chat or a mail opens it.
  const attributes = { secure: true, httpOnly: true, sameSite: "lax" } as const

  /** One line for each path, so that the addresses share one session and signing out at one
   *  of them signs out at all. */
  const sendCookies = (res: Response, session: DashboardSession): void => {
    const endDate = session.staysSignedIn
      ? { maxAge: sessionToLifetimeSeconds(session) * 1000 }
      : {}

    for (const path of cookiePaths) {
      res.cookie(cookieName, session.id, { ...attributes, ...endDate, path })
    }
  }

  return {
    readSessionIds: (req) => readCookieValues(req.headers.cookie, cookieName),
    answerSignIn: ({ res, session }) => {
      sendCookies(res, session)
      // Only what stands after the `#`, so the browser opens the address it posted to again.
      // Such an answer can lead to no other server.
      res.redirect(303, `#${SIGNED_IN_MARK}`)
    },
    extendSession: (res, session) => {
      // Without a ticked box the cookie has no end date, and goes with the browser.
      if (session.staysSignedIn) sendCookies(res, session)
    },
    clearSession: (res) => {
      // An answer can hold the cookie with a new end date already (extendSession). The browser
      // goes by the last one for each path.
      for (const path of cookiePaths) {
        res.clearCookie(cookieName, { ...attributes, path })
      }
    },
    pageScripts: [COOKIE_SESSION_SCRIPT],
    signInNoticesHtml: renderNotKeptNotice(
      `The password was right, but this browser didn't keep your sign-in. Allow cookies for this address, or open the dashboard at ${escapeHtml(serverUrl.origin)}. Then sign in again.`,
    ),
  }
}

const createStorageTransport = (): SessionTransport => {
  return {
    readSessionIds: (req) => {
      const sessionId = headerAsString(req.headers[SESSION_HEADER.toLowerCase()])
      return sessionId ? [sessionId] : []
    },
    // The pages' script keeps the ID and opens the address again by itself.
    answerSignIn: ({ res, session }) => {
      res.status(204).set(SESSION_HEADER, session.id).end()
    },
    // The browser's storage has no end date.
    extendSession: () => undefined,
    clearSession: (res) => {
      res.set(SESSION_HEADER, "")
    },
    pageScripts: [STORAGE_SESSION_SCRIPT],
    signInNoticesHtml: `<noscript><div class="error">The dashboard needs JavaScript at this address. Turn it on in your browser, then reload this page.</div></noscript>${renderNotKeptNotice("This browser blocks site data at this address, so it can't keep your sign-in. Allow it in the browser's settings, then reload this page.")}`,
  }
}

export const createSessionTransport = ({
  serverUrl,
  cookiePaths,
}: {
  serverUrl: URL
  /** The addresses the dashboard answers at, each with everything below it. */
  cookiePaths: ReadonlyArray<string>
}): SessionTransport => {
  // parsePublicUrl accepts http only for localhost.
  return serverUrl.protocol === "https:"
    ? createCookieTransport({ serverUrl, cookiePaths })
    : createStorageTransport()
}
