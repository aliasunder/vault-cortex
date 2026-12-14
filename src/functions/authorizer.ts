/**
 * Lambda authorizer for API Gateway HTTP API (payload format 2.0).
 *
 * Attached only to protected routes (see sst.config.ts) — the OAuth
 * endpoints and /healthz are separate unauthenticated routes that never
 * invoke this Lambda. Validates the bearer token as defense in depth
 * with Express: accepts the static MCP_AUTH_TOKEN and JWT access tokens
 * signed with it and bound to this deployment, expired ones included,
 * so Express can answer those with the 401 that makes clients refresh.
 *
 * The route config registers the Authorization header as the identity
 * source, so API Gateway answers tokenless requests with an automatic
 * 401 BEFORE invoking this Lambda — that 401 is what lets MCP clients
 * enter the OAuth connect flow (a Lambda deny is a fixed 403 that HTTP
 * APIs cannot customize, which clients treat as a broken server).
 * The identity source only requires the header to be present, so a
 * malformed Authorization header (e.g. "Basic …") still reaches this
 * Lambda, which denies it when parseBearer finds no bearer token.
 *
 * Key facts:
 *   - API Gateway HTTP API v2 LOWERCASES all header names.
 *   - Simple response format: just return { isAuthorized: boolean }.
 *   - `event.rawPath` gives the request path without query string.
 */

import env from "env-var"
import type { APIGatewayRequestAuthorizerEventV2 } from "aws-lambda"
import { safeEqual, parseBearer, tokenBindingForServer } from "../auth.js"
import { urlHasCredentials } from "../utils/url-has-credentials.js"
import { getDeploymentJwtVerification } from "../jwt.js"
import { logger as rootLogger, type Logger } from "../logger.js"
import { describeErrorForLog } from "../utils/describe-error.js"
import { createSsmParameterStore } from "./clients/ssm-parameter-store.js"

const ssmParameterStore = createSsmParameterStore()

/** The server token, or undefined with the reason logged. It never throws,
 *  because a throw here is a gateway 500 with no auth_failed line to find. */
const findServerToken = async (logger: Logger): Promise<string | undefined> => {
  const parameterName = env.get("MCP_AUTH_TOKEN_PARAMETER").asString()

  if (!parameterName) {
    logger.error("auth_failed: MCP_AUTH_TOKEN_PARAMETER is empty")
    return undefined
  }

  try {
    return await ssmParameterStore.getValue(parameterName)
  } catch (error) {
    logger.error("auth_failed: cannot read the server token", describeErrorForLog(error))
    return undefined
  }
}

// Reads the token while the environment starts, so the first request finds it in
// memory. A read that fails here is logged, and the first request tries again.
await findServerToken(rootLogger)

export const handler = async (
  event: APIGatewayRequestAuthorizerEventV2,
): Promise<{ isAuthorized: boolean }> => {
  const path = event.rawPath ?? "/"
  const requestId = event.requestContext?.requestId
  const sourceIp = event.requestContext?.http?.sourceIp
  const logger = rootLogger.child({
    requestId,
    sourceIp,
    path,
  })

  const token = parseBearer(event.headers?.authorization)

  if (!token) {
    logger.warn("auth_failed: missing or malformed Authorization header")
    return { isAuthorized: false }
  }

  const serverToken = await findServerToken(logger)

  if (!serverToken) return { isAuthorized: false }

  // Checked before PUBLIC_URL: the static token carries no binding, so it
  // keeps working while PUBLIC_URL is misconfigured.
  if (safeEqual(token, serverToken)) {
    logger.info("auth_success", { method: "static" })
    return { isAuthorized: true }
  }

  // sst.config.ts derives this function's PUBLIC_URL by the same rule that
  // writes Express's instance `.env`.
  const publicUrl = env.get("PUBLIC_URL").asString()

  if (!publicUrl) {
    logger.error("auth_failed: PUBLIC_URL is empty")
    return { isAuthorized: false }
  }

  // A value that is not a URL must deny, not throw: a throw here is a
  // gateway 500 with no auth_failed line to find.
  const serverUrl = URL.parse(publicUrl)

  if (!serverUrl) {
    logger.error("auth_failed: PUBLIC_URL is not a URL")
    return { isAuthorized: false }
  }

  // Credentials in the URL would become part of the expected `iss`
  // claim; sst.config.ts fails the deploy on them, so a value carrying them
  // here is misconfiguration — deny rather than compare against it.
  if (urlHasCredentials(serverUrl)) {
    logger.error("auth_failed: PUBLIC_URL contains credentials")
    return { isAuthorized: false }
  }

  // Verifying against this deployment's own URL is what makes a JWT
  // minted for another deployment fail even when the two share a secret.
  const { issuer: expectedIssuer, audience: expectedAudience } = tokenBindingForServer(serverUrl)
  const deploymentJwtVerification = getDeploymentJwtVerification({
    token,
    secret: serverToken,
    expectedIssuer,
    expectedAudience,
  })

  if (deploymentJwtVerification.status === "valid") {
    logger.info("auth_success", { method: "jwt" })
    return { isAuthorized: true }
  }

  // Express enforces expiry and returns the 401 challenge that prompts
  // clients to refresh. Every other JWT check still runs at both layers.
  if (deploymentJwtVerification.status === "expired") {
    logger.info("auth_success", { method: "jwt-expired" })
    return { isAuthorized: true }
  }

  logger.warn("auth_failed: token invalid")
  return { isAuthorized: false }
}
