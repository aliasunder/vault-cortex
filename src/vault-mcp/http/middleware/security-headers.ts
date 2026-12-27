/** The security headers of every response. Each page's content policy is set here and
 *  nowhere else. */

import type { RequestHandler } from "express"

// - `frame-ancestors` stops other sites from showing a page in a frame.
// - `base-uri` stops a `<base>` element that got into a page from sending the page's
//   forms to another site. No page has one of its own.
// - Neither policy here limits scripts or styles, because the consent, sign-ins and
//   setup pages have theirs inline.
const CONTENT_POLICY = "frame-ancestors 'none'; base-uri 'none'"

const SECURITY_HEADERS = {
  // Browsers that predate the frame-ancestors directive read only this header.
  "X-Frame-Options": "DENY",
  "Content-Security-Policy": CONTENT_POLICY,
  "X-Content-Type-Options": "nosniff",
  // Sends no referrer to other sites. no-referrer would also make the consent
  // form's post arrive with `Origin: null`, hiding which site sent it.
  "Referrer-Policy": "same-origin",
  // Keeps search engines from listing the servers people run.
  "X-Robots-Tag": "noindex",
}

const OWNER_PAGE_HEADERS = {
  // Stops a form that got into a page from sending the typed token to another site.
  "Content-Security-Policy": `${CONTENT_POLICY}; form-action 'self'`,
  // Stops a page that opened this one in a new tab from replacing it later with a copy
  // of its own. Browsers apply it only over https and on this computer's own address.
  "Cross-Origin-Opener-Policy": "same-origin",
}

/** For every response, so it goes first in an app. */
export const securityHeaders: RequestHandler = (_req, res, next) => {
  res.set(SECURITY_HEADERS)
  next()
}

/** For the pages only the owner opens, the sign-ins page and the setup page. It goes after
 *  securityHeaders. The consent page and the redirect that follows it must never get these
 *  headers, because apps could then no longer sign in:
 *  - Chrome and Safari apply `form-action` to that redirect too, and it leads to the
 *    app's own address.
 *  - A web app that opened the consent page in a popup would see the popup as closed and
 *    never get its answer. */
export const ownerPageHeaders: RequestHandler = (_req, res, next) => {
  res.set(OWNER_PAGE_HEADERS)
  next()
}
