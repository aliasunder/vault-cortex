import Database from "better-sqlite3"
import { once } from "node:events"
import { request } from "node:http"
import { text } from "node:stream/consumers"
import { describe, expect, it, onTestFinished, vi } from "vitest"
import { recordingLogger, type LogCall } from "../../../__tests__/helpers/recording-logger.js"
import type { InstallMethod } from "../../config.js"
import type { DashboardSection, SectionRequest } from "../dashboard-section.js"
import { STORAGE_SESSION_SCRIPT } from "../utils/storage-session-script.js"
import {
  ALEX,
  HTTPS_URL,
  LOCAL_URL,
  LONG_TOKEN,
  openBrowser,
  readPage,
  SHORT_TOKEN,
  startDashboardServer,
  type DashboardTestServer,
} from "./helpers/dashboard-test-server.js"

const PASSWORD = "dashboard".repeat(4)
const VISITOR_IP = "203.0.113.7"
const SIGN_INS = "/dashboard/sign-ins"
const FORMER_SIGN_INS = "/oauth/sign-ins"
const MINUTE_MS = 60 * 1000
const DAY_MS = 24 * 60 * MINUTE_MS

const WRONG_PASSWORD =
  "The password was wrong. Try again. If you set a DASHBOARD_PASSWORD, only that one opens the dashboard. A person's own secret never does."
const NOTHING_DONE = "Nothing was done, because you are not signed in. Sign in, then try again."
const SESSION_ENDED = "Your sign-in on this browser has ended. Sign in again."

const signInPage = (params: { status: number; message?: string }) => ({
  status: params.status,
  asksForPassword: true,
  message: params.message,
  heading: "Vault Cortex dashboard",
})

/** Makes each statement of one kind on the sessions fail as it does on a full disk. */
const fillDiskFor = (statement: "INSERT" | "UPDATE" | "DELETE", dbPath: string): void => {
  const db = new Database(dbPath)
  db.exec(`
    CREATE TRIGGER disk_is_full BEFORE ${statement} ON dashboard_sessions
    BEGIN SELECT RAISE(FAIL, 'database or disk is full'); END
  `)
  db.close()
}

const SIGN_INS_PAGE = {
  status: 200,
  asksForPassword: false,
  message: undefined,
  heading: "Signed-in apps",
}

const freezeClock = (): number => {
  vi.useFakeTimers({ toFake: ["Date"] })
  onTestFinished(() => {
    vi.useRealTimers()
  })
  return Date.now()
}

/** A section with views below its address, a search and one form that leads on to another
 *  address, such as a list of notes has. */
const createNotesSection = (changedFields: Partial<DashboardSection> = {}) => {
  const requests: Array<Pick<SectionRequest, "subPath" | "formFields"> & { query: string }> = []
  const section: DashboardSection = {
    slug: "notes",
    isOn: true,
    name: "Notes",
    title: "Notes by day",
    style: ".note{margin:0}",
    scripts: ["document.querySelectorAll('.note');"],
    answer: ({ sectionPath, subPath, query, formFields }) => {
      requests.push({ subPath, query: query.toString(), formFields })

      if (subPath === "/missing") return { kind: "not_found" }
      if (formFields?.action === "restore") {
        return { kind: "redirect", path: `${sectionPath}/restored` }
      }
      if (formFields) return { kind: "invalid_form" }
      return { kind: "page", bodyHtml: `<h1>Notes at ${subPath}</h1>` }
    },
    ...changedFields,
  }
  return { section, requests }
}

/** Every row of every table, but for the last use of the dashboard's sessions. */
const readDatabase = ({ dbPath }: DashboardTestServer) => {
  const db = new Database(dbPath, { readonly: true })
  const tables = db
    .prepare<[], { name: string }>("SELECT name FROM sqlite_master WHERE type = 'table'")
    .all()
    .map(({ name }) => {
      const columns = name === "dashboard_sessions" ? "session_key, stays_signed_in" : "*"
      return [name, db.prepare(`SELECT ${columns} FROM ${name}`).all()]
    })
  db.close()
  return Object.fromEntries(tables)
}

describe("signing in to the dashboard", () => {
  it.each([
    { label: "MCP_AUTH_TOKEN while no password is set", settings: {} },
    { label: "DASHBOARD_PASSWORD once it is set", settings: { dashboardPassword: PASSWORD } },
  ])("takes $label", async ({ settings }) => {
    const browser = openBrowser(await startDashboardServer(settings))

    const signedIn = await readPage(await browser.signIn(SIGN_INS))
    const reloaded = await readPage(await browser.open(SIGN_INS))

    expect([signedIn, reloaded]).toEqual([SIGN_INS_PAGE, SIGN_INS_PAGE])
  })

  it("takes a password that was copied over two lines", async () => {
    const browser = openBrowser(await startDashboardServer())

    const answer = await browser.post(SIGN_INS, {
      password: ` ${LONG_TOKEN.slice(0, 20)}\n${LONG_TOKEN.slice(20)} `,
    })

    expect(answer.status).toBe(303)
    expect(await readPage(await browser.open(SIGN_INS))).toEqual(SIGN_INS_PAGE)
  })

  it.each([
    { label: "a wrong password", form: { password: "wrong" } },
    { label: "a member's secret", form: { password: ALEX.secret } },
    { label: "MCP_AUTH_TOKEN, while a password is set", form: { password: LONG_TOKEN } },
    { label: "an empty password", form: { password: "" } },
    {
      label: "the right password sent twice",
      form: [
        ["password", PASSWORD],
        ["password", PASSWORD],
      ],
    },
  ])("refuses $label", async ({ form }) => {
    const server = await startDashboardServer({ dashboardPassword: PASSWORD })
    const browser = openBrowser(server)

    const answer = await browser.post(SIGN_INS, form)

    expect(answer.headers.getSetCookie()).toEqual([])
    expect(await readPage(answer)).toEqual(signInPage({ status: 403, message: WRONG_PASSWORD }))
    expect(await readPage(await browser.open(SIGN_INS))).toEqual(signInPage({ status: 200 }))
    expect(readDatabase(server).dashboard_sessions).toEqual([])
  })

  it("takes nothing but a form", async () => {
    const server = await startDashboardServer()

    const answer = await server.send({ path: SIGN_INS, json: { password: LONG_TOKEN } })

    expect(await readPage(answer)).toEqual(signInPage({ status: 401, message: NOTHING_DONE }))
  })

  it("carries out nothing that is sent together with the password", async () => {
    const { section, requests } = createNotesSection()
    const server = await startDashboardServer({ moreSections: [section] })
    const browser = openBrowser(server)
    const actionWithPassword = { password: LONG_TOKEN, action: "restore" }

    const signedOutAnswer = await browser.post("/dashboard/notes", actionWithPassword)
    const signedInAnswer = await browser.post("/dashboard/notes", actionWithPassword)

    expect([signedOutAnswer.status, signedInAnswer.status]).toEqual([303, 303])
    expect(requests).toEqual([])
  })

  // Safari sends the form again when the page it led to is reloaded. With a page of the
  // dashboard as the answer, a reload would sign in a browser that was signed out since.
  it.each([
    {
      way: "on https",
      serverUrl: HTTPS_URL,
      answer: { status: 303, body: "See Other. Redirecting to #signed-in" },
    },
    { way: "at http://localhost", serverUrl: LOCAL_URL, answer: { status: 204, body: "" } },
  ])("answers a right password with no page $way", async ({ serverUrl, answer }) => {
    const server = await startDashboardServer({ serverUrl })

    const response = await openBrowser(server).post(SIGN_INS, { password: LONG_TOKEN })

    expect({ status: response.status, body: await response.text() }).toEqual(answer)
  })

  // A browser resolves it against the address it posted to, so it can name no other server.
  it.each([
    { target: `${SIGN_INS}?find=a%26b&page=2` },
    { target: "http://other.example/dashboard/x" },
    { target: "/dashboard/..//other.example/x" },
  ])("repeats nothing of $target in the address it leads to", async ({ target }) => {
    const { baseUrl } = await startDashboardServer()
    const { hostname, port } = new URL(baseUrl)

    // Node's fetch takes only the path of an address, so this request is made without it.
    const signIn = request({
      hostname,
      port,
      method: "POST",
      path: target,
      headers: { "content-type": "application/x-www-form-urlencoded" },
    })
    signIn.end(new URLSearchParams({ password: LONG_TOKEN }).toString())
    const [response] = await once(signIn, "response")
    response.resume()

    expect({ status: response.statusCode, location: response.headers.location }).toEqual({
      status: 303,
      location: "#signed-in",
    })
  })

  it("logs the client's address and how long the browser stays, never what was typed", async () => {
    const logs: LogCall[] = []
    const server = await startDashboardServer({ dashboardPassword: PASSWORD })
    const browser = openBrowser(server)
    recordingLogger(logs)
    const fromVisitor = { clientIp: VISITOR_IP }

    await browser.post(SIGN_INS, { password: "typed-by-mistake" }, fromVisitor)
    await browser.signIn(SIGN_INS, { ...fromVisitor, staysSignedIn: true })
    await browser.open(SIGN_INS, fromVisitor)
    await browser.post("/dashboard/sign-out", { action: "sign_out_here" }, fromVisitor)
    await browser.signIn(SIGN_INS, fromVisitor)
    await browser.post("/dashboard/sign-out", { action: "sign_out_everywhere" }, fromVisitor)

    const data = { component: "dashboard-routes", clientIp: VISITOR_IP }
    expect(logs).toEqual([
      { level: "warn", message: "dashboard_bad_password", data },
      { level: "info", message: "dashboard_signed_in", data: { ...data, staysSignedIn: true } },
      { level: "info", message: "dashboard_signed_out", data },
      { level: "info", message: "dashboard_signed_in", data: { ...data, staysSignedIn: false } },
      { level: "info", message: "dashboard_signed_out_everywhere", data },
    ])
  })
})

describe("what a visitor sees before signing in", () => {
  const ADDRESSES = [
    "/dashboard",
    "/dashboard/sign-ins",
    "/dashboard/notes",
    "/dashboard/notes/7?find=plan",
    "/dashboard/made-up",
    "/dashboard/100%",
    "/dashboard/sign-out",
    "/oauth/sign-ins",
    "/oauth/sign-ins/sign-out",
  ]

  const readAnswers = async (params: Parameters<typeof startDashboardServer>[0]) => {
    const server = await startDashboardServer(params)
    const responses = await Promise.all(ADDRESSES.map((path) => server.send({ path })))
    return Promise.all(
      responses.map(async (response) => ({ status: response.status, html: await response.text() })),
    )
  }

  it("is one page at every address, whichever sections are on and however it is installed", async () => {
    const sectionsAndInstalls = [
      { moreSections: [createNotesSection().section] },
      { moreSections: [createNotesSection({ isOn: false }).section] },
      ...(["render", "railway", "aws", "cli", "compose"] satisfies InstallMethod[]).map(
        (installMethod) => ({ moreSections: [createNotesSection().section], installMethod }),
      ),
      { moreSections: [createNotesSection().section], dashboardPassword: PASSWORD },
      { moreSections: [createNotesSection().section], authToken: SHORT_TOKEN },
    ]

    const answers = (await Promise.all(sectionsAndInstalls.map(readAnswers))).flat()

    const [firstAnswer] = answers
    expect(firstAnswer?.html).toContain('name="password"')
    expect(answers).toEqual(answers.map(() => firstAnswer))
  })

  it("names no app, no person and no section", async () => {
    const server = await startDashboardServer()
    await server.obtainRefreshGrant(await server.registerClient(undefined, "Laptop App"))

    const html = await (await server.send({ path: SIGN_INS })).text()

    expect(html).toContain('name="password"')
    expect(["Laptop App", "alex", "Signed-in apps"].filter((name) => html.includes(name))).toEqual(
      [],
    )
  })

  // The page's script reads that origin, to move a visitor off another address before a
  // password is typed there.
  it("names the server's own origin on every answer that asks for the password", async () => {
    const browser = openBrowser(await startDashboardServer())
    const responses = [await browser.open(SIGN_INS)]

    for (const _attempt of Array.from({ length: 6 })) {
      const wrongPassword = { password: "wrong" }
      responses.push(await browser.post(SIGN_INS, wrongPassword, { clientIp: VISITOR_IP }))
    }

    const answers = await Promise.all(
      responses.map(async (response) => ({
        status: response.status,
        origin: / data-server-origin="([^"]*)"/.exec(await response.text())?.[1],
      })),
    )
    expect(answers).toEqual(
      [200, 403, 403, 403, 403, 403, 429].map((status) => ({
        status,
        origin: "https://vault.example",
      })),
    )
  })

  it("shows the sign-in page after a click on another site in Safari", async () => {
    const server = await startDashboardServer()

    const response = await server.send({
      path: SIGN_INS,
      headers: { "sec-fetch-site": "cross-site", "sec-fetch-dest": "document" },
    })

    expect(await readPage(response)).toEqual(signInPage({ status: 200 }))
  })

  it.each([
    { path: "/dashboard/sign-ins/x?y=1", ownAddress: "http://localhost:8000/dashboard" },
    { path: FORMER_SIGN_INS, ownAddress: "http://localhost:8000/oauth/sign-ins" },
  ])(
    "leads to $ownAddress when a local server is opened under another host name",
    async ({ path, ownAddress }) => {
      const { baseUrl } = await startDashboardServer({ serverUrl: LOCAL_URL })

      // Node's fetch sends its own Host, so this request is made without it.
      const [response] = await once(
        request(new URL(path, baseUrl), { headers: { host: "192.168.1.20:8000" } }).end(),
        "response",
      )

      const html = await text(response)
      expect(response.statusCode).toBe(403)
      expect(html).toContain(`<a href="${ownAddress}">${ownAddress}</a>`)
      expect(html).not.toContain('name="password"')
    },
  )
})

describe("the two ways a browser keeps its session", () => {
  it("one sign-in on https opens both addresses, and a session in the header opens none", async () => {
    const server = await startDashboardServer({ serverUrl: HTTPS_URL })
    const browser = openBrowser(server)

    const signedIn = await browser.post(SIGN_INS, { password: LONG_TOKEN })

    expect(signedIn.headers.get("x-dashboard-session")).toBeNull()
    expect(await readPage(await browser.open(SIGN_INS))).toEqual(SIGN_INS_PAGE)
    expect(await readPage(await browser.open(FORMER_SIGN_INS))).toEqual(SIGN_INS_PAGE)
    const sessionId = browser.readSessionHeaders(SIGN_INS).cookie?.split("=")[1] ?? "(no ID)"
    const withHeader = await server.send({
      path: SIGN_INS,
      headers: { "x-dashboard-session": sessionId },
    })
    expect(await readPage(withHeader)).toEqual(signInPage({ status: 200 }))
  })

  it("no answer at http://localhost sets a cookie, and a session in a cookie opens nothing", async () => {
    const server = await startDashboardServer({ serverUrl: LOCAL_URL })
    const browser = openBrowser(server)

    const answers = [
      await browser.post(SIGN_INS, { password: LONG_TOKEN, stay_signed_in: "yes" }),
      await browser.open(SIGN_INS),
      await browser.open("/dashboard"),
      await browser.open("/dashboard/made-up"),
    ]
    const sessionId = browser.readSessionHeaders(SIGN_INS)["x-dashboard-session"] ?? "(no ID)"
    const withCookie = await server.send({
      path: SIGN_INS,
      headers: {
        cookie: `vault_cortex_dashboard=${sessionId}; vault_cortex_dashboard_8000=${sessionId}`,
      },
    })
    answers.push(await browser.post("/dashboard/sign-out", { action: "sign_out_here" }))

    expect(answers.map(({ status }) => status)).toEqual([204, 200, 303, 404, 200])
    expect(answers.flatMap(({ headers }) => headers.getSetCookie())).toEqual([])
    expect(await readPage(withCookie)).toEqual(signInPage({ status: 200 }))
  })

  it.each([
    {
      way: "on https no page needs a script for it",
      serverUrl: HTTPS_URL,
      noScriptText: undefined,
    },
    {
      way: "at http://localhost the page brings the script, and says so to a browser without scripts",
      serverUrl: LOCAL_URL,
      noScriptText:
        "The dashboard needs JavaScript at this address. Turn it on in your browser, then reload this page.",
    },
  ])("$way", async ({ serverUrl, noScriptText }) => {
    const server = await startDashboardServer({ serverUrl })

    const html = await (await server.send({ path: SIGN_INS })).text()

    expect(html).toContain('name="password"')
    expect({
      bringsScript: html.includes(STORAGE_SESSION_SCRIPT),
      noScriptText: /<noscript><div class="error">([^<]*)<\/div><\/noscript>/.exec(html)?.[1],
    }).toEqual({ bringsScript: serverUrl === LOCAL_URL, noScriptText })
  })

  it.each([
    {
      label: "on https",
      serverUrl: HTTPS_URL,
      noticeText:
        "The password was right, but this browser didn't keep your sign-in. Allow cookies for this address, or open the dashboard at https://vault.example. Then sign in again.",
    },
    {
      label: "at http://localhost",
      serverUrl: LOCAL_URL,
      noticeText:
        "This browser blocks site data at this address, so it can't keep your sign-in. Allow it in the browser's settings, then reload this page.",
    },
  ])(
    "the sign-in page holds, hidden, what to do when the browser keeps no sign-in $label",
    async ({ serverUrl, noticeText }) => {
      const server = await startDashboardServer({ serverUrl })

      const html = await (await server.send({ path: SIGN_INS })).text()

      const hiddenTexts = html.matchAll(/<div class="error"[^>]* hidden>([^<]*)<\/div>/g)
      expect([...hiddenTexts].map(([, text]) => text)).toEqual([noticeText])
    },
  )

  it("a false cookie that is sent first keeps nobody out", async () => {
    const server = await startDashboardServer()
    const browser = openBrowser(server)
    await browser.signIn(SIGN_INS)
    const { cookie } = browser.readSessionHeaders(SIGN_INS)

    const answer = await server.send({
      path: SIGN_INS,
      headers: { cookie: `vault_cortex_dashboard=false; ${cookie}` },
    })

    expect(await readPage(answer)).toEqual(SIGN_INS_PAGE)
  })

  it("moves the cookie's end date on while the browser is in use", async () => {
    const signedInAt = freezeClock()
    const browser = openBrowser(await startDashboardServer())
    await browser.signIn(SIGN_INS, { staysSignedIn: true })

    vi.setSystemTime(signedInAt + 20 * DAY_MS)
    const onDay20 = await browser.open(SIGN_INS)
    const momentsLater = await browser.open(SIGN_INS)
    vi.setSystemTime(signedInAt + 50 * DAY_MS)
    const onDay50 = await browser.open(SIGN_INS)

    const endDates = onDay20.headers.getSetCookie().map((line) => /Expires=([^;]+)/.exec(line)?.[1])
    const thirtyDaysAndAMinuteLater = new Date(signedInAt + 50 * DAY_MS + MINUTE_MS).toUTCString()
    expect(endDates).toEqual([thirtyDaysAndAMinuteLater, thirtyDaysAndAMinuteLater])
    expect(momentsLater.headers.getSetCookie()).toEqual([])
    expect(onDay50.status).toBe(200)
  })

  it("stays signed in over a restart with the same values", async () => {
    const first = await startDashboardServer({ dashboardPassword: PASSWORD })
    const browser = openBrowser(first)
    await browser.signIn(SIGN_INS)
    const headers = browser.readSessionHeaders(SIGN_INS)

    const restarted = await startDashboardServer({
      dashboardPassword: PASSWORD,
      dbPath: first.dbPath,
    })
    const withNewPassword = await startDashboardServer({
      dashboardPassword: "another".repeat(5),
      dbPath: first.dbPath,
    })

    expect(await readPage(await restarted.send({ path: SIGN_INS, headers }))).toEqual(SIGN_INS_PAGE)
    expect(await readPage(await withNewPassword.send({ path: SIGN_INS, headers }))).toEqual(
      signInPage({ status: 401, message: SESSION_ENDED }),
    )
  })

  it("still opens a page when the disk is full", async () => {
    const signedInAt = freezeClock()
    const logs: LogCall[] = []
    const server = await startDashboardServer()
    const browser = openBrowser(server)
    await browser.signIn(SIGN_INS)
    fillDiskFor("UPDATE", server.dbPath)
    vi.setSystemTime(signedInAt + 2 * MINUTE_MS)
    recordingLogger(logs)

    const answer = await browser.open(SIGN_INS, { clientIp: VISITOR_IP })

    expect(await readPage(answer)).toEqual(SIGN_INS_PAGE)
    expect(logs).toEqual([
      {
        level: "error",
        message: "dashboard_use_not_saved",
        data: {
          component: "dashboard-routes",
          clientIp: VISITOR_IP,
          error: "[SqliteError]: database or disk is full",
        },
      },
    ])
  })
})

describe.each([
  { way: "on https", serverUrl: HTTPS_URL },
  { way: "at http://localhost", serverUrl: LOCAL_URL },
])("a full disk $way", ({ serverUrl }) => {
  const FAILURE_PAGE = {
    status: 500,
    asksForPassword: false,
    message: undefined,
    heading: "That didn't work",
  }

  it("leaves a right password without a session, and a page says so", async () => {
    const logs: LogCall[] = []
    const server = await startDashboardServer({ serverUrl })
    const browser = openBrowser(server)
    fillDiskFor("INSERT", server.dbPath)
    recordingLogger(logs)

    const answer = await browser.signIn(SIGN_INS, { clientIp: VISITOR_IP })

    expect(answer.headers.getSetCookie()).toEqual([])
    expect(answer.headers.get("x-dashboard-session")).toBeNull()
    expect(await readPage(answer)).toEqual(FAILURE_PAGE)
    expect(logs).toEqual([
      {
        level: "error",
        message: "dashboard_request_failed",
        data: {
          component: "dashboard-routes",
          clientIp: VISITOR_IP,
          method: "POST",
          path: SIGN_INS,
          error: "[SqliteError]: database or disk is full",
          stack: expect.stringContaining("SqliteError: database or disk is full"),
        },
      },
    ])
  })

  it("keeps every browser signed in when signing out can't be saved, and a page says so", async () => {
    const server = await startDashboardServer({ serverUrl })
    const browser = openBrowser(server)
    await browser.signIn(SIGN_INS)
    fillDiskFor("DELETE", server.dbPath)

    const answer = await browser.post("/dashboard/sign-out", { action: "sign_out_everywhere" })

    expect(await readPage(answer)).toEqual(FAILURE_PAGE)
    expect(await readPage(await browser.open(SIGN_INS))).toEqual(SIGN_INS_PAGE)
  })
})

describe.each([
  { way: "on https", serverUrl: HTTPS_URL },
  { way: "at http://localhost", serverUrl: LOCAL_URL },
])("signing out $way", ({ serverUrl }) => {
  const SIGNED_OUT = {
    status: 200,
    asksForPassword: false,
    message: undefined,
    heading: "Signed out",
  }

  it.each([
    { base: "/dashboard", otherAddress: FORMER_SIGN_INS },
    { base: FORMER_SIGN_INS, otherAddress: SIGN_INS },
  ])("at $base ends this browser's session at both addresses", async ({ base, otherAddress }) => {
    const server = await startDashboardServer({ serverUrl })
    const [phone, laptop] = [openBrowser(server), openBrowser(server)]
    await phone.signIn(SIGN_INS)
    await laptop.signIn(SIGN_INS)
    const sentBefore = phone.readSessionHeaders(otherAddress)

    const signOutPage = await readPage(await phone.open(`${base}/sign-out`))
    const signedOut = await phone.post(`${base}/sign-out`, { action: "sign_out_here" })

    expect(signOutPage.heading).toBe("Sign out of the dashboard")
    expect(await signedOut.clone().text()).toContain("This browser is signed out of the dashboard.")
    expect(await readPage(signedOut)).toEqual(SIGNED_OUT)
    // The browser has forgotten its session, and the server too.
    expect(phone.readSessionHeaders(SIGN_INS)).toEqual({})
    expect(phone.readSessionHeaders(FORMER_SIGN_INS)).toEqual({})
    const withOldSession = await server.send({ path: otherAddress, headers: sentBefore })
    expect(withOldSession.status).toBe(401)
    expect(await readPage(await laptop.open(SIGN_INS))).toEqual(SIGN_INS_PAGE)
  })

  it("everywhere ends the session of every browser", async () => {
    const server = await startDashboardServer({ serverUrl })
    const [phone, laptop] = [openBrowser(server), openBrowser(server)]
    await phone.signIn(SIGN_INS, { staysSignedIn: true })
    await laptop.signIn(SIGN_INS, { staysSignedIn: true })

    const signedOut = await phone.post("/dashboard/sign-out", { action: "sign_out_everywhere" })

    expect(await signedOut.clone().text()).toContain("Every browser is signed out")
    expect(await readPage(signedOut)).toEqual(SIGNED_OUT)
    expect(phone.readSessionHeaders(SIGN_INS)).toEqual({})
    expect(readDatabase(server).dashboard_sessions).toEqual([])
    expect(await readPage(await laptop.open(SIGN_INS))).toEqual(
      signInPage({ status: 401, message: SESSION_ENDED }),
    )
    // Its browser has forgotten the session with that answer, so the reason shows once.
    expect(await readPage(await laptop.open(SIGN_INS))).toEqual(signInPage({ status: 200 }))
  })

  // The section can't import the name of the action from the dashboard above it.
  it("everywhere works from the help for a lost device", async () => {
    const server = await startDashboardServer({ serverUrl })
    const [desktop, phone] = [openBrowser(server), openBrowser(server)]
    await phone.signIn(SIGN_INS, { staysSignedIn: true })
    const listHtml = await (await desktop.signIn(SIGN_INS)).text()
    const [, address = "", action = ""] =
      /<form method="POST" action="([^"]+)"><button type="submit" name="action" value="([^"]+)"[^>]*>Sign out on every browser</.exec(
        listHtml,
      ) ?? []

    const signedOut = await desktop.post(address, { action })

    const signedOutHtml = await signedOut.text()
    expect(signedOutHtml).toContain("Every browser is signed out of the dashboard.")
    expect(await readPage(await phone.open(SIGN_INS))).toEqual(
      signInPage({ status: 401, message: SESSION_ENDED }),
    )
  })

  it("everywhere says that a saved password still opens the dashboard", async () => {
    const server = await startDashboardServer({ serverUrl })
    const [phone, laptop] = [openBrowser(server), openBrowser(server)]
    await phone.signIn(SIGN_INS)
    await laptop.signIn(SIGN_INS)

    const pages = [
      await laptop.post("/dashboard/sign-out", { action: "sign_out_here" }),
      await phone.post("/dashboard/sign-out", { action: "sign_out_everywhere" }),
    ]

    const htmls = await Promise.all(pages.map((page) => page.text()))
    const note =
      "<p>If a lost device could have saved your password, change your <code>DASHBOARD_PASSWORD</code>, or your <code>MCP_AUTH_TOKEN</code> if you set none. Until then the device can sign in again.</p>"
    expect(htmls.map((html) => html.includes(note))).toEqual([false, true])
  })

  it("refuses a form that names neither button, and keeps the browser signed in", async () => {
    const browser = openBrowser(await startDashboardServer({ serverUrl }))
    await browser.signIn(SIGN_INS)

    const answer = await browser.post("/dashboard/sign-out", { action: "made_up" })

    expect({ status: answer.status, body: await answer.text() }).toEqual({
      status: 400,
      body: "Invalid form submission.",
    })
    expect(await readPage(await browser.open(SIGN_INS))).toEqual(SIGN_INS_PAGE)
  })
})

describe("a form and the session it comes with", () => {
  it("carries out nothing without a session, and nothing after signing in again", async () => {
    const { section, requests } = createNotesSection()
    const server = await startDashboardServer({ moreSections: [section] })
    const browser = openBrowser(server)
    await browser.signIn("/dashboard/notes")
    const otherBrowser = openBrowser(server)
    await otherBrowser.signIn("/dashboard/notes")
    await otherBrowser.post("/dashboard/sign-out", { action: "sign_out_everywhere" })
    requests.length = 0

    const refused = await browser.post("/dashboard/notes?find=plan", { action: "restore" })
    const signedIn = await browser.signIn("/dashboard/notes?find=plan")

    expect(await readPage(refused)).toEqual(signInPage({ status: 401, message: NOTHING_DONE }))
    expect((await readPage(signedIn)).heading).toBe("Notes at /")
    expect(requests).toEqual([{ subPath: "/", query: "find=plan", formFields: undefined }])
  })

  it("finishes an action whose session ends meanwhile, and refuses the next one", async () => {
    const action = Promise.withResolvers<undefined>()
    const finished: string[] = []
    const { section } = createNotesSection({
      answer: async ({ formFields }) => {
        if (formFields) {
          await action.promise
          finished.push("restore")
        }
        return { kind: "page", bodyHtml: "<h1>Notes</h1>" }
      },
    })
    const server = await startDashboardServer({ moreSections: [section] })
    const [phone, laptop] = [openBrowser(server), openBrowser(server)]
    await phone.signIn("/dashboard/notes")
    await laptop.signIn("/dashboard/notes")

    const running = phone.post("/dashboard/notes", { action: "restore" })
    await laptop.post("/dashboard/sign-out", { action: "sign_out_everywhere" })
    action.resolve(undefined)
    const answer = await running
    const next = await phone.post("/dashboard/notes", { action: "restore" })

    expect([answer.status, next.status]).toEqual([200, 401])
    expect(finished).toEqual(["restore"])
  })

  it.each([
    { label: "another site", serverUrl: HTTPS_URL, origin: "https://other.example" },
    { label: "another port of localhost", serverUrl: LOCAL_URL, origin: "http://localhost:9000" },
  ])("is refused from $label, though its session is real", async ({ serverUrl, origin }) => {
    const { section, requests } = createNotesSection()
    const browser = openBrowser(await startDashboardServer({ serverUrl, moreSections: [section] }))
    await browser.signIn("/dashboard/notes")
    requests.length = 0

    const answers = [
      await browser.post("/dashboard/notes", { action: "restore" }, { headers: { origin } }),
      await browser.post(
        "/dashboard/sign-out",
        { action: "sign_out_everywhere" },
        { headers: { origin } },
      ),
    ]

    const bodies = await Promise.all(
      answers.map(async (answer) => ({ status: answer.status, body: await answer.text() })),
    )
    const refusal = {
      status: 403,
      body: "This form can only be sent from this server's own page.",
    }
    expect(bodies).toEqual([refusal, refusal])
    expect(requests).toEqual([])
    expect((await readPage(await browser.open("/dashboard/notes"))).heading).toBe("Notes at /")
  })

  it("is logged when it comes from another site, with the client's address", async () => {
    const logs: LogCall[] = []
    const browser = openBrowser(await startDashboardServer())
    recordingLogger(logs)
    const origin = "https://other.example"

    await browser.post(SIGN_INS, { action: "x" }, { clientIp: VISITOR_IP, headers: { origin } })

    const data = { component: "dashboard-routes", clientIp: VISITOR_IP, origin }
    expect(logs).toEqual([{ level: "warn", message: "dashboard_origin_rejected", data }])
  })

  // The order of the checks: first where the form comes from, then its size, then the limit.
  it("is refused for where it comes from before it is read", async () => {
    const browser = openBrowser(await startDashboardServer())
    const tooLarge = { password: "x".repeat(16 * 1024 + 1) }

    const fromElsewhere = await browser.post(SIGN_INS, tooLarge, {
      headers: { origin: "https://other.example" },
    })
    const fromHere = await browser.post(SIGN_INS, tooLarge)

    expect([fromElsewhere.status, fromHere.status]).toEqual([403, 413])
  })

  it("is refused for its size before it is counted, and before its action is carried out", async () => {
    const { section, requests } = createNotesSection()
    const browser = openBrowser(await startDashboardServer({ moreSections: [section] }))
    await browser.signIn("/dashboard/notes")
    requests.length = 0
    const unpaddedBytes = new URLSearchParams({ action: "restore", padding: "" }).toString().length
    const padToBytes = (formBytes: number) => ({
      action: "restore",
      padding: "x".repeat(formBytes - unpaddedBytes),
    })

    const tooLarge = await browser.post("/dashboard/notes", padToBytes(16 * 1024 + 1))
    const requestsAfterRefusal = requests.length
    const largest = await browser.post("/dashboard/notes", padToBytes(16 * 1024))

    expect([tooLarge.status, tooLarge.headers.get("ratelimit-limit")]).toEqual([413, null])
    expect(requestsAfterRefusal).toBe(0)
    expect(largest.status).toBe(303)
  })
})

describe("the limit on wrong passwords", () => {
  const FIVE_ADDRESSES = [
    "/dashboard",
    SIGN_INS,
    "/dashboard/made-up",
    "/dashboard/sign-out",
    FORMER_SIGN_INS,
  ]
  const RATE_LIMIT_HEADERS = ["ratelimit-policy", "ratelimit-limit", "ratelimit-remaining"]
  const fromOneAddress = { clientIp: VISITOR_IP }

  /** Sends a wrong password to each of five addresses and one more, all from one client, and
   *  returns what that visitor sees. */
  const useUpLimit = async (server: DashboardTestServer) => {
    const browser = openBrowser(server)
    const answers: unknown[] = []

    for (const path of [...FIVE_ADDRESSES, SIGN_INS]) {
      const response = await browser.post(path, { password: "wrong" }, fromOneAddress)
      const headers = RATE_LIMIT_HEADERS.map((name) => response.headers.get(name))
      answers.push({ ...(await readPage(response)), headers })
    }
    return answers
  }

  it("is one over all addresses, with the same answers for a long and a short password", async () => {
    const answersOfLong = await useUpLimit(await startDashboardServer({ authToken: LONG_TOKEN }))
    const answersOfShort = await useUpLimit(await startDashboardServer({ authToken: SHORT_TOKEN }))

    expect(answersOfShort).toEqual(answersOfLong)
    expect(answersOfLong).toEqual([
      ...["4", "3", "2", "1", "0"].map((remaining) => ({
        ...signInPage({ status: 403, message: WRONG_PASSWORD }),
        headers: ["5;w=60", "5", remaining],
      })),
      {
        ...signInPage({
          status: 429,
          message: "Too many wrong passwords. Wait a minute, then try again.",
        }),
        headers: ["5;w=60", "5", "0"],
      },
    ])
  })

  it("is logged once used up, after each wrong password", async () => {
    const logs: LogCall[] = []
    const server = await startDashboardServer()
    recordingLogger(logs)

    await useUpLimit(server)

    const data = { component: "dashboard-routes", clientIp: VISITOR_IP }
    const wrongPassword = { level: "warn", message: "dashboard_bad_password", data }
    expect(logs).toEqual([
      ...FIVE_ADDRESSES.map(() => wrongPassword),
      {
        level: "warn",
        message: "dashboard_rate_limited",
        data: { ...data, path: SIGN_INS, limit: 5 },
      },
    ])
  })

  it.each([
    { label: "MCP_AUTH_TOKEN", settings: { authToken: LONG_TOKEN } },
    {
      label: "DASHBOARD_PASSWORD, beside a short token,",
      settings: { authToken: SHORT_TOKEN, dashboardPassword: PASSWORD },
    },
  ])("never keeps the owner out with a long $label", async ({ settings }) => {
    const server = await startDashboardServer(settings)
    const signedIn = openBrowser(server)
    await signedIn.signIn(SIGN_INS)
    await useUpLimit(server)

    const answers = [
      await server.send({ path: SIGN_INS, ...fromOneAddress }),
      await openBrowser(server).signIn(SIGN_INS, fromOneAddress),
      await signedIn.post(SIGN_INS, { action: "show_list" }, fromOneAddress),
      await openBrowser(server).post(SIGN_INS, { password: "wrong" }, fromOneAddress),
      await openBrowser(server).post(SIGN_INS, { action: "show_list" }, fromOneAddress),
    ]

    expect(answers.map(({ status }) => status)).toEqual([200, 200, 200, 429, 429])
  })

  it("refuses even the right token once used up while that token can be guessed", async () => {
    const server = await startDashboardServer({ authToken: SHORT_TOKEN })
    const signedIn = openBrowser(server)
    await signedIn.signIn(SIGN_INS)
    await useUpLimit(server)

    const answers = [
      await server.send({ path: SIGN_INS, ...fromOneAddress }),
      await openBrowser(server).signIn(SIGN_INS, fromOneAddress),
      await signedIn.post(SIGN_INS, { action: "show_list" }, fromOneAddress),
      await openBrowser(server).signIn(SIGN_INS),
    ]

    expect(answers.map(({ status }) => status)).toEqual([200, 429, 200, 200])
  })

  it("does not count the owner's own requests", async () => {
    const browser = openBrowser(await startDashboardServer({ authToken: SHORT_TOKEN }))
    const statuses: number[] = []

    for (const _attempt of Array.from({ length: 6 })) {
      const signedIn = await browser.signIn(SIGN_INS, fromOneAddress)
      const acted = await browser.post(SIGN_INS, { action: "show_list" }, fromOneAddress)
      statuses.push(signedIn.status, acted.status)
    }

    expect(statuses).toEqual(Array.from({ length: 12 }, () => 200))
  })

  // A signed-in browser can be in other hands, and a short token could be guessed from it.
  it("counts the wrong passwords of a signed-in browser too", async () => {
    const browser = openBrowser(await startDashboardServer({ authToken: SHORT_TOKEN }))
    await browser.signIn(SIGN_INS)
    const statuses: number[] = []

    for (const _attempt of Array.from({ length: 6 })) {
      const answer = await browser.post(SIGN_INS, { password: "wrong" }, fromOneAddress)
      statuses.push(answer.status)
    }

    expect(statuses).toEqual([403, 403, 403, 403, 403, 429])
  })
})

describe("the addresses of the dashboard", () => {
  it("are all gone while every section is off", async () => {
    const server = await startDashboardServer({ signInsPageEnabled: false })
    const paths = ["/dashboard", SIGN_INS, "/dashboard/sign-out", FORMER_SIGN_INS]

    const answers = await Promise.all(
      paths.flatMap((path) => [
        server.send({ path }),
        server.send({ path, form: { password: LONG_TOKEN } }),
      ]),
    )

    expect(answers.map(({ status }) => status)).toEqual(answers.map(() => 404))
  })

  it("hide a section that is off until the owner is signed in, but for its address from before", async () => {
    const { section } = createNotesSection()
    const server = await startDashboardServer({
      signInsPageEnabled: false,
      moreSections: [section],
    })
    const browser = openBrowser(server)

    const beforeSigningIn = await readPage(await browser.open(SIGN_INS))
    const signedIn = await readPage(await browser.signIn(SIGN_INS))
    const formerAddress = await browser.open(FORMER_SIGN_INS)

    expect(beforeSigningIn).toEqual(signInPage({ status: 200 }))
    expect(signedIn).toEqual({
      status: 404,
      asksForPassword: false,
      message: undefined,
      heading: "Nothing at this address",
    })
    expect(formerAddress.status).toBe(404)
  })

  it("are gone in other letters, where a browser would not send the cookie", async () => {
    const { baseUrl } = await startDashboardServer()

    const statuses = await Promise.all(
      ["/Dashboard", "/DASHBOARD/sign-ins", "/OAuth/sign-ins"].map(async (path) => {
        const response = await fetch(baseUrl + path)
        return response.status
      }),
    )

    expect(statuses).toEqual([404, 404, 404])
  })

  it("lead from /dashboard to the first section that is on", async () => {
    const browser = openBrowser(
      await startDashboardServer({
        moreSections: [
          createNotesSection({ isOn: false }).section,
          createNotesSection({ slug: "days" }).section,
        ],
      }),
    )

    const signedIn = await readPage(await browser.signIn("/dashboard"))
    const opened = await browser.open("/dashboard")

    expect(signedIn.heading).toBe("Notes at /")
    expect({ status: opened.status, location: opened.headers.get("location") }).toEqual({
      status: 303,
      location: "/dashboard/days",
    })
  })

  it("take no form at /dashboard itself, and pass none on to the first section", async () => {
    const { section, requests } = createNotesSection()
    const browser = openBrowser(await startDashboardServer({ moreSections: [section] }))
    await browser.signIn("/dashboard/notes")
    requests.length = 0

    const answer = await browser.post("/dashboard", { action: "restore" })

    expect(await readPage(answer)).toEqual({
      status: 404,
      asksForPassword: false,
      message: undefined,
      heading: "Nothing at this address",
    })
    expect(requests).toEqual([])
  })

  it("show what was asked for after signing in there, with what stands after the question mark", async () => {
    const { section, requests } = createNotesSection()
    const browser = openBrowser(await startDashboardServer({ moreSections: [section] }))

    const visited = await readPage(await browser.open("/dashboard/notes/day/7?find=a%26b&page=2"))
    const signedIn = await readPage(
      await browser.signIn("/dashboard/notes/day/7?find=a%26b&page=2"),
    )

    expect(visited).toEqual(signInPage({ status: 200 }))
    expect(signedIn.heading).toBe("Notes at /day/7")
    expect(requests).toEqual([
      { subPath: "/day/7", query: "find=a%26b&page=2", formFields: undefined },
    ])
  })

  // Only a program can ask for it, because no URL has a port this high.
  it("answer a signed-in program whose address is no URL", async () => {
    const { section, requests } = createNotesSection()
    const server = await startDashboardServer({ moreSections: [section] })
    const signedIn = await openBrowser(server).post(SIGN_INS, { password: LONG_TOKEN })
    const [cookieLine = ""] = signedIn.headers.getSetCookie()
    const { hostname, port } = new URL(server.baseUrl)

    const opening = request({
      hostname,
      port,
      path: "http://x:99999/dashboard/notes?find=plan",
      headers: { cookie: cookieLine.split(";")[0] },
    })
    opening.end()
    const [response] = await once(opening, "response")
    response.resume()

    expect(response.statusCode).toBe(200)
    expect(requests).toEqual([{ subPath: "/", query: "", formFields: undefined }])
  })

  it("change nothing when they are opened, but a session's last use", async () => {
    const signedInAt = freezeClock()
    const server = await startDashboardServer()
    await server.obtainRefreshGrant(await server.registerClient(undefined, "Laptop App"))
    const browser = openBrowser(server)
    await browser.signIn(SIGN_INS)
    const before = readDatabase(server)
    vi.setSystemTime(signedInAt + 2 * MINUTE_MS)

    const statuses: number[] = []
    for (const path of [
      "/dashboard",
      `${SIGN_INS}?action=sign_out&sign_in_id=1`,
      "/dashboard/sign-out?action=sign_out_everywhere",
      "/dashboard/made-up",
      FORMER_SIGN_INS,
    ]) {
      const answer = await browser.open(path)
      statuses.push(answer.status)
    }

    expect(statuses).toEqual([303, 200, 200, 404, 200])
    expect(readDatabase(server)).toEqual(before)
  })

  it("come with the headers of an owner page", async () => {
    const browser = openBrowser(await startDashboardServer())
    const answers = [
      await browser.open(SIGN_INS),
      await browser.post(SIGN_INS, { password: "wrong" }),
      await browser.post(SIGN_INS, { password: LONG_TOKEN }),
      await browser.post(SIGN_INS, { action: "create_secret", name: "maya" }),
      await browser.open("/dashboard/made-up"),
      await browser.open("/dashboard"),
    ]

    const headers = answers.map((answer) => ({
      status: answer.status,
      cacheControl: answer.headers.get("cache-control"),
      contentPolicy: answer.headers.get("content-security-policy"),
      openerPolicy: answer.headers.get("cross-origin-opener-policy"),
    }))
    expect(headers).toEqual(
      [200, 403, 303, 200, 404, 303].map((status) => ({
        status,
        cacheControl: "no-store, no-transform",
        contentPolicy: "frame-ancestors 'none'; base-uri 'none'; form-action 'self'",
        openerPolicy: "same-origin",
      })),
    )
  })
})

describe("a second section", () => {
  it("stands in the header beside the first, with the open one marked", async () => {
    const { section } = createNotesSection()
    const browser = openBrowser(await startDashboardServer({ moreSections: [section] }))

    const notes = await (await browser.signIn("/dashboard/notes")).text()
    const signIns = await (await browser.open(SIGN_INS)).text()
    const signOut = await (await browser.open("/dashboard/sign-out")).text()

    const readNavigation = (html: string) => /<nav>(.*?)<\/nav>/.exec(html)?.[1]
    expect([notes, signIns, signOut].map(readNavigation)).toEqual([
      '<a href="/dashboard/notes" aria-current="page">Notes</a><a href="/dashboard/sign-ins">Signed-in apps</a>',
      '<a href="/dashboard/notes">Notes</a><a href="/dashboard/sign-ins" aria-current="page">Signed-in apps</a>',
      '<a href="/dashboard/notes">Notes</a><a href="/dashboard/sign-ins">Signed-in apps</a>',
    ])
    expect(notes).toContain("<title>Notes by day — Vault Cortex</title>")
    expect(signOut).toContain("<title>Dashboard — Vault Cortex</title>")
  })

  it("is not in the header while it is the only one", async () => {
    const browser = openBrowser(
      await startDashboardServer({ moreSections: [createNotesSection({ isOn: false }).section] }),
    )

    const html = await (await browser.signIn(SIGN_INS)).text()

    expect(html).toContain('<a href="/dashboard/sign-out">Sign out</a>')
    expect(html).not.toContain("<nav>")
  })

  it.each([
    {
      label: "a form that leads on",
      path: "/dashboard/notes",
      form: { action: "restore" },
      answer: { status: 303, location: "/dashboard/notes/restored" },
    },
    {
      label: "a form it does not know",
      path: "/dashboard/notes",
      form: { action: "made_up" },
      answer: { status: 400, location: null },
    },
    {
      label: "an address it does not have",
      path: "/dashboard/notes/missing",
      form: undefined,
      answer: { status: 404, location: null },
    },
  ])("answers $label", async ({ path, form, answer }) => {
    const { section } = createNotesSection()
    const browser = openBrowser(await startDashboardServer({ moreSections: [section] }))
    await browser.signIn("/dashboard/notes")

    const response = form ? await browser.post(path, form) : await browser.open(path)

    expect({ status: response.status, location: response.headers.get("location") }).toEqual(answer)
  })
})

describe("the address from before the dashboard", () => {
  /** Matches where a link or a form leads. */
  const TARGET_PATTERN = /(?:href|action)="(\/[^"]*)"/g

  it("shows the section and the sign-out page with no target outside, but for the new address", async () => {
    const { section } = createNotesSection()
    const server = await startDashboardServer({ moreSections: [section] })
    await server.obtainRefreshGrant(await server.registerClient(undefined, "Laptop App"))
    const browser = openBrowser(server)

    const pages = [
      await browser.signIn(FORMER_SIGN_INS),
      await browser.open(FORMER_SIGN_INS),
      await browser.post(FORMER_SIGN_INS, { action: "create_secret", name: "maya" }),
      await browser.open(`${FORMER_SIGN_INS}/sign-out`),
      await browser.open(`${FORMER_SIGN_INS}/made-up`),
      await browser.post(`${FORMER_SIGN_INS}/sign-out`, { action: "sign_out_here" }),
    ]

    const answers = await Promise.all(
      pages.map(async (page) => {
        const targets = [...(await page.text()).matchAll(TARGET_PATTERN)].map(([, path]) => path)
        return { status: page.status, targets: [...new Set(targets)].toSorted() }
      }),
    )
    const [newAddress, signIns, signOut] = [
      "/dashboard/sign-ins",
      "/oauth/sign-ins",
      "/oauth/sign-ins/sign-out",
    ]
    expect(answers).toEqual([
      { status: 200, targets: [newAddress, signIns, signOut] },
      { status: 200, targets: [newAddress, signIns, signOut] },
      { status: 200, targets: [newAddress, signIns, signOut] },
      { status: 200, targets: [newAddress, signIns, signOut] },
      { status: 404, targets: [newAddress, signIns, signOut] },
      { status: 200, targets: [signIns] },
    ])
  })

  it("names the section's new address", async () => {
    const browser = openBrowser(await startDashboardServer())

    const html = await (await browser.signIn(FORMER_SIGN_INS)).text()

    expect(html).toContain(
      `<p class="hint">This page is part of the dashboard now. This address works until the next major release.</p>
<a href="/dashboard/sign-ins" class="big-link">Open it at /dashboard/sign-ins</a>`,
    )
  })

  it.each([
    { label: "an open page", form: { page_id: "page-1", action: "sign_out", sign_in_id: "1" } },
    { label: "the token field", form: { token: LONG_TOKEN } },
  ])("answers a form from $label of the release before with the sign-in", async ({ form }) => {
    const server = await startDashboardServer()

    const answer = await openBrowser(server).post(FORMER_SIGN_INS, form)

    expect(await readPage(answer)).toEqual(signInPage({ status: 401, message: NOTHING_DONE }))
  })
})
