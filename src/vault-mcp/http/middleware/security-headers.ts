/** The security headers: one set for every response, and a second for the owner's dashboard
 *  and the setup page. A page's scripts, styles and other content have a policy of their own, in
 *  the page itself (page-html.ts). The browser applies that policy and the one in the
 *  headers. */

import type { RequestHandler } from "express"

// - `frame-ancestors` stops other sites from showing a page in a frame.
// - `base-uri` stops an injected `<base>` element from sending a page's forms to another
//   site. No page of this server uses `<base>`.
const SHARED_CONTENT_POLICY = "frame-ancestors 'none'; base-uri 'none'"

const SECURITY_HEADERS = {
  // Browsers that predate the frame-ancestors directive read only this header.
  "X-Frame-Options": "DENY",
  "Content-Security-Policy": SHARED_CONTENT_POLICY,
  "X-Content-Type-Options": "nosniff",
  // Sends no referrer to other sites. no-referrer would also make the consent
  // form's post arrive with `Origin: null`, hiding which site sent it.
  "Referrer-Policy": "same-origin",
  // Keeps search engines from listing the servers people run.
  "X-Robots-Tag": "noindex",
  // Opens a page at its top, where the consent page has the app's name. Safari ignores this
  // header.
  "Document-Policy": "force-load-at-top",
}

const OWNER_PAGE_HEADERS = {
  // Stops an injected form from sending the typed token or password to another site.
  "Content-Security-Policy": `${SHARED_CONTENT_POLICY}; form-action 'self'`,
  // Stops a site that opened one of these pages in a new tab from later loading a copy
  // of its own in that tab. Browsers apply this header only over https and on localhost.
  "Cross-Origin-Opener-Policy": "same-origin",
}

/** For every response, so it goes first in an app. */
export const securityHeaders: RequestHandler = (_req, res, next) => {
  res.set(SECURITY_HEADERS)
  next()
}

/** For the pages that no app opens, the owner's dashboard and the setup page. It goes after
 *  securityHeaders, because its content policy replaces the one set there.
 *
 *  The consent page (`/authorize`) and the answers to its form (`/oauth/decide`) must never
 *  get these headers, because apps could then no longer sign in:
 *  - Chrome and Safari apply `form-action` to the redirect after the form too, and it leads
 *    to the app's own address.
 *  - A web app that opened the consent page in a popup would see the popup as closed and
 *    never get its authorization code. */
export const ownerPageHeaders: RequestHandler = (_req, res, next) => {
  res.set(OWNER_PAGE_HEADERS)
  next()
}
