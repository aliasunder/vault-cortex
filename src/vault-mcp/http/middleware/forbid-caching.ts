import type { RequestHandler } from "express"

/** Keeps every answer of the routes it guards out of caches, for answers that
 *  can hold a code, a token, a secret or a sign-in form. */
export const forbidCaching: RequestHandler = (_req, res, next) => {
  res.set("Cache-Control", "no-store")
  next()
}
