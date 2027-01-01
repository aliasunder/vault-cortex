import type { RequestHandler } from "express"
import type { Logger } from "../../../logger.js"
import type { ClientIpResolver } from "../client-ip.js"
import { isOtherSiteRequest } from "../utils/is-other-site-request.js"

/** Refuses a form that a page on another origin sent, another port of this computer
 *  included. For the forms only the server's own pages post: the consent form and those
 *  of the dashboard. */
export const refuseOtherSitePages = ({
  serverUrl,
  resolveClientIp,
  logger,
  logMessage,
}: {
  serverUrl: URL
  resolveClientIp: ClientIpResolver
  logger: Logger
  /** The log line for each refused request. */
  logMessage: "oauth_origin_rejected" | "dashboard_origin_rejected"
}): RequestHandler => {
  return (req, res, next) => {
    if (!isOtherSiteRequest({ headers: req.headers, serverUrl })) {
      next()
      return
    }
    logger.warn(logMessage, {
      clientIp: resolveClientIp(req),
      origin: req.headers.origin,
    })
    res.status(403).send("This form can only be sent from this server's own page.")
  }
}
