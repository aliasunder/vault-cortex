import type { NextFunction, Request, Response } from "express"
import {
  ipKeyGenerator,
  rateLimit,
  type Options,
  type RateLimitRequestHandler,
} from "express-rate-limit"
import type { Logger } from "../../../logger.js"
import type { ClientIpResolver } from "../client-ip.js"

// How many requests a minute one client IP may send to each sign-in endpoint.
// A complete sign-in sends at most two to any one of them, so 5 leaves room
// for a burst of reconnects and still stops guessing.
const SIGN_IN_REQUEST_LIMIT = 5

/** Limits the requests to an address where somebody can try a token or a password.
 *  Each limiter keeps its own count. `limiterOptions` go on top of the shared ones. */
export const createSignInLimiter = ({
  resolveClientIp,
  logger,
  logMessage = "oauth_rate_limited",
  ...limiterOptions
}: {
  resolveClientIp: ClientIpResolver
  logger: Logger
  /** The log line for each refused request. */
  logMessage?: "oauth_rate_limited" | "setup_rate_limited" | "dashboard_rate_limited"
} & Partial<
  Pick<Options, "limit" | "message" | "skip" | "skipSuccessfulRequests">
>): RateLimitRequestHandler => {
  return rateLimit({
    windowMs: 60 * 1000,
    limit: SIGN_IN_REQUEST_LIMIT,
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
    // send each limiter's own message unchanged. An object goes out as JSON
    // for an app, a string as HTML for a browser. The query string is
    // stripped from the logged path (authorize carries client_id/state).
    handler: (
      req: Request,
      res: Response,
      _next: NextFunction,
      options: { statusCode: number; message: unknown; limit: unknown },
    ) => {
      const requestPath =
        URL.parse(req.originalUrl, "http://localhost")?.pathname ?? "(unparseable path)"
      logger.warn(logMessage, {
        clientIp: resolveClientIp(req),
        path: requestPath,
        // Tells which limiter refused, because some endpoints also have a
        // lower limit for other sites' pages (oauth-routes.ts).
        limit: options.limit,
      })
      res.status(options.statusCode).send(options.message)
    },
    ...limiterOptions,
  })
}
