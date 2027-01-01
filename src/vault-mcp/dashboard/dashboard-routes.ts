/** The owner's dashboard: what its addresses answer, and the order in which a request is
 *  checked. Every address below /dashboard shows the sign-in page until the owner is signed
 *  in, so none tells a visitor which sections are on. */

import express, { Router } from "express"
import type { Request, RequestHandler, Response } from "express"
import type { Logger } from "../../logger.js"
import { describeErrorForLog } from "../../utils/describe-error.js"
import type { ClientIpResolver } from "../http/client-ip.js"
import { forbidCachingAndRewriting } from "../http/middleware/forbid-caching-and-rewriting.js"
import { refuseOtherSitePages } from "../http/middleware/refuse-other-site-pages.js"
import { ownerPageHeaders } from "../http/middleware/security-headers.js"
import { createSignInLimiter } from "../http/middleware/sign-in-limiter.js"
import { reachedLocalServerByAnotherName } from "../http/utils/is-other-site-request.js"
import type { DashboardSessionsStore } from "../oauth/db/dashboard-sessions-store.js"
import {
  listDashboardAddresses,
  SIGN_OUT_SUB_PATH,
  type DashboardAddress,
} from "./dashboard-addresses.js"
import { createDashboardPages } from "./dashboard-pages.js"
import type { DashboardSection, SectionRequest } from "./dashboard-section.js"
import { createDashboardSessions, type DashboardSession } from "./dashboard-sessions.js"
import { createDashboardSignIn, isSignInForm } from "./dashboard-sign-in.js"
import { createSessionTransport } from "./session-transport.js"

// The largest form is the one that signs apps out. It sends the ID of every ticked
// sign-in, and 200 of them take under 10 KB. The limit on wrong passwords needs the parsed
// form, so the server reads up to this many bytes even from a request it then refuses. A
// larger form gets a 413.
const FORM_LIMIT_BYTES = 16 * 1024

/** Matches every path. With a wildcard such as "/{*path}", Express would decode the path and
 *  answer a stray "%" in it with a 500. */
const EVERY_PATH = /^/

/** Takes off `Document-Policy`, which securityHeaders sets on every response for the consent
 *  page. Chrome opens a page with that header at its top, also after Back, and a long list
 *  here has to come back where it was. */
const keepScrollPosition: RequestHandler = (_req, res, next) => {
  res.removeHeader("Document-Policy")
  next()
}

/** One request, and the address of the dashboard it came to. */
type DashboardRequest = { req: Request; res: Response; address: DashboardAddress }

export const createDashboardRoutes = ({
  sections,
  serverUrl,
  authToken,
  dashboardPassword,
  sessionsStore,
  resolveClientIp,
  logger,
}: {
  /** In the order of the header. A section that is off belongs here too (collectPageCode). */
  sections: ReadonlyArray<DashboardSection>
  serverUrl: URL
  authToken: string
  dashboardPassword: string | undefined
  sessionsStore: DashboardSessionsStore
  resolveClientIp: ClientIpResolver
  logger: Logger
}): Router => {
  // A browser sends a cookie only to the path in the letters it was set for. On https a right
  // password typed at /Dashboard would sign nobody in, so that address answers 404.
  const router = Router({ caseSensitive: true })
  const addresses = listDashboardAddresses(sections)

  if (addresses.length === 0) return router
  const routeLogger = logger.child({ component: "dashboard-routes" })
  const transport = createSessionTransport({
    serverUrl,
    cookiePaths: addresses.map(({ basePath }) => basePath),
  })
  const sessions = createDashboardSessions({ store: sessionsStore, authToken, dashboardPassword })
  const dashboardSignIn = createDashboardSignIn({
    authToken,
    dashboardPassword,
    sessions,
    transport,
  })
  const pages = createDashboardPages({ sections, serverUrl, transport })

  const createRequestLogger = (req: Request): Logger => {
    return routeLogger.child({ clientIp: resolveClientIp(req) })
  }

  /** Answers a failure, such as a write that a full disk refuses, with a page. The server's
   *  own answer to one is JSON, for programs. */
  const answerFailureWithPage = (
    address: DashboardAddress,
    handler: RequestHandler,
  ): RequestHandler => {
    return async (req, res, next) => {
      try {
        await handler(req, res, next)
      } catch (error) {
        createRequestLogger(req).error("dashboard_request_failed", {
          method: req.method,
          path: req.baseUrl + req.path,
          ...describeErrorForLog(error),
          ...(error instanceof Error ? { stack: error.stack } : {}),
        })
        if (!res.headersSent) {
          res.status(500).type("html").send(pages.renderRequestFailed(address))
        }
      }
    }
  }

  /** What stands after the `?`. Only a program asks for an address that is no URL, such as
   *  `http://x:99999/dashboard`, and then there is nothing. */
  const readQuery = (req: Request): URLSearchParams => {
    return URL.parse(req.originalUrl, serverUrl)?.searchParams ?? new URLSearchParams()
  }

  /** Answers the signed-in owner with what the section at the address shows, or with what
   *  came of a form that was sent there. */
  const answerFromSection = async (
    {
      req,
      res,
      address,
      formFields,
    }: DashboardRequest & { formFields: SectionRequest["formFields"] },
    requestLogger: Logger,
  ): Promise<void> => {
    const opened = address.findSection(req.path)

    if (!opened) {
      res.status(404).type("html").send(pages.renderNotFound(address))
      return
    }

    const { section, sectionPath, subPath } = opened
    const signOutPath = address.basePath + SIGN_OUT_SUB_PATH
    const query = readQuery(req)
    const answer = await section.answer(
      { sectionPath, signOutPath, subPath, query, formFields },
      requestLogger,
    )

    switch (answer.kind) {
      case "page": {
        const { bodyHtml } = answer
        res.type("html").send(pages.renderSection(address, { section, bodyHtml }))
        return
      }
      case "redirect":
        res.redirect(303, answer.path)
        return
      case "not_found":
        res.status(404).type("html").send(pages.renderNotFound(address))
        return
      case "invalid_form":
        res.status(400).send("Invalid form submission.")
        return
    }
  }

  const answerSignOutForm = (
    {
      res,
      address,
      action,
      session,
    }: Omit<DashboardRequest, "req"> & { action: unknown; session: DashboardSession },
    requestLogger: Logger,
  ): void => {
    switch (action) {
      case "sign_out_here":
        dashboardSignIn.signOutHere({ session, res }, requestLogger)
        res.type("html").send(pages.renderSignedOut(address, { endedEverySession: false }))
        return
      case "sign_out_everywhere":
        dashboardSignIn.signOutEverywhere(res, requestLogger)
        res.type("html").send(pages.renderSignedOut(address, { endedEverySession: true }))
        return
      default:
        res.status(400).send("Invalid form submission.")
    }
  }

  const createOpenHandler = (address: DashboardAddress): RequestHandler => {
    return async (req, res) => {
      // A sign-in form sent from here would be refused (refuseOtherSitePages), but only after
      // its password had crossed the network. That middleware's own check,
      // isOtherSiteRequest, doesn't fit here, because it also flags a click on a link in
      // Safari.
      if (reachedLocalServerByAnotherName(req.headers.host, serverUrl)) {
        res.status(403).type("html").send(pages.renderWrongAddress(address))
        return
      }
      const requestLogger = createRequestLogger(req)
      const visitor = dashboardSignIn.identifyVisitor({ req, res }, requestLogger)

      // A first visit is no error. A 401 tells that the session the browser sent has ended.
      if (visitor.status === "not_signed_in") {
        res.type("html").send(pages.renderSignIn())
        return
      }
      if (visitor.status === "session_ended") {
        res.status(401).type("html").send(pages.renderSignIn("session_ended"))
        return
      }
      if (req.path === "/" && address.firstSectionPath) {
        res.redirect(303, address.firstSectionPath)
        return
      }
      if (req.path === SIGN_OUT_SUB_PATH) {
        res.type("html").send(pages.renderSignOut(address))
        return
      }
      await answerFromSection({ req, res, address, formFields: undefined }, requestLogger)
    }
  }

  const createFormHandler = (address: DashboardAddress): RequestHandler => {
    return async (req, res) => {
      const formFields: Record<string, unknown> = req.body ?? {}
      const requestLogger = createRequestLogger(req)

      // Nothing else in a form with a password is carried out.
      if (isSignInForm(formFields)) {
        const signedIn = dashboardSignIn.signIn({ formFields, res }, requestLogger)

        if (!signedIn) {
          res.status(403).type("html").send(pages.renderSignIn("wrong_password"))
        }
        return
      }
      const visitor = dashboardSignIn.identifyVisitor({ req, res }, requestLogger)

      if (visitor.status !== "signed_in") {
        res.status(401).type("html").send(pages.renderSignIn("form_not_carried_out"))
        return
      }
      if (req.path === SIGN_OUT_SUB_PATH) {
        const { action } = formFields
        answerSignOutForm({ res, address, action, session: visitor.session }, requestLogger)
        return
      }
      await answerFromSection({ req, res, address, formFields }, requestLogger)
    }
  }

  // - One count over all addresses, so they don't add up to more tries.
  // - Each post that is not exempt is counted, and `skipSuccessfulRequests` takes the count
  //   back when the answer's status is under 400, as it is after a right password. What
  //   stays counted is a wrong password, or a form without a session.
  // - Someone without the right password gets the same answers whether it is long or short,
  //   so the answers never tell which it is.
  const wrongPasswordLimiter = createSignInLimiter({
    resolveClientIp,
    logger: routeLogger,
    logMessage: "dashboard_rate_limited",
    skip: dashboardSignIn.isExemptFromLimit,
    skipSuccessfulRequests: true,
    message: pages.renderSignIn("too_many_wrong_passwords"),
  })

  for (const address of addresses) {
    const endpoint = Router()
    endpoint.use(forbidCachingAndRewriting, ownerPageHeaders, keepScrollPosition)
    // Not limited, so the sign-in page always loads.
    endpoint.get(EVERY_PATH, answerFailureWithPage(address, createOpenHandler(address)))
    endpoint.post(
      EVERY_PATH,
      // First, so that a form from another origin costs the server no more than a look at its
      // headers.
      refuseOtherSitePages({
        serverUrl,
        resolveClientIp,
        logger: routeLogger,
        logMessage: "dashboard_origin_rejected",
      }),
      // Before the limiter, which reads the form to tell which requests it must let through.
      express.urlencoded({ extended: false, limit: FORM_LIMIT_BYTES }),
      wrongPasswordLimiter,
      answerFailureWithPage(address, createFormHandler(address)),
    )
    router.use(address.basePath, endpoint)
  }
  return router
}
