import { describe, it, expect } from "vitest"
import { securityHeaders } from "../security-headers.js"
import { serveWithMiddleware } from "./helpers/serve-with-middleware.js"

describe("securityHeaders", () => {
  it("sets the framing, sniffing and referrer headers, then hands the request on", async () => {
    const baseUrl = await serveWithMiddleware(securityHeaders)

    const response = await fetch(`${baseUrl}/page`)

    expect({
      status: response.status,
      frameOptions: response.headers.get("x-frame-options"),
      contentSecurityPolicy: response.headers.get("content-security-policy"),
      contentTypeOptions: response.headers.get("x-content-type-options"),
      referrerPolicy: response.headers.get("referrer-policy"),
      body: await response.text(),
    }).toEqual({
      status: 200,
      frameOptions: "DENY",
      contentSecurityPolicy: "frame-ancestors 'none'",
      contentTypeOptions: "nosniff",
      referrerPolicy: "same-origin",
      body: "page body",
    })
  })
})
