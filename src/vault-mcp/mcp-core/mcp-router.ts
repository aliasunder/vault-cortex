/** MCP session routes — transport lifecycle, session creation, request routing. */

import express, { Router } from "express"
import type { NextFunction, Request, Response } from "express"
import { ipKeyGenerator, rateLimit } from "express-rate-limit"
import { randomUUID } from "node:crypto"
import { DateTime, Duration } from "luxon"
import type { PdfExtractor } from "../vault-operations/pdf-extractor.js"
import { requireBearerAuth } from "@modelcontextprotocol/express"
import { NodeStreamableHTTPServerTransport } from "@modelcontextprotocol/node"
import {
  getOAuthProtectedResourceMetadataUrl,
  isInitializeRequest,
  McpServer,
  OAuthError as SdkOAuthError,
} from "@modelcontextprotocol/server"
import type { AuthInfo, OAuthTokenVerifier } from "@modelcontextprotocol/server"
import type { SearchIndex } from "../search/search-index.js"
import type { VaultConfig } from "../config.js"
import { computeEnabledToolNames, registerTools } from "./tool-definitions.js"
import { registerPrompts } from "./prompt-definitions.js"
import { buildServerMetadata } from "./server-metadata.js"
import { logger } from "../../logger.js"
import { describeErrorForLog } from "../../utils/describe-error.js"
import { headerAsString } from "../../auth.js"
import type { ClientIpResolver } from "../../client-ip.js"

type McpRouterOptions = {
  vaultPath: string
  search: SearchIndex
  pdfExtractor: PdfExtractor
  tokenVerifier: OAuthTokenVerifier
  /** The name of the MEMBER_SECRETS entry that approved a client's consent, or
   *  undefined when MCP_AUTH_TOKEN approved it or is itself the bearer token. */
  resolveApprovedBy: (clientId: string) => string | undefined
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

/**
 * Server icon for MCP clients (spec 2025-11-25, SEP-973). Clients that
 * support serverInfo.icons render this beside the connection instead of a
 * generic or domain-derived icon. Served from the repo so it stays valid
 * regardless of the deployment domain.
 */
const SERVER_ICONS = [
  {
    src: "https://raw.githubusercontent.com/aliasunder/vault-cortex/main/assets/icon-400.png",
    mimeType: "image/png",
    sizes: ["400x400"],
  },
]

// Large note writes need room; this parser is reachable only with a valid token.
const MCP_JSON_BODY_LIMIT = "5mb"

const SERVER_WEBSITE_URL = "https://github.com/aliasunder/vault-cortex"

// A conversation left open overnight keeps its session, unless the session
// limit below closes it first.
const MCP_SESSION_IDLE_TIMEOUT = Duration.fromObject({ hours: 24 })

// Each session holds its own server instance, about 1.1 MB, so 300 sessions
// stay near 330 MB, within the 2 GB tiers the hosted deploy guides recommend.
const MAX_MCP_SESSIONS = 300

// One admission can close many sessions; the log line lists the first IDs
// only, because logger.ts caps each string but keeps every array element.
const MAX_LOGGED_REMOVED_SESSION_IDS = 20

type SessionRemovalReason = "idle" | "capacity"

// The set of tools and prompts is fixed when a session starts, and GET /mcp
// offers no stream a change could be announced on. The SDK advertises
// listChanged: true unless it is told otherwise. It adds the completions
// capability itself when a prompt argument has a completer.
const SERVER_CAPABILITIES = {
  tools: { listChanged: false },
  prompts: { listChanged: false },
}

/** One live MCP session. The record is mutated in place, because each routed
 *  request updates its start time. */
type McpSession = {
  transport: NodeStreamableHTTPServerTransport
  lastRequestStartedAt: DateTime
  /** The OAuth client whose token initialized the session ("static" when
   *  MCP_AUTH_TOKEN itself is the bearer token). Only that client's requests
   *  reach the session. */
  clientId: string | undefined
  /** The member name the session's tools act under, resolved at initialize.
   *  A request reaches the session only while the client's row still names
   *  the same member. */
  approvedBy: string | undefined
}

type SessionEntry = { sessionId: string; session: McpSession }

/** What a request's session ID finds: the session, or the outcome its 404 is
 *  logged with. Both misses answer the client the same way. */
type SessionLookup =
  | ({ status: "found" } & SessionEntry)
  | {
      status: "missing"
      outcome:
        | "session not found"
        | "session started by another client"
        | "approval changed since the session started"
    }

type SessionRemoval = SessionEntry & { reason: SessionRemovalReason }

const hasIdledOut = (session: Readonly<McpSession>, now: DateTime): boolean => {
  return session.lastRequestStartedAt.plus(MCP_SESSION_IDLE_TIMEOUT) < now
}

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
  // Insertion order is recency order: admitSession stamps a new session and
  // inserts it last, and touchSession stamps a routed one and moves it to the
  // end, so each entry's position matches its start time and the first entry
  // is the session whose last request started earliest.
  const sessions = new Map<string, McpSession>()

  /** Takes the session out of the map, then closes it. */
  const removeSession = ({ sessionId, session }: SessionEntry): void => {
    sessions.delete(sessionId)
    // Not awaited, so admitSession stays synchronous: an await here would let
    // another initialize admit its session before admitSession's own insert,
    // and the map could pass MAX_MCP_SESSIONS. close() ends the session's open
    // streams before it returns, so only a failure arrives later.
    session.transport.close().catch((closeError: unknown) => {
      logger.warn("mcp_session_close_failed", { sessionId, ...describeErrorForLog(closeError) })
    })
  }

  const logRemovedSessions = (removedSessions: ReadonlyArray<SessionRemoval>): void => {
    if (removedSessions.length === 0) return

    const countRemovedFor = (reason: SessionRemovalReason): number => {
      return removedSessions.filter((removed) => removed.reason === reason).length
    }
    logger.info("mcp_sessions_removed", {
      idleCount: countRemovedFor("idle"),
      capacityCount: countRemovedFor("capacity"),
      sessionIds: removedSessions
        .slice(0, MAX_LOGGED_REMOVED_SESSION_IDS)
        .map((removed) => removed.sessionId),
    })
  }

  /** The only place a new session enters the map. Synchronous, so each
   *  admission runs to completion before another can start, and the map
   *  never holds more than MAX_MCP_SESSIONS. */
  const admitSession = (params: {
    sessionId: string
    transport: NodeStreamableHTTPServerTransport
    clientId: string | undefined
    approvedBy: string | undefined
  }): void => {
    const { sessionId, transport, clientId, approvedBy } = params
    const now = DateTime.now()

    // Every entry is checked, never stopping at the first active one: a wall
    // clock set backwards can leave an idle session behind an active one in
    // the map's order.
    const idleRemovals = [...sessions]
      .filter(([, candidate]) => hasIdledOut(candidate, now))
      .map(([idleSessionId, idleSession]): SessionRemoval => {
        return { sessionId: idleSessionId, session: idleSession, reason: "idle" }
      })
    for (const removal of idleRemovals) removeSession(removal)

    // The first entries are the least recently used, so they make room for
    // the new session.
    const sizeAfterAdmission = sessions.size + 1
    const overCapacityCount = Math.max(sizeAfterAdmission - MAX_MCP_SESSIONS, 0)
    const capacityRemovals = [...sessions]
      .slice(0, overCapacityCount)
      .map(([leastRecentSessionId, leastRecentSession]): SessionRemoval => {
        return { sessionId: leastRecentSessionId, session: leastRecentSession, reason: "capacity" }
      })
    for (const removal of capacityRemovals) removeSession(removal)

    // Stamped here rather than when its initialize started: initializes can
    // overlap, so an earlier time could be older than an entry already in the
    // map, and the map's order would no longer match the start times.
    sessions.set(sessionId, { transport, lastRequestStartedAt: now, clientId, approvedBy })
    logRemovedSessions([...idleRemovals, ...capacityRemovals])
  }

  /** The member name the request's client row records now. bearerAuth has
   *  already set req.auth. Its clientId is "static" when MCP_AUTH_TOKEN itself
   *  is the bearer token, and no client row matches that. */
  const approvedByForRequest = (req: Request): string | undefined => {
    const clientId = req.auth?.clientId
    return clientId ? resolveApprovedBy(clientId) : undefined
  }

  /** The session a request names, idle or not, when the client that
   *  initialized it sent the request and the client's row still names the
   *  member the session started under. Otherwise the request gets the 404 an
   *  unknown session gets, because the session's tools act under that
   *  member's name:
   *  - another client must not borrow it;
   *  - after a different member approves the client, the tokens of the new
   *    approval must not drive a session that still writes the old name. */
  const lookUpSessionForClient = (sessionId: string | undefined, req: Request): SessionLookup => {
    const session = sessionId ? sessions.get(sessionId) : undefined

    if (!sessionId || !session) return { status: "missing", outcome: "session not found" }
    if (session.clientId !== req.auth?.clientId) {
      return { status: "missing", outcome: "session started by another client" }
    }
    if (session.approvedBy !== approvedByForRequest(req)) {
      return { status: "missing", outcome: "approval changed since the session started" }
    }
    return { status: "found", sessionId, session }
  }

  /** Marks a request's start: the session becomes the most recently used. */
  const touchSession = (sessionId: string, session: McpSession): void => {
    session.lastRequestStartedAt = DateTime.now()
    sessions.delete(sessionId)
    sessions.set(sessionId, session)
  }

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
    if (req.body) {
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

  /** Starts a session for an initialize request with no session ID, and answers it. */
  const startSession = async ({
    req,
    res,
    clientIp,
  }: {
    req: Request
    res: Response
    clientIp: string
  }): Promise<void> => {
    // The session keeps the identity of the client that initialized it, and
    // the name that client's row records now.
    const clientId = req.auth?.clientId
    const approvedBy = approvedByForRequest(req)

    // The SDK calls onsessioninitialized only inside handleRequest below, once
    // it has assigned the session ID, so `transport` is set by then. It never
    // calls it for a rejected initialize.
    const transport: NodeStreamableHTTPServerTransport = new NodeStreamableHTTPServerTransport({
      sessionIdGenerator: () => randomUUID(),
      onsessioninitialized: (newSessionId) => {
        admitSession({ sessionId: newSessionId, transport, clientId, approvedBy })
      },
    })
    const { instructions, description } = buildServerMetadata(
      config,
      computeEnabledToolNames(config),
    )
    const server = new McpServer(
      {
        name: "vault-cortex",
        title: "Vault Cortex",
        version: "1.0.0",
        description,
        icons: SERVER_ICONS,
        websiteUrl: SERVER_WEBSITE_URL,
      },
      { instructions, capabilities: SERVER_CAPABILITIES },
    )

    const sessionLogger = logger.child({
      // Read on each emit, because the transport generates its session id
      // while handling the initialize request, after this child is created.
      sessionId: () => transport.sessionId,
      clientIp,
      // Undefined for MCP_AUTH_TOKEN, and a log line drops an undefined field.
      approvedBy,
    })
    registerTools({
      server,
      vaultPath,
      search,
      pdfExtractor,
      logger: sessionLogger,
      config,
      approvedBy,
    })
    registerPrompts({
      server,
      vaultPath,
      search,
      logger: sessionLogger,
      config,
    })

    await server.connect(transport)
    await transport.handleRequest(req, res, req.body)

    if (!transport.sessionId) {
      // The transport rejected the initialize request before generating a
      // session id (e.g. missing Accept header → 406) — no session exists,
      // so don't log "session created".
      logger.warn("mcp_response", {
        clientIp,
        status: res.statusCode,
        outcome: "initialize rejected, no session created",
      })
      return
    }
    logger.info("mcp_response", {
      sessionId: transport.sessionId,
      clientIp,
      status: res.statusCode,
      outcome: "session created",
    })
  }

  router.post("/mcp", ...guards, ...checkedJsonRequest, async (req: Request, res: Response) => {
    const sessionId = headerAsString(req.headers["mcp-session-id"])
    const clientIp = resolveClientIp(req)
    logger.info("mcp_request", { sessionId, clientIp, method: "POST" })

    const sessionLookup = lookUpSessionForClient(sessionId, req)

    if (sessionLookup.status === "found") {
      const { session: existingSession } = sessionLookup

      // An expired session gets the same 404 an unknown session gets, so its
      // client starts a new session.
      if (hasIdledOut(existingSession, DateTime.now())) {
        const removal: SessionRemoval = {
          sessionId: sessionLookup.sessionId,
          session: existingSession,
          reason: "idle",
        }
        removeSession(removal)
        logRemovedSessions([removal])
        logger.warn("mcp_response", {
          sessionId,
          clientIp,
          status: 404,
          outcome: "session expired",
        })
        res.status(404).json({ error: "session not found" })
        return
      }

      touchSession(sessionLookup.sessionId, existingSession)
      await existingSession.transport.handleRequest(req, res, req.body)
      // Logged after the transport answers, so a follow-up it rejects (406,
      // 400) is logged with that status, as a warn like the router's own
      // rejections.
      const routedResponse = {
        sessionId,
        clientIp,
        status: res.statusCode,
        outcome: "routed to existing session",
      }
      const transportRejected = res.statusCode >= 400

      if (transportRejected) {
        logger.warn("mcp_response", routedResponse)
        return
      }
      logger.info("mcp_response", routedResponse)
      return
    }

    // A session ID the server does not hold for this client: the session
    // closed, the server restarted, another client initialized it, or a
    // different approval now covers the client.
    if (sessionId) {
      logger.warn("mcp_response", {
        sessionId,
        clientIp,
        status: 404,
        outcome: sessionLookup.outcome,
      })
      res.status(404).json({ error: "session not found" })
      return
    }

    // No session ID: only an initialize request may start a session.
    if (!isInitializeRequest(req.body)) {
      logger.warn("mcp_response", {
        clientIp,
        status: 400,
        outcome: "no session, non-initialize request",
      })
      res.status(400).json({ error: "no session" })
      return
    }
    await startSession({ req, res, clientIp })
  })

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

  router.delete("/mcp", ...guards, bearerAuth, (req: Request, res: Response) => {
    const sessionId = headerAsString(req.headers["mcp-session-id"])
    const clientIp = resolveClientIp(req)
    logger.info("mcp_request", { sessionId, clientIp, method: "DELETE" })
    const sessionLookup = lookUpSessionForClient(sessionId, req)

    if (sessionLookup.status === "missing") {
      logger.warn("mcp_response", {
        sessionId,
        clientIp,
        status: 404,
        outcome: sessionLookup.outcome,
      })
      res.status(404).json({ error: "session not found" })
      return
    }
    // A DELETE answers 200 whatever the session's idle time, so a client's
    // clean shutdown after a long idle succeeds.
    removeSession({ sessionId: sessionLookup.sessionId, session: sessionLookup.session })
    // Logged only here: a session the server removes is logged by
    // mcp_sessions_removed instead.
    logger.info("session_closed", { sessionId })
    logger.info("mcp_response", {
      sessionId,
      clientIp,
      status: 200,
      outcome: "session deleted",
    })
    res.status(200).json({ ok: true })
  })

  return router
}
