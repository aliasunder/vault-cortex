/** Serves /mcp. Every request passes the guards here, then each POST goes to
 *  the handler for the protocol it speaks. */

import express, { Router } from "express"
import type { NextFunction, Request, Response } from "express"
import { ipKeyGenerator, rateLimit } from "express-rate-limit"
import type { PdfExtractor } from "../vault-operations/pdf-extractor.js"
import { requireBearerAuth } from "@modelcontextprotocol/express"
import {
  classifyInboundRequest,
  getOAuthProtectedResourceMetadataUrl,
  OAuthError as SdkOAuthError,
} from "@modelcontextprotocol/server"
import type { AuthInfo, OAuthTokenVerifier } from "@modelcontextprotocol/server"
import type { SearchIndex } from "../search/search-index.js"
import type { VaultConfig } from "../config.js"
import { createMcpServerFactory } from "./mcp-server-factory.js"
import { createSessionHandler } from "./session-handler.js"
import { createSessionlessHandler } from "./sessionless-handler.js"
import { logger } from "../../logger.js"
import { describeErrorForLog } from "../../utils/describe-error.js"
import { headerAsString } from "../../auth.js"
import type { ClientIpResolver } from "../../client-ip.js"

type McpRouterOptions = {
  vaultPath: string
  search: SearchIndex
  pdfExtractor: PdfExtractor
  tokenVerifier: OAuthTokenVerifier
  /** The name of the MEMBER_SECRETS entry that approved a sign-in, or undefined
   *  when MCP_AUTH_TOKEN approved it or is itself the bearer token. */
  resolveApprovedBy: (signInId: string) => string | undefined
  config: VaultConfig
  resolveClientIp: ClientIpResolver
  serverUrl: URL
  /** Whether /mcp rate-limits failed sign-in attempts. server.ts turns it
   *  on only for an MCP_AUTH_TOKEN short enough to guess. */
  failedAuthLimiterEnabled: boolean
}

// How many 401 answers a minute one client IP (an IPv6 client by its /56)
// may collect before /mcp answers 429, when the limiter is on. A valid
// client produces a 401 on its first request, which carries no token, when
// its six-hour access token expires, and once more after a revocation or a
// token rotation, so thirty a minute is far above any honest rate.
const MCP_FAILED_AUTH_LIMIT = 30
const MCP_FAILED_AUTH_WINDOW_MS = 60 * 1000

// Large note writes need room; this parser is reachable only with a valid token.
const MCP_JSON_BODY_LIMIT = "5mb"

export const createMcpRouter = ({
  vaultPath,
  search,
  pdfExtractor,
  tokenVerifier,
  resolveApprovedBy,
  config,
  resolveClientIp,
  serverUrl,
  failedAuthLimiterEnabled,
}: McpRouterOptions): Router => {
  const router = Router()
  const createMcpServer = createMcpServerFactory({ vaultPath, search, pdfExtractor, config })

  /** Checks a token, and logs a failure that is not a refusal, such as an
   *  unreadable sign-in database. requireBearerAuth answers that failure with
   *  a 500 and logs nothing. */
  const verifyAccessToken = async (token: string): Promise<AuthInfo> => {
    try {
      return await tokenVerifier.verifyAccessToken(token)
    } catch (error) {
      if (!(error instanceof SdkOAuthError)) {
        logger.error("mcp_token_check_failed", {
          ...describeErrorForLog(error),
          stack: error instanceof Error ? error.stack : undefined,
        })
      }
      throw error
    }
  }

  // MCP spec: a 401 MUST carry WWW-Authenticate with a resource_metadata
  // parameter so clients can start discovery straight from the rejection —
  // pointed at the RFC 9728 path-suffixed URL for the /mcp resource.
  const bearerAuth = requireBearerAuth({
    verifier: { verifyAccessToken },
    resourceMetadataUrl: getOAuthProtectedResourceMetadataUrl(new URL("/mcp", serverUrl)),
  })

  // The MCP Streamable HTTP spec requires servers to validate Origin against
  // DNS rebinding, where a page on another site points its own hostname at
  // a local install and reads the answers. Bearer auth stops such a page
  // unless it has the token; this check stops it either way. MCP clients call
  // /mcp from outside a browser, so they send no Origin, and only the server's
  // own origin, PUBLIC_URL's, is admitted.
  const originCheck = (req: Request, res: Response, next: NextFunction): void => {
    const origin = headerAsString(req.headers.origin)

    if (!origin || origin === serverUrl.origin) {
      next()
      return
    }
    logger.warn("mcp_origin_rejected", {
      clientIp: resolveClientIp(req),
      origin,
    })
    res.status(403).json({ error: "origin not allowed" })
  }

  // Counts only 401 answers: a valid client's 404 (unknown session), 400 (no
  // session) and 405 (GET) never count.
  // - The library counts every request when it arrives and takes it back
  //   when its response finishes with any status but 401. A response the
  //   client abandons never finishes, so its request counts until the
  //   window resets each minute. A client IP with MCP_FAILED_AUTH_LIMIT
  //   unfinished requests is therefore refused its next one too.
  // - Refusing before the token is checked is what bounds guessing, so a
  //   full bucket refuses a valid token from the same client IP for the
  //   rest of the window. That cost is why server.ts turns the limiter on
  //   only for a token short enough to guess.
  const failedAuthLimiter = rateLimit({
    windowMs: MCP_FAILED_AUTH_WINDOW_MS,
    limit: MCP_FAILED_AUTH_LIMIT,
    skipSuccessfulRequests: true,
    requestWasSuccessful: (_req: Request, res: Response) => res.statusCode !== 401,
    keyGenerator: (req: Request) => {
      return ipKeyGenerator(resolveClientIp(req))
    },
    // The limiter runs only while MCP_AUTH_TOKEN is short, so a RateLimit
    // header on each answer would tell any visitor that the token is short.
    standardHeaders: false,
    legacyHeaders: false,
    handler: (req: Request, res: Response) => {
      logger.warn("mcp_auth_rate_limited", {
        clientIp: resolveClientIp(req),
      })
      res
        .status(429)
        .set("Cache-Control", "no-store")
        .json({ error: "too many failed authentication attempts" })
    },
  })
  const guards = failedAuthLimiterEnabled ? [originCheck, failedAuthLimiter] : [originCheck]

  const parseMcpJson = express.json({ limit: MCP_JSON_BODY_LIMIT })

  /** Refuses a POST whose body express.json did not parse, with the answer
   *  the SDK transport gives a non-JSON Content-Type. The transport would
   *  otherwise read that body itself, after both token checks. */
  const requireParsedJsonBody = (req: Request, res: Response, next: NextFunction): void => {
    const bodyWasParsed = Boolean(req.body)

    if (bodyWasParsed) {
      next()
      return
    }
    logger.warn("mcp_response", {
      clientIp: resolveClientIp(req),
      status: 415,
      outcome: "body not parsed as JSON",
    })
    res.status(415).json({
      jsonrpc: "2.0",
      error: {
        code: -32000,
        message: "Unsupported Media Type: Content-Type must be application/json",
      },
      id: null,
    })
  }

  // The token is checked twice:
  // - before the body parser, so a caller who is not signed in never makes
  //   the server read a body of up to MCP_JSON_BODY_LIMIT;
  // - again once the body has arrived, because a body can take minutes to
  //   arrive and a token revoked meanwhile must not run the call.
  const checkedJsonRequest = [bearerAuth, parseMcpJson, bearerAuth, requireParsedJsonBody]

  const handlerOptions = { createMcpServer, resolveApprovedBy, resolveClientIp }
  const sessionHandler = createSessionHandler(handlerOptions)
  const sessionlessHandler = createSessionlessHandler(handlerOptions)

  const routePostToProtocolHandler = async (req: Request, res: Response): Promise<void> => {
    const protocolVersionHeader = headerAsString(req.headers["mcp-protocol-version"])
    // The SDK's own handler tells the two protocols apart with this function,
    // from the body and the version header.
    const route = classifyInboundRequest({
      httpMethod: req.method,
      ...(protocolVersionHeader ? { protocolVersionHeader } : {}),
      body: req.body,
    })

    switch (route.kind) {
      // The version header and the body claim nothing newer than 2025.
      case "legacy":
        await sessionHandler.handlePost(req, res)
        return
      case "modern":
      case "reject":
        // A "reject" is a request neither protocol accepts, such as a body
        // that is not JSON-RPC. The sessionless handler answers it with the
        // SDK's error.
        await sessionlessHandler(req, res)
        return
    }
  }

  router.post("/mcp", ...guards, ...checkedJsonRequest, routePostToProtocolHandler)

  // The Streamable HTTP spec lets a client open a standalone SSE stream via
  // GET for server-initiated messages — and explicitly allows servers that
  // don't offer one to reject the request with 405. vault-cortex never sends
  // server-initiated messages, so a held stream would only ever sit idle
  // until an upstream proxy timeout kills it (surfacing as gateway 5xx).
  router.get("/mcp", ...guards, bearerAuth, (req: Request, res: Response) => {
    const sessionId = headerAsString(req.headers["mcp-session-id"])
    const clientIp = resolveClientIp(req)
    logger.info("mcp_request", { sessionId, clientIp, method: "GET" })
    logger.info("mcp_response", {
      sessionId,
      clientIp,
      status: 405,
      outcome: "standalone SSE stream not offered",
    })
    res.status(405).set("Allow", "POST, DELETE").json({
      error: "method not allowed: this server does not offer a standalone SSE stream",
    })
  })

  // Only the 2025 protocol has sessions to close.
  router.delete("/mcp", ...guards, bearerAuth, sessionHandler.handleDelete)

  return router
}
