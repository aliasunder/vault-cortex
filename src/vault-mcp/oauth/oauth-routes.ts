/** The OAuth routes: what each path runs, and in which order. */

import cors from "cors"
import express, { Router } from "express"
import type { NextFunction, Request, RequestHandler, Response } from "express"
import { ipKeyGenerator, rateLimit } from "express-rate-limit"
import type { InstallMethod, MemberAccessByName } from "../config.js"
import type { ClientIpResolver } from "../http/client-ip.js"
import { allowMethods } from "../http/middleware/allow-methods.js"
import { forbidCachingAndRewriting } from "../http/middleware/forbid-caching-and-rewriting.js"
import { ownerPageHeaders } from "../http/middleware/security-headers.js"
import { isOtherSiteRequest } from "../http/utils/is-other-site-request.js"
import { createAuthorizeHandler } from "./authorize-handler.js"
import { createConsentDecisionHandler } from "./consent-decision-handler.js"
import { createOAuthErrorHandler } from "./middleware/oauth-error-handler.js"
import { createDiscoveryDocuments, createDiscoveryRoute } from "./discovery-routes.js"
import type { OAuthProvider } from "./oauth-provider.js"
import { renderRefusedRequestPage } from "./pages/refused-request-page.js"
import { SIGN_INS_PAGE_PATH } from "./pages/sign-ins-page.js"
import { createRegisterHandler } from "./register-handler.js"
import { createSignInsPageHandlers } from "./sign-ins-page-handlers.js"
import { createRevokeHandler, createTokenHandler } from "./token-handlers.js"
import type { Logger } from "../../logger.js"

type OAuthRoutesOptions = {
  serverUrl: URL
  oauthProvider: OAuthProvider
  serviceDocumentationUrl: string
  /** Whether a new sign-in can use a metadata document. Sign-ins already made
   *  keep working whether this is true or false, because /token and /revoke
   *  never read it. */
  cimdEnabled: boolean
  signInsPageEnabled: boolean
  installMethod: InstallMethod | undefined
  memberAccessByName: MemberAccessByName
  /** Whether the server is read-only, for what the sign-ins page says a person can do. */
  serverIsReadOnly: boolean
  resolveClientIp: ClientIpResolver
  logger: Logger
}

// /register needs no sign-in, so without a cap anyone could make the server
// parse 100 KB, the parser's default, per registration.
// - The largest registration a real client has stored is under 500 bytes.
// - The cap matches the consent-request cap (MAX_PENDING_REQUEST_BYTES in
//   sign-ins/pending-sign-ins.ts), and what is stored has its own
//   (MAX_STORED_CLIENT_BYTES in db/registrations-store.ts).
const REGISTRATION_BODY_LIMIT_BYTES = 8 * 1024

// The largest form of the sign-ins page sends the ID of every ticked sign-in, and
// 200 of them take under 10 KB. The limit on wrong tokens needs the parsed form, so
// the server reads up to this many bytes even from a request it then refuses. A
// larger form gets a 413.
const SIGN_INS_FORM_LIMIT_BYTES = 16 * 1024

// How many requests a minute one client IP may send to each sign-in endpoint.
// A complete sign-in sends at most two to any one of them, so 5 leaves room
// for a burst of reconnects and still stops token guessing.
const ENDPOINT_REQUEST_LIMIT = 5

// How many of those requests may come from pages on other sites.
// - Such a page sends its requests from the IP address of the person who has it
//   open, so the rest of the limit stays free for that person and their
//   clients.
// - The share is not 0, because a client that runs in a browser is such a page
//   too. Two covers a complete sign-in.
const OTHER_SITE_REQUEST_LIMIT = 2

export const createOAuthRoutes = ({
  serverUrl,
  oauthProvider,
  serviceDocumentationUrl,
  cimdEnabled,
  signInsPageEnabled,
  installMethod,
  memberAccessByName,
  serverIsReadOnly,
  resolveClientIp,
  logger,
}: OAuthRoutesOptions): Router => {
  const routeLogger = logger.child({ component: "oauth-routes" })
  const router = Router()

  const isFromOtherSite = (req: Request): boolean => {
    return isOtherSiteRequest({ headers: req.headers, serverUrl })
  }

  /** For the forms only the server's own pages post: the consent form and those of
   *  the sign-ins page. */
  const refuseOtherSitePages: RequestHandler = (req, res, next) => {
    if (!isFromOtherSite(req)) {
      next()
      return
    }
    routeLogger.warn("oauth_origin_rejected", {
      clientIp: resolveClientIp(req),
      origin: req.headers.origin,
    })
    res.status(403).send("This form can only be sent from this server's own page.")
  }

  const oauthRateLimitOptions = {
    windowMs: 60 * 1000,
    limit: ENDPOINT_REQUEST_LIMIT,
    standardHeaders: true,
    legacyHeaders: false,
    // The key is the client IP from resolveClientIp:
    // - With a header from a CDN or proxy trusted (TRUST_CDN_CLIENT_IP_HEADER,
    //   or TRUST_FORWARDED_HOPS above 0), it is the resolved visitor. Behind
    //   API Gateway, which sends no X-Forwarded-For, the library default
    //   (req.ip) would put every client in one bucket, the gateway's address.
    // - Otherwise it is req.ip, set by the server's trust-proxy hop count.
    // - ipKeyGenerator keys an IPv6 address by its /56, as the library
    //   default does. One host often holds a /64 and could otherwise rotate
    //   through its addresses for a fresh budget on every request.
    keyGenerator: (req: Request) => ipKeyGenerator(resolveClientIp(req)),
    // The default handler sends the 429 silently — log the offender, then
    // send each limiter's own message unchanged. The query string is
    // stripped from the logged path (authorize carries client_id/state).
    handler: (
      req: Request,
      res: Response,
      _next: NextFunction,
      options: { statusCode: number; message: unknown; limit: unknown },
    ) => {
      const requestPath =
        URL.parse(req.originalUrl, "http://localhost")?.pathname ?? "(unparseable path)"
      routeLogger.warn("oauth_rate_limited", {
        clientIp: resolveClientIp(req),
        path: requestPath,
        // Tells the share of other sites' pages from the endpoint's own limit.
        limit: options.limit,
      })
      res.status(options.statusCode).send(options.message)
    },
  }

  const discoveryDocuments = createDiscoveryDocuments({
    serverUrl,
    serviceDocumentationUrl,
    cimdEnabled,
  })
  router.use(
    "/.well-known/oauth-authorization-server",
    createDiscoveryRoute(discoveryDocuments.authorizationServer),
  )
  router.use(
    "/.well-known/oauth-protected-resource/mcp",
    createDiscoveryRoute(discoveryDocuments.mcpResource),
  )
  router.use(
    "/.well-known/oauth-protected-resource",
    createDiscoveryRoute(discoveryDocuments.rootResource),
  )

  /** Mounts one sign-in endpoint. The order is part of its protection: the
   *  limiters run before the body parser, so a request past either limit costs
   *  no parsing, and the error handler is the endpoint's own, so it answers
   *  for no other route. */
  const mountEndpoint = ({
    path,
    readableFromAnyOrigin,
    methods,
    limitedRequests,
    renderRefusalPage,
    parseBody,
    handle,
  }: {
    path: string
    /** Whether a page on another origin may read the answers, so a client that
     *  runs in a browser can sign in. /mcp itself refuses such a page
     *  (originCheck in mcp-routes.ts). */
    readableFromAnyOrigin: boolean
    methods: ReadonlyArray<"GET" | "POST">
    /** What the 429 says there were too many of. */
    limitedRequests: string
    /** The page a browser gets when `handle` refuses a request with an OAuthError. A
     *  405 or a 429 comes earlier, as JSON. Left out where only apps send requests. */
    renderRefusalPage?: (reason: string) => string
    parseBody: RequestHandler
    handle: RequestHandler
  }): void => {
    const endpointRateLimitOptions = {
      ...oauthRateLimitOptions,
      message: {
        error: "too_many_requests",
        error_description: `You have exceeded the rate limit for ${limitedRequests}`,
      },
    }
    const otherSiteLimiter = rateLimit({
      ...endpointRateLimitOptions,
      limit: OTHER_SITE_REQUEST_LIMIT,
      skip: (req: Request) => !isFromOtherSite(req),
    })
    const endpointLimiter = rateLimit(endpointRateLimitOptions)

    const endpoint = Router()

    // Every answer of a sign-in path can hold an authorization code, a token,
    // a client secret or a consent request's ID, so none is cached.
    endpoint.use(forbidCachingAndRewriting)

    // Ahead of allowMethods and the limiters, so a page can read their refusals
    // too. cors() also answers a preflight OPTIONS, which allowMethods would
    // refuse with a 405.
    if (readableFromAnyOrigin) endpoint.use(cors())
    endpoint.use(allowMethods(methods))

    // Ahead of the endpoint's own limiter. Each keeps its own count, so a
    // request refused here is not counted there, and one let through counts in
    // both and carries the RateLimit headers of the second.
    endpoint.use(otherSiteLimiter)
    endpoint.use(endpointLimiter)
    endpoint.use(parseBody)
    endpoint.all("/", handle)
    endpoint.use(
      createOAuthErrorHandler({ renderRefusalPage, resolveClientIp, logger: routeLogger }),
    )
    router.use(path, endpoint)
  }

  mountEndpoint({
    path: "/authorize",
    // The browser opens this page itself, so no other page needs to read it.
    readableFromAnyOrigin: false,
    methods: ["GET", "POST"],
    limitedRequests: "authorization requests",
    renderRefusalPage: renderRefusedRequestPage,
    parseBody: express.urlencoded({ extended: false }),
    handle: createAuthorizeHandler({
      serverUrl,
      cimdEnabled,
      oauthProvider,
      resolveClientIp,
      logger: routeLogger,
    }),
  })
  mountEndpoint({
    path: "/token",
    readableFromAnyOrigin: true,
    methods: ["POST"],
    limitedRequests: "token requests",
    parseBody: express.urlencoded({ extended: false }),
    handle: createTokenHandler(oauthProvider),
  })
  mountEndpoint({
    path: "/register",
    readableFromAnyOrigin: true,
    methods: ["POST"],
    limitedRequests: "client registration requests",
    parseBody: express.json({ limit: REGISTRATION_BODY_LIMIT_BYTES }),
    handle: createRegisterHandler(oauthProvider),
  })
  mountEndpoint({
    path: "/revoke",
    readableFromAnyOrigin: true,
    methods: ["POST"],
    limitedRequests: "token revocation requests",
    parseBody: express.urlencoded({ extended: false }),
    handle: createRevokeHandler(oauthProvider),
  })

  // The consent form posts here without a sign-in, because the form itself
  // carries the token that approves the request.
  // - Only the server's own page posts here, so it is not built with mountEndpoint,
  //   which lets other sites' pages send a few requests and answers a 429 with
  //   OAuth JSON.
  // - The limiter runs before the form parser, so a refused token guess needs
  //   no parsing.
  // - Another site's page never posts this form, so its request is refused
  //   before it counts toward the limit.
  router.use("/oauth/decide", forbidCachingAndRewriting)
  router.post(
    "/oauth/decide",
    refuseOtherSitePages,
    rateLimit(oauthRateLimitOptions),
    express.urlencoded({ extended: false }),
    createConsentDecisionHandler({
      issuer: discoveryDocuments.authorizationServer.issuer,
      oauthProvider,
      resolveClientIp,
      logger: routeLogger,
    }),
  )

  const mountSignInsPage = (): void => {
    const signInsPage = createSignInsPageHandlers({
      serverUrl,
      installMethod,
      memberAccessByName,
      serverIsReadOnly,
      oauthProvider,
      resolveClientIp,
      logger: routeLogger,
    })

    // - Each post that is not exempt is counted, and the count is taken back when the
    //   answer is a success. What stays counted is a wrong token, or the ID of a page
    //   that is not open.
    // - Someone without the right token gets the same answers whether the server's
    //   token is long or short, so the answers never tell which it is.
    const wrongTokenLimiter = rateLimit({
      ...oauthRateLimitOptions,
      skip: signInsPage.isExemptFromWrongTokenLimit,
      skipSuccessfulRequests: true,
      message: signInsPage.tooManyWrongTokensPage,
    })

    router.use(SIGN_INS_PAGE_PATH, forbidCachingAndRewriting, ownerPageHeaders)
    // Not limited, so the token field always loads.
    router.get(SIGN_INS_PAGE_PATH, signInsPage.showTokenForm)
    router.post(
      SIGN_INS_PAGE_PATH,
      refuseOtherSitePages,
      // Before the limiter, which reads the form to tell which requests it must let
      // through.
      express.urlencoded({ extended: false, limit: SIGN_INS_FORM_LIMIT_BYTES }),
      wrongTokenLimiter,
      signInsPage.answerForm,
    )
  }

  if (signInsPageEnabled) mountSignInsPage()

  return router
}
