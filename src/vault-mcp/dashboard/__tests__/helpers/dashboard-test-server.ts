/** Serves the dashboard beside the OAuth routes over HTTP, and stands in for the browsers
 *  that open it. */

import { logger } from "../../../../logger.js"
import type { InstallMethod, MemberSecret } from "../../../config.js"
import { startOAuthServer } from "../../../oauth/__tests__/helpers/oauth-test-server.js"
import { createSignInsSection } from "../../../oauth/sign-ins-section.js"
import { createDashboardRoutes } from "../../dashboard-routes.js"
import type { DashboardSection } from "../../dashboard-section.js"

// Built on the documented local-dev placeholder (.gitleaks.toml allowlist).
export const LONG_TOKEN = "local-dev-token".padEnd(32, "-")
export const SHORT_TOKEN = LONG_TOKEN.slice(0, 31)
export const ALEX = { name: "alex", secret: "alex".repeat(10) }

/** An address on https, where a cookie keeps the session, and a local one, where the
 *  browser's storage does. */
export const HTTPS_URL = new URL("https://vault.example")
export const LOCAL_URL = new URL("http://localhost:8000")

export type DashboardTestServer = Awaited<ReturnType<typeof startDashboardServer>>

export const startDashboardServer = async ({
  authToken = LONG_TOKEN,
  // The server refuses to start with members beside a token as short as SHORT_TOKEN.
  memberSecrets = authToken === SHORT_TOKEN ? [] : [ALEX],
  dashboardPassword,
  serverUrl = HTTPS_URL,
  installMethod,
  signInsPageEnabled = true,
  moreSections = [],
  dbPath,
}: {
  authToken?: string
  memberSecrets?: ReadonlyArray<MemberSecret>
  dashboardPassword?: string
  serverUrl?: URL
  installMethod?: InstallMethod | undefined
  signInsPageEnabled?: boolean
  /** Sections that stand before Signed-in apps. */
  moreSections?: ReadonlyArray<DashboardSection>
  /** The database of a server started earlier in the test. */
  dbPath?: string
} = {}) => {
  const server = await startOAuthServer({
    authToken,
    memberSecrets,
    serverUrl,
    ...(dbPath ? { dbPath } : {}),
    mountMoreRoutes: ({ app, oauthProvider, resolveClientIp }) => {
      const signInsSection = createSignInsSection({
        isOn: signInsPageEnabled,
        serverUrl,
        installMethod,
        oauthProvider,
      })
      app.use(
        createDashboardRoutes({
          sections: [...moreSections, signInsSection],
          serverUrl,
          authToken,
          dashboardPassword,
          sessionsStore: oauthProvider.dashboardSessionsStore,
          resolveClientIp,
          logger,
        }),
      )
    },
  })
  return { ...server, serverUrl, password: dashboardPassword ?? authToken }
}

type FormFields = Record<string, string> | string[][]
type RequestOptions = { headers?: Record<string, string>; clientIp?: string }

/** A browser that keeps a session as a real one does: cookies by path on https, and on
 *  http://localhost the ID that the page's script sends. */
export const openBrowser = (server: DashboardTestServer) => {
  const cookies = new Map<string, string>()
  const storage = new Map<"session", string>()

  const keepSession = (response: Response): void => {
    const sessionId = response.headers.get("x-dashboard-session")

    if (sessionId) storage.set("session", sessionId)
    if (sessionId === "") storage.clear()
    for (const line of response.headers.getSetCookie()) {
      const [pair = "", ...attributes] = line.split("; ")
      const path = attributes.find((attribute) => attribute.startsWith("Path="))?.slice(5) ?? "/"

      if (pair.endsWith("=")) cookies.delete(path)
      else cookies.set(path, pair)
    }
  }

  const readSessionHeaders = (path: string): Record<string, string> => {
    const sessionId = storage.get("session")

    if (sessionId) return { "x-dashboard-session": sessionId }
    const sentCookies = [...cookies].filter(([cookiePath]) => path.startsWith(cookiePath))
    return sentCookies.length > 0 ? { cookie: sentCookies.map(([, pair]) => pair).join("; ") } : {}
  }

  const send = async (
    path: string,
    form: FormFields | undefined,
    { headers = {}, clientIp }: RequestOptions,
  ): Promise<Response> => {
    const response = await server.send({
      path,
      ...(form ? { form } : {}),
      headers: { ...readSessionHeaders(path), ...headers },
      ...(clientIp ? { clientIp } : {}),
    })
    keepSession(response)
    return response
  }

  /** Opens an address and follows where it leads. */
  const visit = async (path: string, options: RequestOptions = {}): Promise<Response> => {
    const response = await send(path, undefined, options)
    const location = response.headers.get("location")
    return location ? visit(location, options) : response
  }

  return {
    open: (path: string, options: RequestOptions = {}) => send(path, undefined, options),
    post: (path: string, form: FormFields, options: RequestOptions = {}) => {
      return send(path, form, options)
    },
    /** Sends the sign-in page's form, and returns what the browser shows after a right
     *  password, or the refusal. */
    signIn: async (
      path = "/dashboard",
      { staysSignedIn = false, ...options }: RequestOptions & { staysSignedIn?: boolean } = {},
    ): Promise<Response> => {
      const ticked = staysSignedIn ? { stay_signed_in: "yes" } : {}
      const answer = await send(path, { password: server.password, ...ticked }, options)

      if (answer.status >= 400) return answer
      // On https the answer says where to go, seen from the address that was posted to. At
      // http://localhost it says nothing, and the page's script opens that address again.
      const postedTo = new URL(path, server.serverUrl)
      const next = new URL(answer.headers.get("location") ?? "", postedTo)
      return visit(next.pathname + next.search, options)
    },
    /** What the browser sends as its session at a path, for a request made without it. */
    readSessionHeaders,
  }
}

/** Matches the message above a page. */
const MESSAGE_PATTERN = /role="status">(.*?)<\/div>/

/** What a person sees on an answer: whether it asks for the password, the message and the
 *  page's heading. */
export const readPage = async (response: Response) => {
  const html = await response.text()
  return {
    status: response.status,
    asksForPassword: html.includes('name="password"'),
    message: MESSAGE_PATTERN.exec(html)?.[1]
      ?.split(/<[^>]*>/)
      .join(""),
    heading: /<h1>([^<]*)<\/h1>/.exec(html)?.[1],
  }
}
