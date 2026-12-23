import type { IncomingHttpHeaders } from "node:http"
import { describe, expect, it } from "vitest"
import { isOtherSiteRequest } from "../is-other-site-request.js"

const SERVER_URL = new URL("https://vault.example.com")
const LOCAL_SERVER_URL = new URL("http://localhost:8000")
const OTHER_ORIGIN = "https://other-site.example"

type RequestCase = { label: string; headers: IncomingHttpHeaders }

// Each header set is what Chrome 155, Firefox 162 or WebKit 27 sent for that
// request, with the page and the server on different sites.
const OTHER_SITE_REQUESTS: RequestCase[] = [
  {
    label: "another site's form or fetch POST",
    headers: { origin: OTHER_ORIGIN, "sec-fetch-site": "cross-site", "sec-fetch-mode": "no-cors" },
  },
  {
    label: "another site's form POST after a click",
    headers: {
      origin: OTHER_ORIGIN,
      "sec-fetch-site": "cross-site",
      "sec-fetch-user": "?1",
      "sec-fetch-dest": "document",
    },
  },
  {
    label: "a sandboxed frame with a hidden origin",
    headers: { origin: "null", "sec-fetch-site": "cross-site" },
  },
  {
    label: "Chrome's WebSocket, with only an Origin",
    headers: { origin: OTHER_ORIGIN },
  },
  {
    label: "a page on a rebound hostname, over http",
    headers: { origin: "http://rebound.example:8000" },
  },
  {
    label: "an image, script or frame",
    headers: { "sec-fetch-site": "cross-site", "sec-fetch-dest": "image" },
  },
  {
    label: "a link prefetch",
    headers: { "sec-fetch-site": "cross-site", "sec-purpose": "prefetch" },
  },
  {
    label: "a speculation-rules prefetch",
    headers: {
      "sec-fetch-site": "none",
      "sec-fetch-dest": "document",
      "sec-purpose": "prefetch",
    },
  },
  {
    label: "a navigation with no click",
    headers: { "sec-fetch-site": "cross-site", "sec-fetch-dest": "document" },
  },
  {
    label: "a frame a script steps back in its history, in Chrome",
    headers: {
      "sec-fetch-site": "cross-site",
      "sec-fetch-user": "?1",
      "sec-fetch-dest": "iframe",
    },
  },
  {
    label: "an image on a sibling subdomain's page",
    headers: { "sec-fetch-site": "same-site", "sec-fetch-dest": "image" },
  },
]

const PERSON_AND_PROGRAM_REQUESTS: RequestCase[] = [
  {
    label: "the server's own form",
    headers: {
      origin: SERVER_URL.origin,
      "sec-fetch-site": "same-origin",
      "sec-fetch-user": "?1",
    },
  },
  {
    // A proxy that adds `Referrer-Policy: no-referrer` hides it.
    label: "the server's form with a hidden origin",
    headers: { origin: "null", "sec-fetch-site": "same-origin" },
  },
  {
    label: "the server's form, no Sec-Fetch headers",
    headers: { origin: SERVER_URL.origin },
  },
  {
    label: "a sign-in opened by a click in a web app",
    headers: {
      "sec-fetch-site": "cross-site",
      "sec-fetch-user": "?1",
      "sec-fetch-dest": "document",
    },
  },
  {
    label: "a sign-in opened by a program or typed",
    headers: { "sec-fetch-site": "none", "sec-fetch-dest": "document" },
  },
  { label: "a program with no browser headers", headers: { accept: "application/json" } },
  { label: "Node's fetch", headers: { "sec-fetch-mode": "cors" } },
]

describe("isOtherSiteRequest", () => {
  it.each(OTHER_SITE_REQUESTS)("is true for $label", ({ headers }) => {
    expect(isOtherSiteRequest({ headers, serverUrl: SERVER_URL })).toBe(true)
  })

  it.each(PERSON_AND_PROGRAM_REQUESTS)("is false for $label", ({ headers }) => {
    expect(isOtherSiteRequest({ headers, serverUrl: SERVER_URL })).toBe(false)
  })

  // A browser sends a navigation to such a name with no header but Host.
  it("is true for a local server reached under another hostname", () => {
    const headers = { host: "rebound.example:8000" }

    expect(isOtherSiteRequest({ headers, serverUrl: LOCAL_SERVER_URL })).toBe(true)
  })

  it.each([{ host: "localhost:8000" }, { host: "127.0.0.1:8000" }, { host: "[::1]:8000" }])(
    "is false for a local server reached as $host",
    ({ host }) => {
      expect(isOtherSiteRequest({ headers: { host }, serverUrl: LOCAL_SERVER_URL })).toBe(false)
    },
  )

  it("is true for a local server when Host is not a valid hostname", () => {
    const headers = { host: "not a hostname" }

    expect(isOtherSiteRequest({ headers, serverUrl: LOCAL_SERVER_URL })).toBe(true)
  })

  it("is false for a local server when the request has no Host", () => {
    expect(isOtherSiteRequest({ headers: {}, serverUrl: LOCAL_SERVER_URL })).toBe(false)
  })

  it("is false for a public server behind a proxy that rewrites Host", () => {
    const headers = { host: "internal-gateway:8000" }

    expect(isOtherSiteRequest({ headers, serverUrl: SERVER_URL })).toBe(false)
  })
})
