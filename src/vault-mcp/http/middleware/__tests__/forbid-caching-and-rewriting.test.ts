import { describe, it, expect } from "vitest"
import { forbidCachingAndRewriting } from "../forbid-caching-and-rewriting.js"
import { serveWithMiddleware } from "./helpers/serve-with-middleware.js"

describe("forbidCachingAndRewriting", () => {
  it("keeps the answer out of caches and unchanged by proxies, then hands the request on", async () => {
    const baseUrl = await serveWithMiddleware(forbidCachingAndRewriting)

    const response = await fetch(`${baseUrl}/page`)

    expect({
      status: response.status,
      cacheControl: response.headers.get("cache-control"),
      body: await response.text(),
    }).toEqual({ status: 200, cacheControl: "no-store, no-transform", body: "page body" })
  })
})
