import type { RequestHandler } from "express"

/** Refuses a request whose method the route does not list with a 405, which
 *  names the methods the route accepts. */
export const allowMethods = (
  allowedMethods: ReadonlyArray<"GET" | "POST" | "OPTIONS">,
): RequestHandler => {
  return (req, res, next) => {
    if (allowedMethods.some((method) => method === req.method)) {
      next()
      return
    }
    res
      .status(405)
      .set("Allow", allowedMethods.join(", "))
      .json({
        error: "method_not_allowed",
        error_description: `The method ${req.method} is not allowed for this endpoint`,
      })
  }
}
