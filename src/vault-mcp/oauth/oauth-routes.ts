/** The OAuth routes: what each path runs, and in which order. */

import cors from "cors"
import express, { Router } from "express"
import type { NextFunction, Request, RequestHandler, Response } from "express"
import { ipKeyGenerator, rateLimit } from "express-rate-limit"
import type { ClientIpResolver } from "../../client-ip.js"
import { allowMethods } from "./allow-methods.js"
import { createAuthorizeHandler } from "./authorize-handler.js"
import { createConsentDecisionHandler } from "./consent-decision-handler.js"
import { createOAuthErrorHandler } from "./utils/oauth-error.js"
import { createDiscoveryDocuments, createDiscoveryRoute } from "./discovery-routes.js"
import type { OAuthProvider } from "./oauth-provider.js"
import { createRegisterHandler } from "./register-handler.js"
import { createRevokeHandler, createTokenHandler } from "./token-handlers.js"
import type { Logger } from "../../logger.js"

type OAuthRoutesOptions = {
  serverUrl: URL
  oauthProvider: OAuthProvider
  serviceDocumentationUrl: string
  /** Whether an app can sign in with a metadata document. When false, sign-ins
   *  made that way before keep working, because /token and /revoke accept them
   *  whatever this says. */
  cimdEnabled: boolean
  resolveClientIp: ClientIpResolver
  logger: Logger
}

// /register needs no sign-in, so without a cap anyone could make the server
// parse 100 KB, the parser's default, per registration.
// - The largest registration a real client has stored is under 500 bytes.
// - The cap matches the consent-request cap (MAX_PENDING_REQUEST_PARAMS_BYTES
//   in oauth-provider.ts), and what is stored has its own
//   (MAX_STORED_CLIENT_BYTES in clients/sqlite-clients-store.ts).
const REGISTRATION_BODY_LIMIT_BYTES = 8 * 1024

/** Keeps every answer of a sign-in path out of caches: it can hold an
 *  authorization code, a token, a client secret or a consent request's ID. */
const forbidCaching: RequestHandler = (_req, res, next) => {
  res.set("Cache-Control", "no-store")
  next()
}

export const createOAuthRoutes = ({
  serverUrl,
  oauthProvider,
  serviceDocumentationUrl,
  cimdEnabled,
  resolveClientIp,
  logger,
}: OAuthRoutesOptions): Router => {
  const routeLogger = logger.child({ component: "oauth-routes" })
  const router = Router()

  // 5 req/min per client IP on each flow endpoint (/authorize, /token,
  // /register, /revoke, /oauth/decide — each mounts its own limiter): a
  // complete OAuth flow touches each endpoint at most twice per minute, so
  // 5/min absorbs reconnect storms while shutting down brute force.
  const oauthRateLimitOptions = {
    windowMs: 60 * 1000,
    limit: 5,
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
      options: { statusCode: number; message: unknown },
    ) => {
      const requestPath =
        URL.parse(req.originalUrl, "http://localhost")?.pathname ?? "(unparseable path)"
      routeLogger.warn("oauth_rate_limited", {
        clientIp: resolveClientIp(req),
        path: requestPath,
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
   *  limiter runs before the body parser, so an address past its limit costs
   *  no parsing, and the error handler is the endpoint's own, so it answers
   *  for no other route. */
  const mountEndpoint = ({
    path,
    readableFromAnyOrigin,
    methods,
    limitedRequests,
    parseBody,
    handle,
  }: {
    path: string
    /** Whether a page on another origin may read the answers, so a client that
     *  runs in a browser can sign in. /mcp itself refuses such a page
     *  (originCheck in mcp-router.ts). */
    readableFromAnyOrigin: boolean
    methods: ReadonlyArray<"GET" | "POST">
    /** What the 429 says there were too many of. */
    limitedRequests: string
    parseBody: RequestHandler
    handle: RequestHandler
  }): void => {
    const endpoint = Router()
    endpoint.use(forbidCaching)
    // Ahead of allowMethods and the limiter, so a page can read their refusals
    // too. cors() also answers a preflight OPTIONS, which allowMethods would
    // refuse with a 405.
    if (readableFromAnyOrigin) endpoint.use(cors())
    endpoint.use(allowMethods(methods))
    endpoint.use(
      rateLimit({
        ...oauthRateLimitOptions,
        message: {
          error: "too_many_requests",
          error_description: `You have exceeded the rate limit for ${limitedRequests}`,
        },
      }),
    )
    endpoint.use(parseBody)
    endpoint.all("/", handle)
    endpoint.use(createOAuthErrorHandler({ resolveClientIp, logger: routeLogger }))
    router.use(path, endpoint)
  }

  mountEndpoint({
    path: "/authorize",
    // The browser opens this page itself, so no other page needs to read it.
    readableFromAnyOrigin: false,
    methods: ["GET", "POST"],
    limitedRequests: "authorization requests",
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
  // - A person reads its refusals in the browser, so it is not built with
  //   mountEndpoint, which answers with OAuth JSON.
  // - The limiter runs before the form parser, so a refused token guess needs
  //   no parsing.
  router.use("/oauth/decide", forbidCaching)
  router.post(
    "/oauth/decide",
    rateLimit(oauthRateLimitOptions),
    express.urlencoded({ extended: false }),
    createConsentDecisionHandler({
      issuer: discoveryDocuments.authorizationServer.issuer,
      oauthProvider,
      resolveClientIp,
      logger: routeLogger,
    }),
  )

  return router
}
