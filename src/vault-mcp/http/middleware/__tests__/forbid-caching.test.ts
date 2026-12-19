import { describe, it, expect } from "vitest"
import { forbidCaching } from "../forbid-caching.js"
import { serveWithMiddleware } from "./helpers/serve-with-middleware.js"

describe("forbidCaching", () => {
  it("marks the answer no-store, then hands the request on", async () => {
    const baseUrl = await serveWithMiddleware(forbidCaching)

    const response = await fetch(`${baseUrl}/page`)

    expect({
      status: response.status,
      cacheControl: response.headers.get("cache-control"),
      body: await response.text(),
    }).toEqual({ status: 200, cacheControl: "no-store", body: "page body" })
  })
})
