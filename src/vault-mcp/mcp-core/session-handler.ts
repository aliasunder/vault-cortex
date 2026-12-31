/** Answers requests of the 2025 protocol, which opens a session with
 *  `initialize`. Each session keeps its own server until its client deletes
 *  it, the session limit closes it, or a request or a new session finds it
 *  idle for 24 hours. */

import type { Request, Response } from "express"
import { randomUUID } from "node:crypto"
import { DateTime, Duration } from "luxon"
import { NodeStreamableHTTPServerTransport } from "@modelcontextprotocol/node"
import { isInitializeRequest } from "@modelcontextprotocol/server"
import type { ClientIpResolver } from "../http/client-ip.js"
import { headerAsString } from "../http/utils/header-as-string.js"
import { logger } from "../../logger.js"
import { describeErrorForLog } from "../../utils/describe-error.js"
import type { CreateMcpServer } from "./mcp-server-factory.js"
import { describeMcpRequest } from "./utils/describe-mcp-request.js"

type SessionHandlerOptions = {
  createMcpServer: CreateMcpServer
  resolveApprovedBy: (signInId: string) => string | undefined
  resolveClientIp: ClientIpResolver
}

type SessionHandler = {
  /** Routes a POST to its session, or starts one for an initialize. */
  handlePost: (req: Request, res: Response) => Promise<void>
  /** Refuses a GET, because this server offers no standalone stream. */
  handleGet: (req: Request, res: Response) => void
  /** Closes the session a DELETE names. */
  handleDelete: (req: Request, res: Response) => void
}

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

/** One live MCP session. The record is mutated in place, because each routed
 *  request updates its start time. */
type McpSession = {
  transport: NodeStreamableHTTPServerTransport
  lastRequestStartedAt: DateTime
  /** The sign-in whose token initialized the session. The token check sets
   *  req.auth.clientId to its ID, or to "static" when MCP_AUTH_TOKEN itself is
   *  the bearer token. Only that sign-in's requests reach the session. */
  signInId: string | undefined
}

type SessionEntry = { sessionId: string; session: McpSession }

/** What a request's session ID finds: the session, or the outcome its 404 is
 *  logged with. Both misses answer the client the same way. */
type SessionLookup =
  | ({ status: "found" } & SessionEntry)
  | {
      status: "missing"
      outcome: "session not found" | "session started by another sign-in"
    }

type SessionRemoval = SessionEntry & { reason: SessionRemovalReason }

const hasIdledOut = (session: Readonly<McpSession>, now: DateTime): boolean => {
  return session.lastRequestStartedAt.plus(MCP_SESSION_IDLE_TIMEOUT) < now
}

/** Every handler must sit behind the token check, which sets req.auth, and
 *  handlePost also behind the JSON body parser, which sets req.body. */
export const createSessionHandler = ({
  createMcpServer,
  resolveApprovedBy,
  resolveClientIp,
}: SessionHandlerOptions): SessionHandler => {
  // Insertion order is recency order. admitSession stamps a new session and
  // inserts it last, and touchSession stamps a routed one and moves it to the
  // end. The first entry is therefore the least recently used session, and
  // while the wall clock runs forward, each entry's position also matches its
  // start time.
  const sessions = new Map<string, McpSession>()

  /** Takes the session out of the map, then closes it. The record keeps the
   *  transport but not the server, and closing the transport also closes the
   *  server that server.connect() attached to it. */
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
    signInId: string | undefined
  }): void => {
    const { sessionId, transport, signInId } = params
    const now = DateTime.now()

    // Every entry is checked, never stopping at the first active one. A wall
    // clock set backwards stamps later sessions with earlier times, so an idle
    // session can sit behind an active one in the map's order.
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
    sessions.set(sessionId, { transport, lastRequestStartedAt: now, signInId })
    logRemovedSessions([...idleRemovals, ...capacityRemovals])
  }

  /** The session a request names, idle or not, when its token is from the
   *  sign-in that started the session. Any other request gets the 404 an unknown
   *  session gets, because the session's tools act under the name of the member
   *  who approved that sign-in. */
  const lookUpSession = (sessionId: string | undefined, req: Request): SessionLookup => {
    const session = sessionId ? sessions.get(sessionId) : undefined

    if (!sessionId || !session) return { status: "missing", outcome: "session not found" }

    const requestSignInId = req.auth?.clientId

    if (session.signInId !== requestSignInId) {
      return { status: "missing", outcome: "session started by another sign-in" }
    }
    return { status: "found", sessionId, session }
  }

  /** Marks a request's start: the session becomes the most recently used. */
  const touchSession = (sessionId: string, session: McpSession): void => {
    session.lastRequestStartedAt = DateTime.now()
    sessions.delete(sessionId)
    sessions.set(sessionId, session)
  }

  /** Routes a request to its session, or answers 404 when the session has idled out. */
  const routeToSession = async ({
    req,
    res,
    clientIp,
    sessionId,
    session,
  }: {
    req: Request
    res: Response
    clientIp: string
  } & SessionEntry): Promise<void> => {
    // An expired session gets the same 404 an unknown session gets, so its
    // client starts a new session.
    if (hasIdledOut(session, DateTime.now())) {
      const removal: SessionRemoval = { sessionId, session, reason: "idle" }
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

    touchSession(sessionId, session)
    await session.transport.handleRequest(req, res, req.body)

    // Logged after the transport answers, so a follow-up it rejects (406,
    // 400) is logged with that status, as a warn like this handler's own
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
  }

  /** Starts a session for an initialize request with no session ID, and answers it. */
  const startSession = async ({
    req,
    res,
    clientIp,
    clientName,
    clientVersion,
  }: {
    req: Request
    res: Response
    clientIp: string
    clientName: string | undefined
    clientVersion: string | undefined
  }): Promise<void> => {
    // bearerAuth has already set req.auth. Its clientId is "static" when
    // MCP_AUTH_TOKEN itself is the bearer token, which no member approved.
    const signInId = req.auth?.clientId
    const approvedBy = signInId ? resolveApprovedBy(signInId) : undefined

    // The SDK calls onsessioninitialized only inside handleRequest below, once
    // it has assigned the session ID, so `transport` is set by then. It never
    // calls it for a rejected initialize.
    const transport: NodeStreamableHTTPServerTransport = new NodeStreamableHTTPServerTransport({
      sessionIdGenerator: () => randomUUID(),
      onsessioninitialized: (newSessionId) => {
        admitSession({ sessionId: newSessionId, transport, signInId })
      },
    })

    const sessionLogger = logger.child({
      // Read on each emit, because the transport generates its session id
      // while handling the initialize request, after this child is created.
      sessionId: () => transport.sessionId,
      clientIp,
      // Undefined for MCP_AUTH_TOKEN, and a log line drops an undefined field.
      approvedBy,
    })
    const server = createMcpServer({ logger: sessionLogger, approvedBy, clientName })

    await server.connect(transport)
    await transport.handleRequest(req, res, req.body)

    if (!transport.sessionId) {
      // The transport rejected the initialize request before generating a
      // session id (e.g. missing Accept header → 406) — no session exists,
      // so don't log "session created". The transport opened no stream before
      // rejecting, and nothing keeps it or the server, so both are dropped
      // without a close.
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
      // A 2025 client names itself only in initialize, and this is the first
      // line that has the session ID its later requests are logged with.
      clientName,
      clientVersion,
    })
  }

  const handlePost = async (req: Request, res: Response): Promise<void> => {
    const sessionId = headerAsString(req.headers["mcp-session-id"])
    const clientIp = resolveClientIp(req)
    const { rpcMethod, protocolVersion, clientName, clientVersion } = describeMcpRequest({
      body: req.body,
      protocolVersionHeader: headerAsString(req.headers["mcp-protocol-version"]),
    })
    logger.info("mcp_request", {
      sessionId,
      clientIp,
      method: "POST",
      rpcMethod,
      protocolVersion,
    })

    // No session ID: only an initialize request may start a session.
    if (!sessionId) {
      if (isInitializeRequest(req.body)) {
        await startSession({ req, res, clientIp, clientName, clientVersion })
        return
      }
      logger.warn("mcp_response", {
        clientIp,
        status: 400,
        outcome: "no session, non-initialize request",
      })
      res.status(400).json({ error: "no session" })
      return
    }

    const sessionLookup = lookUpSession(sessionId, req)

    if (sessionLookup.status === "found") {
      await routeToSession({
        req,
        res,
        clientIp,
        sessionId: sessionLookup.sessionId,
        session: sessionLookup.session,
      })
      return
    }

    // A session ID the server does not hold for this sign-in: the session
    // closed, the server restarted, or another sign-in started it.
    logger.warn("mcp_response", {
      sessionId,
      clientIp,
      status: 404,
      outcome: sessionLookup.outcome,
    })
    res.status(404).json({ error: "session not found" })
  }

  // The Streamable HTTP spec lets a client open a standalone SSE stream via
  // GET for server-initiated messages — and explicitly allows servers that
  // don't offer one to reject the request with 405. vault-cortex never sends
  // server-initiated messages, so a held stream would only ever sit idle
  // until an upstream proxy timeout kills it (surfacing as gateway 5xx).
  const handleGet = (req: Request, res: Response): void => {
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
  }

  const handleDelete = (req: Request, res: Response): void => {
    const sessionId = headerAsString(req.headers["mcp-session-id"])
    const clientIp = resolveClientIp(req)
    logger.info("mcp_request", { sessionId, clientIp, method: "DELETE" })
    const sessionLookup = lookUpSession(sessionId, req)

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
  }

  return { handlePost, handleGet, handleDelete }
}
