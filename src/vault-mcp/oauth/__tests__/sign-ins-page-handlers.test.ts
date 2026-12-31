import { once } from "node:events"
import { request } from "node:http"
import { text } from "node:stream/consumers"
import { describe, expect, it, onTestFinished, vi } from "vitest"
import { recordingLogger, type LogCall } from "../../../__tests__/helpers/recording-logger.js"
import type { InstallMethod } from "../../config.js"
import { startOAuthServer } from "./helpers/oauth-test-server.js"

// Built on the documented local-dev placeholder (.gitleaks.toml allowlist).
const LONG_TOKEN = "local-dev-token".padEnd(32, "-")
const SHORT_TOKEN = LONG_TOKEN.slice(0, 31)
const ALEX = { name: "alex", secret: "alex".repeat(10) }

const PAGE_PATH = "/oauth/sign-ins"
const HELP_HINT = "There is more to do if you lost a device or didn't know an app."
const TEN_MINUTES_MS = 10 * 60 * 1000
const VISITOR_IP = "203.0.113.7"

/** Matches the hidden field that holds an open page's ID. */
const PAGE_ID_PATTERN = /name="page_id" value="([^"]+)"/

/** Matches a row's checkbox and app name, capturing the sign-in's ID and the name. */
const ROW_PATTERN = /name="sign_in_id" value="([^"]+)">.*?class="app-name">([^<]*)</gs

/** Matches the message above the page. */
const MESSAGE_PATTERN = /role="status">(.*?)<\/div>/

/** Matches the reason beside the name field, then what the field holds. */
const REFUSED_NAME_PATTERN = /id="name-problem">([^<]*)<.*? name="name" value="([^"]*)"/s

type OAuthTestServer = Awaited<ReturnType<typeof startOAuthServer>>

/** What a person sees on an answer: whether it asks for the token, the message, the
 *  listed apps and the open page's ID. */
const readPage = async (response: Response) => {
  const html = await response.text()
  return {
    status: response.status,
    asksForToken: html.includes('name="token"'),
    message: MESSAGE_PATTERN.exec(html)?.[1]
      ?.split(/<[^>]*>/)
      .join(""),
    apps: [...html.matchAll(ROW_PATTERN)].map(([, id, name]) => ({ id, name })),
    pageId: PAGE_ID_PATTERN.exec(html)?.[1],
  }
}

/** Starts a server, signs each app in with MCP_AUTH_TOKEN and opens the page. */
const openPage = async (params: { authToken?: string; appNames?: ReadonlyArray<string> } = {}) => {
  const { authToken = LONG_TOKEN, appNames = ["Laptop App", "Phone App"] } = params
  // The server refuses to start with members beside a token as short as SHORT_TOKEN.
  const memberSecrets = authToken === SHORT_TOKEN ? [] : [ALEX]
  const server = await startOAuthServer({ authToken, memberSecrets })
  const grants: Array<Awaited<ReturnType<OAuthTestServer["obtainRefreshGrant"]>>> = []

  for (const appName of appNames) {
    const client = await server.registerClient(undefined, appName)
    grants.push(await server.obtainRefreshGrant(client))
  }
  const post = (
    form: Record<string, string> | string[][],
    request: { headers?: Record<string, string>; clientIp?: string } = {},
  ): Promise<Response> => server.send({ path: PAGE_PATH, form, ...request })
  const page = await readPage(await post({ token: authToken }))

  if (!page.pageId) throw new Error("the token did not open the page")
  const { pageId, apps } = page

  const findSignInId = (appName: string): string => {
    const signInId = apps.find(({ name }) => name === appName)?.id

    if (!signInId) throw new Error(`${appName} is not listed`)
    return signInId
  }
  const readAppNames = async (): Promise<Array<string | undefined>> => {
    const { apps: listedApps } = await readPage(await post({ token: authToken }))
    return listedApps.map(({ name }) => name).toSorted()
  }

  return { server, grants, post, page, pageId, findSignInId, readAppNames }
}

const freezeClock = (): number => {
  vi.useFakeTimers({ toFake: ["Date"] })
  onTestFinished(() => {
    vi.useRealTimers()
  })
  return Date.now()
}

describe("opening the sign-ins page", () => {
  it("shows a visitor the token field and nothing about who is signed in", async () => {
    const { server } = await openPage()

    const response = await server.send({ path: PAGE_PATH })

    expect(response.headers.get("cache-control")).toBe("no-store, no-transform")
    const html = await response.text()
    expect(html).toContain('name="token"')
    expect(
      ["Laptop App", "Phone App", "alex", "page_id"].filter((text) => html.includes(text)),
    ).toEqual([])
  })

  it("shows a visitor the same token field on every kind of install", async () => {
    const readTokenForm = async (installMethod?: InstallMethod): Promise<string> => {
      const server = await startOAuthServer({ installMethod })
      const response = await server.send({ path: PAGE_PATH })
      return response.text()
    }
    const tokenForm = await readTokenForm()
    expect(tokenForm).toContain('name="token"')

    const installMethods = ["render", "railway", "aws", "cli", "compose"] as const
    const tokenForms = await Promise.all(installMethods.map(readTokenForm))

    expect(tokenForms).toEqual(installMethods.map(() => tokenForm))
  })

  it("answers 404 when the page is turned off, and apps still sign in", async () => {
    const server = await startOAuthServer({ authToken: LONG_TOKEN, signInsPageEnabled: false })

    const answers = [
      await server.send({ path: PAGE_PATH }),
      await server.send({ path: PAGE_PATH, form: { token: LONG_TOKEN } }),
      await server.send({ path: PAGE_PATH, form: { page_id: "page-1", action: "show_list" } }),
    ]

    expect(answers.map(({ status }) => status)).toEqual([404, 404, 404])
    const client = await server.registerClient(undefined, "Laptop App")
    const renewal = await server.send({
      path: "/token",
      form: await server.obtainRefreshGrant(client),
    })
    expect(renewal.status).toBe(200)
  })

  it("gives the steps of the server's own install on the list and beside a new secret", async () => {
    const server = await startOAuthServer({ authToken: LONG_TOKEN, installMethod: "compose" })

    const list = await server.send({ path: PAGE_PATH, form: { token: LONG_TOKEN } })
    const listHtml = await list.text()
    const pageId = PAGE_ID_PATTERN.exec(listHtml)?.[1] ?? "(no page ID)"
    const secretPage = await server.send({
      path: PAGE_PATH,
      form: { page_id: pageId, action: "create_secret", name: "maya" },
    })

    const composeStep = "<li>In that folder, run <code>docker compose up -d</code>.</li>"
    expect(listHtml).toContain(composeStep)
    expect(await secretPage.text()).toContain(composeStep)
  })

  it("opens with MCP_AUTH_TOKEN and lists the signed-in apps", async () => {
    const { page } = await openPage()

    expect({ ...page, apps: page.apps.map(({ name }) => name).toSorted() }).toEqual({
      status: 200,
      asksForToken: false,
      message: undefined,
      apps: ["Laptop App", "Phone App"],
      pageId: expect.stringMatching(/^[0-9a-f-]{36}$/),
    })
  })

  it("lists the people the server started with, though they approved no app", async () => {
    const { post } = await openPage()

    const html = await (await post({ token: LONG_TOKEN })).text()

    const headings = [...html.matchAll(/<h2[^>]*>(Approved [^<]*)<\/h2>/g)]
    expect(headings.map(([, heading]) => heading)).toEqual([
      "Approved with your MCP token",
      "Approved by alex",
    ])
  })

  it("shows the limit that MEMBER_ACCESS sets for a person", async () => {
    const server = await startOAuthServer({
      authToken: LONG_TOKEN,
      memberSecrets: [ALEX],
      memberAccessByName: new Map([["alex", "read-only"]]),
    })

    const response = await server.send({ path: PAGE_PATH, form: { token: LONG_TOKEN } })

    expect(await response.text()).toContain(
      '<p class="muted">Can only read and search (<code>read-only</code>).</p>',
    )
  })

  it("says on both pages what a person can do while the server is read-only", async () => {
    const server = await startOAuthServer({
      authToken: LONG_TOKEN,
      memberSecrets: [ALEX],
      memberAccessByName: new Map([["alex", "create-only"]]),
      serverIsReadOnly: true,
    })

    const list = await server.send({ path: PAGE_PATH, form: { token: LONG_TOKEN } })
    const listHtml = await list.text()
    const pageId = PAGE_ID_PATTERN.exec(listHtml)?.[1] ?? "(no page ID)"
    const secretPage = await server.send({
      path: PAGE_PATH,
      form: { page_id: pageId, action: "create_secret", name: "maya" },
    })

    expect(listHtml).toContain(
      '<p class="muted">Can only read and search while the server is read-only. Their own limit is <code>create-only</code>.</p>',
    )
    expect(await secretPage.text()).toContain(
      "maya then has the same access as your MCP token. While the server is read-only, that is only reading and searching.",
    )
  })

  it("opens with a token that was copied over two lines", async () => {
    const { post } = await openPage()

    const page = await readPage(
      await post({ token: ` ${LONG_TOKEN.slice(0, 20)}\n${LONG_TOKEN.slice(20)} ` }),
    )

    expect(page.apps.map(({ name }) => name).toSorted()).toEqual(["Laptop App", "Phone App"])
  })

  it.each([
    { label: "a wrong token", request: { form: { token: "wrong" } } },
    { label: "a member's secret", request: { form: { token: ALEX.secret } } },
    { label: "an empty token", request: { form: { token: "" } } },
    { label: "a form without a token", request: { form: { action: "open" } } },
    {
      label: "the right token sent twice",
      request: {
        form: [
          ["token", LONG_TOKEN],
          ["token", LONG_TOKEN],
        ],
      },
    },
    { label: "a body that is not a form", request: { json: { token: LONG_TOKEN } } },
  ])("refuses $label and shows nothing", async ({ request }) => {
    const { server } = await openPage()

    expect(await readPage(await server.send({ path: PAGE_PATH, ...request }))).toEqual({
      status: 403,
      asksForToken: true,
      message:
        "That isn't this server's MCP_AUTH_TOKEN. A person's own secret doesn't open this page.",
      apps: [],
      pageId: undefined,
    })
  })

  it("logs who opened the page and who sent a wrong token, never what was typed", async () => {
    const logs: LogCall[] = []
    const { post } = await openPage()
    recordingLogger(logs)

    await post({ token: LONG_TOKEN }, { clientIp: VISITOR_IP })
    await post({ token: "typed-by-mistake" }, { clientIp: VISITOR_IP })

    const data = { component: "oauth-routes", clientIp: VISITOR_IP }
    expect(logs).toEqual([
      { level: "info", message: "sign_ins_page_opened", data },
      { level: "warn", message: "sign_ins_page_bad_token", data },
    ])
  })

  it("keeps every answer out of caches and unchanged by proxies", async () => {
    const { post, pageId } = await openPage()

    const responses = await Promise.all([
      post({ token: LONG_TOKEN }),
      post({ token: "wrong" }),
      post({ page_id: pageId, action: "create_secret", name: "maya" }),
    ])

    const answers = responses.map(({ status, headers }) => ({
      status,
      cacheControl: headers.get("cache-control"),
    }))
    expect(answers).toEqual([
      { status: 200, cacheControl: "no-store, no-transform" },
      { status: 403, cacheControl: "no-store, no-transform" },
      { status: 200, cacheControl: "no-store, no-transform" },
    ])
  })

  it("closes ten minutes after it opened, though it was used in between", async () => {
    const openedAt = freezeClock()
    const { post, pageId, findSignInId, readAppNames } = await openPage()
    const showList = { page_id: pageId, action: "show_list" }
    const signOutLaptop = {
      page_id: pageId,
      action: "sign_out",
      sign_in_id: findSignInId("Laptop App"),
    }

    const firstUse = await post(showList)
    vi.setSystemTime(openedAt + TEN_MINUTES_MS - 1)
    const lastUse = await post(showList)
    vi.setSystemTime(openedAt + TEN_MINUTES_MS)
    const tooLate = await readPage(await post(signOutLaptop))

    expect([firstUse.status, lastUse.status]).toEqual([200, 200])
    expect(tooLate).toEqual({
      status: 403,
      asksForToken: true,
      message:
        "This page closes 10 minutes after you open it, and when the server restarts. Enter the token again.",
      apps: [],
      pageId: undefined,
    })
    expect(await readAppNames()).toEqual(["Laptop App", "Phone App"])
  })

  it("answers a form that asks for nothing it offers with a 400", async () => {
    const { post, pageId } = await openPage()

    const response = await post({ page_id: pageId, action: "delete_vault" })

    expect({ status: response.status, body: await response.text() }).toEqual({
      status: 400,
      body: "Invalid form submission.",
    })
  })
})

describe("signing apps out from the page", () => {
  it("ends the ticked sign-in and keeps the other", async () => {
    const logs: LogCall[] = []
    const { server, grants, post, pageId, findSignInId } = await openPage()
    const laptopId = findSignInId("Laptop App")
    recordingLogger(logs)

    const page = await readPage(
      await post(
        { page_id: pageId, action: "sign_out", sign_in_id: laptopId },
        { clientIp: VISITOR_IP },
      ),
    )

    expect({ ...page, apps: page.apps.map(({ name }) => name) }).toEqual({
      status: 200,
      asksForToken: false,
      message: `Signed out Laptop App. ${HELP_HINT}`,
      apps: ["Phone App"],
      pageId,
    })
    const signOutLogs = logs.filter((log) => log.message === "oauth_signed_out_by_owner")
    expect(signOutLogs.map((log) => log.data)).toEqual([
      { component: "oauth-routes", clientIp: VISITOR_IP, signInIds: [laptopId] },
    ])
    const renewals = await Promise.all(grants.map((form) => server.send({ path: "/token", form })))
    expect(renewals.map((renewal) => renewal.status)).toEqual([400, 200])
  })

  it("ends several ticked sign-ins in one post", async () => {
    const { post, pageId, findSignInId, readAppNames } = await openPage({
      appNames: ["Laptop App", "Phone App", "Tablet App"],
    })

    const page = await readPage(
      await post([
        ["page_id", pageId],
        ["action", "sign_out"],
        ["sign_in_id", findSignInId("Laptop App")],
        ["sign_in_id", findSignInId("Tablet App")],
      ]),
    )

    // The two renew in the same second, so either can come first.
    expect([
      `Signed out Laptop App and Tablet App. ${HELP_HINT}`,
      `Signed out Tablet App and Laptop App. ${HELP_HINT}`,
    ]).toContain(page.message)
    expect(await readAppNames()).toEqual(["Phone App"])
  })

  it("takes a form with 200 ticked sign-ins", async () => {
    const { post, pageId, findSignInId } = await openPage()
    const otherTickedIds = Array.from({ length: 199 }, () => ["sign_in_id", crypto.randomUUID()])

    const page = await readPage(
      await post([
        ["page_id", pageId],
        ["action", "sign_out"],
        ...otherTickedIds,
        ["sign_in_id", findSignInId("Phone App")],
      ]),
    )

    expect(page.message).toBe(`Signed out Phone App. ${HELP_HINT}`)
  })

  it("takes a form of 16 KB, and signs nothing out for a larger one", async () => {
    const { post, pageId, findSignInId, readAppNames } = await openPage()
    const signOutPhone = {
      page_id: pageId,
      action: "sign_out",
      sign_in_id: findSignInId("Phone App"),
      padding: "",
    }
    const unpaddedBytes = new URLSearchParams(signOutPhone).toString().length
    const padToBytes = (formBytes: number): Record<string, string> => {
      return { ...signOutPhone, padding: "x".repeat(formBytes - unpaddedBytes) }
    }

    const tooLarge = await post(padToBytes(16 * 1024 + 1))
    const namesAfterRefusal = await readAppNames()
    const largest = await post(padToBytes(16 * 1024))

    expect([tooLarge.status, largest.status]).toEqual([413, 200])
    expect(namesAfterRefusal).toEqual(["Laptop App", "Phone App"])
    expect(await readAppNames()).toEqual(["Laptop App"])
  })

  it("asks for a tick when none was made", async () => {
    const { post, pageId } = await openPage()

    const page = await readPage(await post({ page_id: pageId, action: "sign_out" }))

    expect({ ...page, apps: page.apps.map(({ name }) => name).toSorted() }).toEqual({
      status: 200,
      asksForToken: false,
      message: "Tick the apps to sign out first.",
      apps: ["Laptop App", "Phone App"],
      pageId,
    })
  })

  it("answers a second press without an error", async () => {
    const { post, pageId, findSignInId } = await openPage()
    const signOutLaptop = {
      page_id: pageId,
      action: "sign_out",
      sign_in_id: findSignInId("Laptop App"),
    }
    await post(signOutLaptop)

    const page = await readPage(await post(signOutLaptop))

    expect(page).toEqual({
      status: 200,
      asksForToken: false,
      message: "Already signed out.",
      apps: [{ id: findSignInId("Phone App"), name: "Phone App" }],
      pageId,
    })
  })

  it("signs nothing out for an ID that opened no page", async () => {
    const { post, findSignInId, readAppNames } = await openPage()

    const response = await post({
      page_id: crypto.randomUUID(),
      action: "sign_out",
      sign_in_id: findSignInId("Laptop App"),
    })

    expect(response.status).toBe(403)
    expect(await readAppNames()).toEqual(["Laptop App", "Phone App"])
  })
})

describe("making a secret on the page", () => {
  /** Matches the entry for MEMBER_SECRETS, capturing the secret. */
  const ENTRY_PATTERN = /<code>maya:([0-9a-f]{64})<\/code>/

  it("shows the entry, the secret and the address to connect to", async () => {
    const logs: LogCall[] = []
    const { post, pageId } = await openPage()
    recordingLogger(logs)

    const response = await post(
      { page_id: pageId, action: "create_secret", name: "maya" },
      { clientIp: VISITOR_IP },
    )

    const html = await response.text()
    const secret = ENTRY_PATTERN.exec(html)?.[1]

    if (!secret) throw new Error("the page shows no entry")
    expect(html).toContain(`<code>${secret}</code>`)
    expect(html).toContain("<code>http://localhost:8000/mcp</code>")
    expect(html).toContain("Keep the entries already there (alex, and any you haven't applied yet)")
    const secretLogs = logs.filter((log) => log.message === "member_secret_created")
    expect(secretLogs.map((log) => log.data)).toEqual([
      { component: "oauth-routes", clientIp: VISITOR_IP, memberName: "maya" },
    ])
    expect(JSON.stringify(logs)).not.toContain(secret)
  })

  it("names the limits that MEMBER_ACCESS holds, so that the owner keeps them", async () => {
    const server = await startOAuthServer({
      authToken: LONG_TOKEN,
      memberSecrets: [ALEX],
      memberAccessByName: new Map([["alex", "read-only"]]),
    })
    const list = await server.send({ path: PAGE_PATH, form: { token: LONG_TOKEN } })
    const pageId = PAGE_ID_PATTERN.exec(await list.text())?.[1] ?? "(no page ID)"

    const response = await server.send({
      path: PAGE_PATH,
      form: { page_id: pageId, action: "create_secret", name: "maya" },
    })

    expect(await response.text()).toContain(
      "Keep the entries already there (<code>alex:read-only</code> and any you haven't applied yet), because anyone left out gets the same access as your MCP token.",
    )
  })

  it.each([
    {
      label: "an empty name",
      nameField: { name: "" },
      reason: "Type a name first.",
      keptName: "",
    },
    {
      label: "a form without a name",
      nameField: {},
      reason: "Type a name first.",
      keptName: "",
    },
    {
      label: "a name with a comma",
      nameField: { name: "maya,sam" },
      reason: "A name can hold letters, digits, spaces, dots, hyphens and underscores.",
      keptName: "maya,sam",
    },
    {
      label: "a listed name with a space after it",
      nameField: { name: "alex " },
      reason:
        "alex is added already. For a new secret, remove alex first, as “How to remove alex” below says. Once the server has restarted, add them again.",
      keptName: "alex ",
    },
  ])("refuses $label with a reason, and keeps the list and the name", async (testCase) => {
    const { nameField, reason, keptName } = testCase
    const { post, pageId } = await openPage()

    const response = await post({ page_id: pageId, action: "create_secret", ...nameField })

    const html = await response.clone().text()
    const page = await readPage(response)
    expect({ ...page, apps: page.apps.map(({ name }) => name).toSorted() }).toEqual({
      status: 200,
      asksForToken: false,
      message: undefined,
      apps: ["Laptop App", "Phone App"],
      pageId,
    })
    const [, shownReason, shownName] = REFUSED_NAME_PATTERN.exec(html) ?? []
    expect({ shownReason, shownName }).toEqual({ shownReason: reason, shownName: keptName })
  })

  it.each([
    { label: "says", serverUrl: "http://localhost:8000", saysSo: true },
    { label: "does not say", serverUrl: "https://vault.example", saysSo: false },
  ])("$label that $serverUrl works only on its own computer", async ({ serverUrl, saysSo }) => {
    const server = await startOAuthServer({ authToken: LONG_TOKEN, serverUrl: new URL(serverUrl) })

    const list = await server.send({ path: PAGE_PATH, form: { token: LONG_TOKEN } })
    const listHtml = await list.text()
    const pageId = PAGE_ID_PATTERN.exec(listHtml)?.[1] ?? "(no page ID)"
    const secretPage = await server.send({
      path: PAGE_PATH,
      form: { page_id: pageId, action: "create_secret", name: "maya" },
    })
    const secretHtml = await secretPage.text()

    expect(listHtml).toContain('value="create_secret"')
    expect(secretHtml).toContain(`<code>${serverUrl}/mcp</code>`)
    expect({
      list: listHtml.includes("This server's address works only on its own computer."),
      secretPage: secretHtml.includes("This address works only on the server's own computer."),
    }).toEqual({ list: saysSo, secretPage: saysSo })
  })

  it("says on the list what is left to do for the new name", async () => {
    const { post, pageId } = await openPage()

    const page = await readPage(await post({ page_id: pageId, action: "show_list", name: "maya" }))

    expect({ ...page, apps: page.apps.map(({ name }) => name).toSorted() }).toEqual({
      status: 200,
      asksForToken: false,
      message: "maya can connect once you have added the entry and applied the change.",
      apps: ["Laptop App", "Phone App"],
      pageId,
    })
  })

  it("offers none while MCP_AUTH_TOKEN is too short to share the server", async () => {
    const { post } = await openPage({ authToken: SHORT_TOKEN })

    const html = await (await post({ token: SHORT_TOKEN })).text()

    expect(html).toContain("First set an <code>MCP_AUTH_TOKEN</code> of at least 32 characters.")
    expect(html).not.toContain('value="create_secret"')
  })
})

describe("requests the page refuses by where they come from", () => {
  it("refuses a form another site's page sends, though its ID and sign-in are real", async () => {
    const { post, pageId, findSignInId, readAppNames } = await openPage()

    const response = await post(
      { page_id: pageId, action: "sign_out", sign_in_id: findSignInId("Laptop App") },
      { headers: { origin: "https://other.example" } },
    )

    expect({ status: response.status, body: await response.text() }).toEqual({
      status: 403,
      body: "This form can only be sent from this server's own page.",
    })
    expect(await readAppNames()).toEqual(["Laptop App", "Phone App"])
  })

  it("links to its own address when a local server is opened under another host name", async () => {
    const { server } = await openPage()

    // Node's fetch sends its own Host, so this request is made without it.
    const [response] = await once(
      request(new URL(PAGE_PATH, server.baseUrl), {
        headers: { host: "192.168.1.20:8000" },
      }).end(),
      "response",
    )

    const html = await text(response)
    expect(response.statusCode).toBe(403)
    expect(html).toContain('<a href="http://localhost:8000/oauth/sign-ins"')
    expect(html).not.toContain('name="token"')
  })

  it("shows the token field after a click on another site in Safari", async () => {
    const { server } = await openPage()

    const response = await server.send({
      path: PAGE_PATH,
      headers: { "sec-fetch-site": "cross-site", "sec-fetch-dest": "document" },
    })

    expect(await readPage(response)).toEqual({
      status: 200,
      asksForToken: true,
      message: undefined,
      apps: [],
      pageId: undefined,
    })
  })
})

describe("the limit on wrong tokens", () => {
  const RATE_LIMIT_HEADERS = ["ratelimit-policy", "ratelimit-limit", "ratelimit-remaining"]

  /** Sends six wrong tokens from one address and returns what a visitor sees. */
  const useUpLimit = async (post: Awaited<ReturnType<typeof openPage>>["post"]) => {
    const answers: unknown[] = []

    for (const attempt of [1, 2, 3, 4, 5, 6]) {
      const response = await post({ token: `wrong-${attempt}` }, { clientIp: VISITOR_IP })
      const headers = RATE_LIMIT_HEADERS.map((name) => response.headers.get(name))
      const { status, asksForToken, message } = await readPage(response)
      answers.push({ status, asksForToken, message, headers })
    }
    return answers
  }

  it("answers a visitor the same whether the server's token is long or short", async () => {
    const { post: postToLong } = await openPage({ authToken: LONG_TOKEN })
    const { post: postToShort } = await openPage({ authToken: SHORT_TOKEN })

    const answersOfLong = await useUpLimit(postToLong)
    const answersOfShort = await useUpLimit(postToShort)

    expect(answersOfShort).toEqual(answersOfLong)
    const wrongToken = {
      status: 403,
      asksForToken: true,
      message:
        "That isn't this server's MCP_AUTH_TOKEN. A person's own secret doesn't open this page.",
    }
    expect(answersOfLong).toEqual([
      ...["4", "3", "2", "1", "0"].map((remaining) => ({
        ...wrongToken,
        headers: ["5;w=60", "5", remaining],
      })),
      {
        status: 429,
        asksForToken: true,
        message: "Too many wrong tokens. Wait a minute, then try again.",
        headers: ["5;w=60", "5", "0"],
      },
    ])
  })

  it("gives the server's own address wherever it shows the token field", async () => {
    const { server, post } = await openPage()
    const responses = [await server.send({ path: PAGE_PATH })]

    for (const attempt of [1, 2, 3, 4, 5, 6]) {
      responses.push(await post({ token: `wrong-${attempt}` }, { clientIp: VISITOR_IP }))
    }

    const answers = await Promise.all(
      responses.map(async (response) => ({
        status: response.status,
        pageAddress: /data-page-address="([^"]+)"/.exec(await response.text())?.[1],
      })),
    )
    expect(answers).toEqual(
      [200, 403, 403, 403, 403, 403, 429].map((status) => ({
        status,
        pageAddress: "http://localhost:8000/oauth/sign-ins",
      })),
    )
  })

  it("never keeps the owner out with a long token", async () => {
    const { server, post, pageId } = await openPage({ authToken: LONG_TOKEN })
    await useUpLimit(post)
    const fromSameAddress = { clientIp: VISITOR_IP }

    const answers = await Promise.all([
      server.send({ path: PAGE_PATH, ...fromSameAddress }),
      post({ token: LONG_TOKEN }, fromSameAddress),
      post({ page_id: pageId, action: "show_list" }, fromSameAddress),
      post({ token: "wrong" }, fromSameAddress),
      post({ page_id: "made-up", action: "show_list" }, fromSameAddress),
    ])

    expect(answers.map((answer) => answer.status)).toEqual([200, 200, 200, 429, 429])
  })

  it("refuses even the right token once used up while the token can be guessed", async () => {
    const { server, post, pageId } = await openPage({ authToken: SHORT_TOKEN })
    await useUpLimit(post)
    const fromSameAddress = { clientIp: VISITOR_IP }

    const answers = await Promise.all([
      server.send({ path: PAGE_PATH, ...fromSameAddress }),
      post({ token: SHORT_TOKEN }, fromSameAddress),
      post({ page_id: pageId, action: "show_list" }, fromSameAddress),
      post({ token: SHORT_TOKEN }),
    ])

    expect(answers.map((answer) => answer.status)).toEqual([200, 429, 200, 200])
  })

  it("does not count the owner's own requests", async () => {
    const { post, pageId } = await openPage({ authToken: SHORT_TOKEN })
    const fromOneAddress = { clientIp: VISITOR_IP }
    const statuses: number[] = []

    for (const form of [
      ...Array.from({ length: 6 }, () => ({ token: SHORT_TOKEN })),
      ...Array.from({ length: 6 }, () => ({ page_id: pageId, action: "show_list" })),
    ]) {
      const response = await post(form, fromOneAddress)
      statuses.push(response.status)
    }

    expect(statuses).toEqual(Array.from({ length: 12 }, () => 200))
  })
})
