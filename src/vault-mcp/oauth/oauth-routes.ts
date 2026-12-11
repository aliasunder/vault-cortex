/** The OAuth routes: what each path runs, in which order, and the consent
 *  decision. */

import cors from "cors"
import express, { Router } from "express"
import type { NextFunction, Request, RequestHandler, Response } from "express"
import { ipKeyGenerator, rateLimit } from "express-rate-limit"
import { removeTypedTokenWhitespace, safeEqual } from "../../auth.js"
import type { ClientIpResolver } from "../../client-ip.js"
import { allowMethods } from "./allow-methods.js"
import { createAuthorizeHandler } from "./authorize-endpoint.js"
import { renderAccessDeniedPage, renderConsentPage } from "./consent-page.js"
import { createOAuthErrorHandler } from "./oauth-error.js"
import { createDiscoveryDocuments, createDocumentRoute } from "./oauth-metadata.js"
import type { ConsentApproval, OAuthProvider } from "./oauth-provider.js"
import { createRegisterHandler } from "./register-endpoint.js"
import { createRevokeHandler, createTokenHandler } from "./token-endpoints.js"
import type { Logger } from "../../logger.js"
import type { MemberSecret } from "../config.js"

type OAuthRoutesOptions = {
  authToken: string
  memberSecrets: ReadonlyArray<MemberSecret>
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
 *  would cross the network unencrypted. This machine's own address is
 *  exempt. */
const assertHttpsAddress = (serverUrl: URL): void => {
  if (serverUrl.protocol === "https:") return
  if (serverUrl.hostname === "localhost" || serverUrl.hostname === "127.0.0.1") return
  throw new Error("Issuer URL must be HTTPS")
}

/** The name of the member whose secret approved the consent, or undefined for
 *  MCP_AUTH_TOKEN. A log line drops an undefined field. */
const approvingMemberName = (approval: ConsentApproval): string | undefined => {
  switch (approval.kind) {
    case "authToken":
      return undefined
    case "member":
      return approval.memberSecret.name
  }
}

export const createOAuthRoutes = ({
  authToken,
  memberSecrets,
  serverUrl,
  oauthProvider,
  serviceDocumentationUrl,
  resolveClientIp,
  logger,
}: OAuthRoutesOptions): Router => {
  assertHttpsAddress(serverUrl)
  const routeLogger = logger.child({ component: "oauth-routes" })
  const { provider, getPendingRequest, approveRequest, deletePendingRequest } = oauthProvider
  const router = Router()

  /** Which token a consent submission is: MCP_AUTH_TOKEN, checked first, or
   *  one MEMBER_SECRETS entry. An empty submission matches neither. */
  const findConsentApproval = (submittedToken: string): ConsentApproval | undefined => {
    if (!submittedToken) return undefined
    if (safeEqual(submittedToken, authToken)) return { kind: "authToken" }

    const memberSecret = memberSecrets.find(({ secret }) => {
      return safeEqual(submittedToken, secret)
    })

    if (!memberSecret) return undefined
    return { kind: "member", memberSecret }
  }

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
  // Ahead of the root resource's path, which is a prefix of this one.
  router.use(
    "/.well-known/oauth-protected-resource/mcp",
    createDocumentRoute(documents.mcpResource),
  )
  router.use("/.well-known/oauth-protected-resource", createDocumentRoute(documents.rootResource))

  // Browser-based MCP clients call these three from a page on any origin.
  // /authorize is a page the browser itself opens, so it allows none.
  router.use(["/token", "/register", "/revoke"], cors())

  /** Mounts one sign-in endpoint. The order is part of its protection: the
   *  limiter runs before the body parser, so an address past its limit costs
   *  no parsing, and the error handler is the endpoint's own, so it answers
   *  for no other route. */
  const mountEndpoint = ({
    path,
    methods,
    limitedRequests,
    parseBody,
    handle,
  }: {
    path: string
    methods: ReadonlyArray<"GET" | "POST">
    /** What the 429 says there were too many of. */
    limitedRequests: string
    parseBody: RequestHandler
    handle: RequestHandler
  }): void => {
    const endpoint = Router()
    endpoint.use(forbidCaching)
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
    methods: ["GET", "POST"],
    limitedRequests: "authorization requests",
    parseBody: express.urlencoded({ extended: false }),
    handle: createAuthorizeHandler({ provider, resolveClientIp, logger: routeLogger }),
  })
  mountEndpoint({
    path: "/token",
    methods: ["POST"],
    limitedRequests: "token requests",
    parseBody: express.urlencoded({ extended: false }),
    handle: createTokenHandler({ provider }),
  })
  mountEndpoint({
    path: "/register",
    methods: ["POST"],
    limitedRequests: "client registration requests",
    parseBody: express.json({ limit: REGISTRATION_BODY_LIMIT_BYTES }),
    handle: createRegisterHandler({ provider }),
  })
  mountEndpoint({
    path: "/revoke",
    methods: ["POST"],
    limitedRequests: "token revocation requests",
    parseBody: express.urlencoded({ extended: false }),
    handle: createRevokeHandler({ provider }),
  })

  // Consent form submission (unauthenticated — part of authorize flow). The
  // limiter runs before the form parser, so a refused token guess needs no
  // parsing.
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
      const pendingRequest = getPendingRequest(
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
        deletePendingRequest(requestId)
        res.set("Cache-Control", "no-store").type("html").send(renderAccessDeniedPage())
        return
      }

      // Removing all whitespace lets a token copied from a wrapped terminal
      // line match, and never makes a wrong one match: no documented
      // MCP_AUTH_TOKEN and no accepted member secret contains whitespace.
      const submittedToken = removeTypedTokenWhitespace(token)
      const approval = findConsentApproval(submittedToken)

      if (!approval) {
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

      const approvalLogger = consentLogger.child({ approvedBy: approvingMemberName(approval) })
      const code = approveRequest({ requestId, approval }, approvalLogger)
      approvalLogger.info("oauth_consent_completed")

      const redirectUrl = new URL(pendingRequest.params.redirectUri)
      redirectUrl.searchParams.set("code", code)

      if (pendingRequest.params.state) {
        redirectUrl.searchParams.set("state", pendingRequest.params.state)
      }
      res.redirect(redirectUrl.toString())
    },
  )

  return router
}
