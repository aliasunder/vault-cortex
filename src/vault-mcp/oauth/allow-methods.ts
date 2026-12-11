/*
 * MIT License
 *
 * Copyright (c) 2024 Anthropic, PBC
 *
 * Permission is hereby granted, free of charge, to any person obtaining a copy
 * of this software and associated documentation files (the "Software"), to deal
 * in the Software without restriction, including without limitation the rights
 * to use, copy, modify, merge, publish, distribute, sublicense, and/or sell
 * copies of the Software, and to permit persons to whom the Software is
 * furnished to do so, subject to the following conditions:
 *
 * The above copyright notice and this permission notice shall be included in all
 * copies or substantial portions of the Software.
 *
 * THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR
 * IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY,
 * FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE
 * AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER
 * LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM,
 * OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE
 * SOFTWARE.
 *
 * Adapted from `server/auth/middleware/allowedMethods.ts` in
 * @modelcontextprotocol/sdk 1.32.2.
 */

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
