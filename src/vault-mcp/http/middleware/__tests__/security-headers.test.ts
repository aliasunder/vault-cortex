import { describe, it, expect } from "vitest"
import { ownerPageHeaders, securityHeaders } from "../security-headers.js"
import { serveWithMiddleware } from "./helpers/serve-with-middleware.js"

const readPage = async (baseUrl: string): Promise<Record<string, unknown>> => {
  const response = await fetch(`${baseUrl}/page`)
  return {
    status: response.status,
    frameOptions: response.headers.get("x-frame-options"),
    contentSecurityPolicy: response.headers.get("content-security-policy"),
    contentTypeOptions: response.headers.get("x-content-type-options"),
    referrerPolicy: response.headers.get("referrer-policy"),
    robotsTag: response.headers.get("x-robots-tag"),
    documentPolicy: response.headers.get("document-policy"),
    openerPolicy: response.headers.get("cross-origin-opener-policy"),
    body: await response.text(),
  }
}

describe("securityHeaders", () => {
  it("sets the headers that are safe on every response, then hands the request on", async () => {
    const baseUrl = await serveWithMiddleware(securityHeaders)

    expect(await readPage(baseUrl)).toEqual({
      status: 200,
      frameOptions: "DENY",
      contentSecurityPolicy: "frame-ancestors 'none'; base-uri 'none'",
      contentTypeOptions: "nosniff",
      referrerPolicy: "same-origin",
      robotsTag: "noindex",
      documentPolicy: "force-load-at-top",
      openerPolicy: null,
      body: "page body",
    })
  })
})

describe("ownerPageHeaders", () => {
  it("adds the form and opener rules to what securityHeaders set, then hands the request on", async () => {
    const baseUrl = await serveWithMiddleware(securityHeaders, ownerPageHeaders)

    expect(await readPage(baseUrl)).toEqual({
      status: 200,
      frameOptions: "DENY",
      contentSecurityPolicy: "frame-ancestors 'none'; base-uri 'none'; form-action 'self'",
      contentTypeOptions: "nosniff",
      referrerPolicy: "same-origin",
      robotsTag: "noindex",
      documentPolicy: "force-load-at-top",
      openerPolicy: "same-origin",
      body: "page body",
    })
  })
})
