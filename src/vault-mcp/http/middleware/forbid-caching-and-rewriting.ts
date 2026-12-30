import type { RequestHandler } from "express"

/** For answers that can hold a code, a token, a secret or a sign-in form.
 *  - `no-store` keeps them out of every cache.
 *  - `no-transform` asks proxies to pass them on unchanged. Cloudflare otherwise replaces
 *    an email address on a page with a placeholder, and the page's own content policy
 *    (renderPageShell) refuses the script that would put the address back. */
export const forbidCachingAndRewriting: RequestHandler = (_req, res, next) => {
  res.set("Cache-Control", "no-store, no-transform")
  next()
}
