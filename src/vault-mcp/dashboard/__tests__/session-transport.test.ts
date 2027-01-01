import { describe, expect, it } from "vitest"
import { serveWithMiddleware } from "../../http/middleware/__tests__/helpers/serve-with-middleware.js"
import { createSessionTransport } from "../session-transport.js"

const COOKIE_PATHS = ["/dashboard", "/oauth/sign-ins"]
const STAYING = { id: "abc", staysSignedIn: true }
const SHORT = { id: "abc", staysSignedIn: false }

/** 30 days, and the minute the server adds because it writes a use down once a minute. */
const THIRTY_DAYS_AND_A_MINUTE_S = 30 * 24 * 60 * 60 + 60

type Transport = ReturnType<typeof createSessionTransport>
type SendStep = (transport: Transport, res: Parameters<Transport["clearSession"]>[0]) => void

/** Serves a page that takes the given step, and returns its session headers. A date in them
 *  reads DATE. */
const readSentHeaders = async (publicUrl: string, step: SendStep) => {
  const transport = createSessionTransport({
    serverUrl: new URL(publicUrl),
    cookiePaths: COOKIE_PATHS,
  })
  const baseUrl = await serveWithMiddleware((_req, res, next) => {
    step(transport, res)
    next()
  })
  const { headers } = await fetch(`${baseUrl}/page`)
  return {
    cookies: headers.getSetCookie().map((line) => line.replace(/Expires=[^;]+/, "Expires=DATE")),
    sessionHeader: headers.get("x-dashboard-session"),
  }
}

/** Serves a page that reads the session IDs, and returns them for a request. */
const readReceivedIds = async (publicUrl: string, headers: Record<string, string>) => {
  const transport = createSessionTransport({
    serverUrl: new URL(publicUrl),
    cookiePaths: COOKIE_PATHS,
  })
  const baseUrl = await serveWithMiddleware((req, res) => {
    res.json(transport.readSessionIds(req))
  })
  const response = await fetch(`${baseUrl}/page`, { headers })
  return response.json()
}

describe("a dashboard on https", () => {
  it("sends a ticked session's cookie once for each address, with an end date", async () => {
    const sent = await readSentHeaders("https://vault.example", (transport, res) => {
      transport.sendNewSession(res, STAYING)
    })

    expect(sent).toEqual({
      cookies: COOKIE_PATHS.map((path) => {
        return `vault_cortex_dashboard=abc; Max-Age=${THIRTY_DAYS_AND_A_MINUTE_S}; Path=${path}; Expires=DATE; HttpOnly; Secure; SameSite=Lax`
      }),
      sessionHeader: null,
    })
  })

  it("sends a session's cookie without an end date when the box was not ticked", async () => {
    const sent = await readSentHeaders("https://vault.example", (transport, res) => {
      transport.sendNewSession(res, SHORT)
      transport.extendSession(res, SHORT)
    })

    expect(sent.cookies).toEqual(
      COOKIE_PATHS.map((path) => {
        return `vault_cortex_dashboard=abc; Path=${path}; HttpOnly; Secure; SameSite=Lax`
      }),
    )
  })

  it("clears the cookie of both addresses, also in an answer that just extended it", async () => {
    const sent = await readSentHeaders("https://vault.example", (transport, res) => {
      transport.extendSession(res, STAYING)
      transport.clearSession(res)
    })

    expect(sent.cookies).toEqual(
      COOKIE_PATHS.map((path) => {
        return `vault_cortex_dashboard=; Path=${path}; Expires=DATE; HttpOnly; Secure; SameSite=Lax`
      }),
    )
  })

  it("names the cookie after the port that PUBLIC_URL has", async () => {
    const sent = await readSentHeaders("https://vault.example:8443", (transport, res) => {
      transport.sendNewSession(res, SHORT)
    })
    const received = await readReceivedIds("https://vault.example:8443", {
      cookie: "vault_cortex_dashboard=other; vault_cortex_dashboard_8443=abc",
    })

    expect(sent.cookies.map((line) => line.split(";")[0])).toEqual([
      "vault_cortex_dashboard_8443=abc",
      "vault_cortex_dashboard_8443=abc",
    ])
    expect(received).toEqual(["abc"])
  })

  it("reads every value under the cookie's name, and never the header", async () => {
    const received = await readReceivedIds("https://vault.example", {
      cookie: "vault_cortex_dashboard=false; theme=dark; vault_cortex_dashboard=abc",
      "x-dashboard-session": "from-the-header",
    })

    expect(received).toEqual(["false", "abc"])
  })
})

describe("a dashboard on http://localhost", () => {
  const PUBLIC_URL = "http://localhost:8000"

  it("sends a new session in a header, and never a cookie", async () => {
    const sent = await readSentHeaders(PUBLIC_URL, (transport, res) => {
      transport.sendNewSession(res, STAYING)
    })

    expect(sent).toEqual({ cookies: [], sessionHeader: "abc" })
  })

  it("sends nothing for a session in use, because the browser keeps no end date", async () => {
    const sent = await readSentHeaders(PUBLIC_URL, (transport, res) => {
      transport.extendSession(res, STAYING)
    })

    expect(sent).toEqual({ cookies: [], sessionHeader: null })
  })

  it("tells the page's script to forget the session with an empty header", async () => {
    const sent = await readSentHeaders(PUBLIC_URL, (transport, res) => {
      transport.clearSession(res)
    })

    expect(sent).toEqual({ cookies: [], sessionHeader: "" })
  })

  it.each([
    { label: "the header", headers: { "x-dashboard-session": "abc" }, ids: ["abc"] },
    { label: "no cookie", headers: { cookie: "vault_cortex_dashboard=abc" }, ids: [] },
    {
      label: "no cookie with the port",
      headers: { cookie: "vault_cortex_dashboard_8000=abc" },
      ids: [],
    },
  ])("reads $label", async ({ headers, ids }) => {
    expect(await readReceivedIds(PUBLIC_URL, { ...headers })).toEqual(ids)
  })
})
