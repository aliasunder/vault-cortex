/** Answers requests of MCP revision 2026-07-28, which has no sessions. Each
 *  request gets a server of its own, which the SDK closes after the answer. */

import { randomUUID } from "node:crypto"
import type { Request, Response } from "express"
import { toNodeHandler } from "@modelcontextprotocol/node"
import { createMcpHandler } from "@modelcontextprotocol/server"
import type { ClientIpResolver } from "../http/client-ip.js"
import { headerAsString } from "../http/utils/header-as-string.js"
import { logger } from "../../logger.js"
import type { Logger } from "../../logger.js"
import { describeErrorForLog } from "../../utils/describe-error.js"
import type { CreateMcpServer } from "./mcp-server-factory.js"
import { describeMcpRequest } from "./utils/describe-mcp-request.js"

type SessionlessHandlerOptions = {
  createMcpServer: CreateMcpServer
  resolveApprovedBy: (signInId: string) => string | undefined
  resolveClientIp: ClientIpResolver
}

type SessionlessHandler = (req: Request, res: Response) => Promise<void>

const logMcpResponse = ({
  requestLogger,
  status,
  reportedErrors,
}: {
  requestLogger: Logger
  status: number
  reportedErrors: ReadonlyArray<Error>
}): void => {
  if (status >= 500) {
    for (const error of reportedErrors) {
      requestLogger.error("unhandled_error", { ...describeErrorForLog(error), stack: error.stack })
    }
  }

  // The first error is the cause of a refusal. The SDK reports none for some
  // refusals, such as an unknown method.
  const [firstError] = reportedErrors
  const response = {
    status,
    outcome: "handled without a session",
    reason: firstError?.message,
  }

  if (status >= 400 || firstError) {
    requestLogger.warn("mcp_response", response)
    return
  }
  requestLogger.info("mcp_response", response)
}

/** Must sit behind the token check and the JSON body parser, which set
 *  req.auth and req.body. A malformed request gets the SDK's error. */
export const createSessionlessHandler = ({
  createMcpServer,
  resolveApprovedBy,
  resolveClientIp,
}: SessionlessHandlerOptions): SessionlessHandler => {
  return async (req, res) => {
    const protocolVersionHeader = headerAsString(req.headers["mcp-protocol-version"])

    // The sign-in is read on each request, so a request acts under the member
    // who approved the token it carries.
    const signInId = req.auth?.clientId
    const approvedBy = signInId ? resolveApprovedBy(signInId) : undefined

    const { rpcMethod, protocolVersion, clientName, clientVersion } = describeMcpRequest({
      body: req.body,
      protocolVersionHeader,
    })
    const requestLogger = logger.child({
      // Every client counts its own JSON-RPC request IDs from the start, so
      // only this one tells two requests apart.
      httpRequestId: randomUUID(),
      signInId,
      clientName,
      clientIp: resolveClientIp(req),
      approvedBy,
    })
    requestLogger.info("mcp_request", {
      method: req.method,
      rpcMethod,
      protocolVersion,
      clientVersion,
    })

    // The SDK reports errors through callbacks while it answers, and the status
    // that says how bad one is comes last, so they are collected until then.
    const reportedErrors: Error[] = []
    const collectError = (error: Error): void => {
      reportedErrors.push(error)
    }

    // One handler per request, because its error callback does not say which
    // request failed.
    const mcpHandler = createMcpHandler(
      () => createMcpServer({ logger: requestLogger, approvedBy, clientName }),
      {
        // A 2025 request belongs to the session handler. By default the SDK
        // would answer one here, without a session.
        legacy: "reject",
        // The SDK adds a comment to a streamed answer every 15 seconds while
        // a tool runs, which keeps a proxy from closing the connection. The
        // default mode sends nothing until the tool is done.
        responseMode: "sse",
        onerror: collectError,
      },
    )

    // The adapter has a callback of its own, for a request it cannot convert.
    // Its promise resolves once the answer is sent or the client has gone, so
    // the status and the errors are final for the log line below.
    const nodeHandler = toNodeHandler(mcpHandler, { onerror: collectError })
    await nodeHandler(req, res, req.body)

    logMcpResponse({ requestLogger, status: res.statusCode, reportedErrors })
  }
}
