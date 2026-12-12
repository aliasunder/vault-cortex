/** The OAuth routes: what each path runs, in which order, and the consent
 *  decision. */

import cors from "cors"
import express, { Router } from "express"
import type { NextFunction, Request, RequestHandler, Response } from "express"
import { ipKeyGenerator, rateLimit } from "express-rate-limit"
import { removeTypedTokenWhitespace } from "../../auth.js"
import type { ClientIpResolver } from "../../client-ip.js"
import { allowMethods } from "./allow-methods.js"
import { createAuthorizeHandler } from "./authorize-endpoint.js"
import { renderAccessDeniedPage, renderConsentPage } from "./consent-page.js"
import { createOAuthErrorHandler } from "./oauth-error.js"
import { createDiscoveryDocuments, createDocumentRoute } from "./oauth-metadata.js"
import type { OAuthProvider } from "./oauth-provider.js"
import { createRegisterHandler } from "./register-endpoint.js"
import { createRevokeHandler, createTokenHandler } from "./token-endpoints.js"
import type { Logger } from "../../logger.js"

type OAuthRoutesOptions = {
  serverUrl: URL
  oauthProvider: OAuthProvider
  serviceDocumentationUrl: string
  resolveClientIp: ClientIpResolver
  logger: Logger
}

// The largest registration a real client has stored is under 500 bytes. The
// cap matches the consent-request cap (MAX_PENDING_REQUEST_PARAMS_BYTES), and
// what is stored has its own (MAX_STORED_CLIENT_BYTES in oauth-provider.ts).
// /register needs no sign-in, so without a cap anyone could make the server
// parse 100 KB, the parser's default, per registration.
const REGISTRATION_BODY_LIMIT_BYTES = 8 * 1024

/** Keeps every answer of a sign-in path out of caches: it can hold an
 *  authorization code, a token, a client secret or a consent request's ID. */
const forbidCaching: RequestHandler = (_req, res, next) => {
  res.set("Cache-Control", "no-store")
  next()
}

/** Refuses a public address that is not https, because sign-ins and tokens
 *  would cross the network unencrypted. localhost and 127.0.0.1 are exempt:
 *  their requests stay on this machine. */
const assertHttpsAddress = (serverUrl: URL): void => {
  if (serverUrl.protocol === "https:") return
  if (serverUrl.hostname === "localhost" || serverUrl.hostname === "127.0.0.1") return
  throw new Error("Issuer URL must be HTTPS")
}

export const createOAuthRoutes = ({
  serverUrl,
  oauthProvider,
  serviceDocumentationUrl,
  resolveClientIp,
  logger,
}: OAuthRoutesOptions): Router => {
  assertHttpsAddress(serverUrl)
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

  const documents = createDiscoveryDocuments({ serverUrl, serviceDocumentationUrl })
  router.use(
    "/.well-known/oauth-authorization-server",
    createDocumentRoute(documents.authorizationServer),
  )
  router.use(
    "/.well-known/oauth-protected-resource/mcp",
    createDocumentRoute(documents.mcpResource),
  )
  router.use("/.well-known/oauth-protected-resource", createDocumentRoute(documents.rootResource))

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
    handle: createAuthorizeHandler({ oauthProvider, resolveClientIp, logger: routeLogger }),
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

  // Consent form submission (unauthenticated — part of authorize flow).
  // - A person reads its refusals in the browser, so it is not built with
  //   mountEndpoint, which answers with OAuth JSON.
  // - The limiter runs before the form parser, so a refused token guess needs
  //   no parsing.
  router.use("/oauth/decide", forbidCaching)
  router.post(
    "/oauth/decide",
    rateLimit(oauthRateLimitOptions),
    express.urlencoded({ extended: false }),
    (req: Request, res: Response) => {
      const formFields: Record<string, unknown> = req.body ?? {}
      const { request_id: requestId, token, action } = formFields

      /** The form submits all three fields for either action; only approval checks the token. */
      const hasStringFields =
        typeof requestId === "string" && typeof token === "string" && typeof action === "string"

      if (!hasStringFields) {
        res.status(400).send("Invalid form submission.")
        return
      }

      const clientIp = resolveClientIp(req)
      const pendingRequest = oauthProvider.getPendingRequest(
        requestId,
        routeLogger.child({ clientIp, requestId }),
      )

      if (!pendingRequest) {
        routeLogger.warn("oauth_consent_expired", {
          clientIp,
          requestId,
        })
        res.status(400).send("Authorization request expired or invalid.")
        return
      }

      const clientId = pendingRequest.client.client_id
      const consentLogger = routeLogger.child({
        clientIp,
        requestId,
        clientId,
      })

      // Any action but an explicit Approve denies, so an unexpected form
      // value can never grant access.
      // A denial needs no token, so it is answered on the server: a redirect
      // to the client's registered address would let a page that submits
      // this form send a visitor from this server's domain to any site.
      if (action !== "approve") {
        consentLogger.info("oauth_consent_denied_by_user")
        oauthProvider.denyRequest(requestId)
        res.type("html").send(renderAccessDeniedPage())
        return
      }

      // Removing all whitespace lets a token copied from a wrapped terminal
      // line match, and never makes a wrong one match: no documented
      // MCP_AUTH_TOKEN and no accepted member secret contains whitespace.
      const submittedToken = removeTypedTokenWhitespace(token)
      const outcome = oauthProvider.approveRequest({ requestId, submittedToken }, consentLogger)

      if (outcome.status === "wrong_token") {
        consentLogger.warn("oauth_consent_bad_token")
        res.type("html").send(
          renderConsentPage({
            clientName: pendingRequest.client.client_name,
            clientId,
            redirectUri: pendingRequest.params.redirectUri,
            requestId,
            error: "Invalid token. Please try again.",
          }),
        )
        return
      }

      const redirectUrl = new URL(pendingRequest.params.redirectUri)
      redirectUrl.searchParams.set("code", outcome.code)

      if (pendingRequest.params.state) {
        redirectUrl.searchParams.set("state", pendingRequest.params.state)
      }
      res.redirect(redirectUrl.toString())
    },
  )

  return router
}
