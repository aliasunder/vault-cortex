import { describe, expect, it } from "vitest"
import { recordingLogger, type LogCall } from "../../../__tests__/helpers/recording-logger.js"
import {
  HTTPS_URL,
  LOCAL_URL,
  openBrowser,
  readPage,
  SHORT_TOKEN,
  startDashboardServer,
  type DashboardTestServer,
} from "../../dashboard/__tests__/helpers/dashboard-test-server.js"

const PAGE_PATH = "/dashboard/sign-ins"
const HELP_HINT = "There is more to do if you lost a device or didn't know an app."
const VISITOR_IP = "203.0.113.7"

/** Matches a row's checkbox and app name, capturing the sign-in's ID and the name. */
const ROW_PATTERN = /name="sign_in_id" value="([^"]+)">.*?class="app-name">([^<]*)</gs

/** Matches the reason beside the name field, then what the field holds. */
const REFUSED_NAME_PATTERN = /id="name-problem">([^<]*)<.*? name="name" value="([^"]*)"/s

/** What the owner sees on an answer: the message and the listed apps. */
const readList = async (response: Response) => {
  const html = await response.clone().text()
  const { status, message, heading } = await readPage(response)
  const apps = [...html.matchAll(ROW_PATTERN)].map(([, id, name]) => ({ id, name }))
  return { status, heading, message, apps }
}

const toAppNames = ({ apps, ...page }: Awaited<ReturnType<typeof readList>>) => ({
  ...page,
  apps: apps.map(({ name }) => name).toSorted(),
})

/** Starts a server, signs each app in with MCP_AUTH_TOKEN and opens the page. */
const openPage = async (params: { authToken?: string; appNames?: ReadonlyArray<string> } = {}) => {
  const { appNames = ["Laptop App", "Phone App"], ...settings } = params
  const server = await startDashboardServer(settings)
  const grants: Array<Awaited<ReturnType<DashboardTestServer["obtainRefreshGrant"]>>> = []

  for (const appName of appNames) {
    const client = await server.registerClient(undefined, appName)
    grants.push(await server.obtainRefreshGrant(client))
  }
  const browser = openBrowser(server)
  const page = await readList(await browser.signIn(PAGE_PATH))
  const post = (
    form: Record<string, string> | string[][],
    options: { clientIp?: string } = {},
  ): Promise<Response> => browser.post(PAGE_PATH, form, options)

  const findSignInId = (appName: string): string => {
    const signInId = page.apps.find(({ name }) => name === appName)?.id

    if (!signInId) throw new Error(`${appName} is not listed`)
    return signInId
  }
  const readAppNames = async (): Promise<Array<string | undefined>> => {
    return toAppNames(await readList(await browser.open(PAGE_PATH))).apps
  }
  return { server, browser, grants, post, page, findSignInId, readAppNames }
}

const LIST_PAGE = {
  status: 200,
  heading: "Signed-in apps",
  message: undefined,
  apps: ["Laptop App", "Phone App"],
}

describe("the list of signed-in apps", () => {
  it("opens for the signed-in owner", async () => {
    const { page, browser } = await openPage()

    const reloaded = await readList(await browser.open(PAGE_PATH))

    expect([page, reloaded].map(toAppNames)).toEqual([LIST_PAGE, LIST_PAGE])
  })

  it("names the people the server started with, though they approved no app", async () => {
    const { browser } = await openPage()

    const html = await (await browser.open(PAGE_PATH)).text()

    const headings = [...html.matchAll(/<h2[^>]*>(Approved [^<]*)<\/h2>/g)]
    expect(headings.map(([, heading]) => heading)).toEqual([
      "Approved with your MCP token",
      "Approved by alex",
    ])
  })

  it("gives the steps of the server's own install, and so does the page with a new secret", async () => {
    const browser = openBrowser(await startDashboardServer({ installMethod: "compose" }))

    const listHtml = await (await browser.signIn(PAGE_PATH)).text()
    const secretPage = await browser.post(PAGE_PATH, { action: "create_secret", name: "maya" })

    const composeStep = "<li>In that folder, run <code>docker compose up -d</code>.</li>"
    expect(listHtml).toContain(composeStep)
    expect(await secretPage.text()).toContain(composeStep)
  })

  it.each([
    { label: "names no action", form: { name: "maya" } },
    { label: "asks for nothing it offers", form: { action: "delete_vault" } },
  ])("answers a form that $label with a 400", async ({ form }) => {
    const { post } = await openPage()

    const response = await post(form)

    expect({ status: response.status, body: await response.text() }).toEqual({
      status: 400,
      body: "Invalid form submission.",
    })
  })

  it("keeps every form and link at the address it was opened at", async () => {
    const server = await startDashboardServer()
    await server.obtainRefreshGrant(await server.registerClient(undefined, "Laptop App"))
    const browser = openBrowser(server)

    const pages = [await browser.signIn(PAGE_PATH), await browser.signIn("/oauth/sign-ins")]

    const answers = await Promise.all(
      pages.map(async (page) => {
        const html = await page.text()
        const actions = [...html.matchAll(/<form method="POST" action="([^"]*)"/g)]
        return {
          actions: actions.map(([, action]) => action),
          signOutEveryBrowser: /<a href="([^"]*)">sign out every browser</.exec(html)?.[1],
        }
      }),
    )
    expect(answers).toEqual([
      {
        actions: ["/dashboard/sign-ins", "/dashboard/sign-ins"],
        signOutEveryBrowser: "/dashboard/sign-out",
      },
      {
        actions: ["/oauth/sign-ins", "/oauth/sign-ins"],
        signOutEveryBrowser: "/oauth/sign-ins/sign-out",
      },
    ])
  })

  it("stands at no address below its own", async () => {
    const { browser } = await openPage()

    const answers = [
      await browser.open(`${PAGE_PATH}/below`),
      await browser.post(`${PAGE_PATH}/below`, { action: "show_list" }),
    ]

    expect(answers.map(({ status }) => status)).toEqual([404, 404])
  })
})

describe("signing apps out from the page", () => {
  it("ends the ticked sign-in and keeps the other", async () => {
    const logs: LogCall[] = []
    const { server, grants, post, findSignInId } = await openPage()
    const laptopId = findSignInId("Laptop App")
    recordingLogger(logs)

    const page = await readList(
      await post({ action: "sign_out", sign_in_id: laptopId }, { clientIp: VISITOR_IP }),
    )

    expect(toAppNames(page)).toEqual({
      ...LIST_PAGE,
      message: `Signed out Laptop App. ${HELP_HINT}`,
      apps: ["Phone App"],
    })
    const signOutLogs = logs.filter((log) => log.message === "oauth_signed_out_by_owner")
    expect(signOutLogs.map((log) => log.data)).toEqual([
      { component: "dashboard-routes", clientIp: VISITOR_IP, signInIds: [laptopId] },
    ])
    const renewals = await Promise.all(grants.map((form) => server.send({ path: "/token", form })))
    expect(renewals.map((renewal) => renewal.status)).toEqual([400, 200])
  })

  it("ends several ticked sign-ins in one post", async () => {
    const { post, findSignInId, readAppNames } = await openPage({
      appNames: ["Laptop App", "Phone App", "Tablet App"],
    })

    const page = await readList(
      await post([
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
    const { post, findSignInId } = await openPage()
    const otherTickedIds = Array.from({ length: 199 }, () => ["sign_in_id", crypto.randomUUID()])

    const page = await readList(
      await post([
        ["action", "sign_out"],
        ...otherTickedIds,
        ["sign_in_id", findSignInId("Phone App")],
      ]),
    )

    expect(page.message).toBe(`Signed out Phone App. ${HELP_HINT}`)
  })

  it("takes a form of 16 KB, and signs nothing out for a larger one", async () => {
    const { post, findSignInId, readAppNames } = await openPage()
    const signOutPhone = {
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
    const { post } = await openPage()

    const page = await readList(await post({ action: "sign_out" }))

    expect(toAppNames(page)).toEqual({
      ...LIST_PAGE,
      message: "Tick the apps to sign out first.",
    })
  })

  it("answers a second press without an error", async () => {
    const { post, findSignInId } = await openPage()
    const signOutLaptop = {
      action: "sign_out",
      sign_in_id: findSignInId("Laptop App"),
    }
    await post(signOutLaptop)

    const page = await readList(await post(signOutLaptop))

    expect(toAppNames(page)).toEqual({
      ...LIST_PAGE,
      message: "Already signed out.",
      apps: ["Phone App"],
    })
  })
})

describe("making a secret on the page", () => {
  /** Matches the entry for MEMBER_SECRETS, capturing the secret. */
  const ENTRY_PATTERN = /<code>maya:([0-9a-f]{64})<\/code>/

  it("shows the entry, the secret and the address to connect to", async () => {
    const logs: LogCall[] = []
    const { post } = await openPage()
    recordingLogger(logs)

    const response = await post({ action: "create_secret", name: "maya" }, { clientIp: VISITOR_IP })

    const html = await response.text()
    const secret = ENTRY_PATTERN.exec(html)?.[1]

    if (!secret) throw new Error("the page shows no entry")
    expect(html).toContain(`<code>${secret}</code>`)
    expect(html).toContain("<code>https://vault.example/mcp</code>")
    expect(html).toContain("Keep the entries already there (alex, and any you haven't applied yet)")
    const secretLogs = logs.filter((log) => log.message === "member_secret_created")
    expect(secretLogs.map((log) => log.data)).toEqual([
      { component: "dashboard-routes", clientIp: VISITOR_IP, memberName: "maya" },
    ])
    expect(JSON.stringify(logs)).not.toContain(secret)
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
    const { post } = await openPage()

    const response = await post({ action: "create_secret", ...nameField })

    const html = await response.clone().text()
    expect(toAppNames(await readList(response))).toEqual(LIST_PAGE)
    const [, shownReason, shownName] = REFUSED_NAME_PATTERN.exec(html) ?? []
    expect({ shownReason, shownName }).toEqual({ shownReason: reason, shownName: keptName })
  })

  it.each([
    { label: "says", serverUrl: LOCAL_URL, saysSo: true },
    { label: "does not say", serverUrl: HTTPS_URL, saysSo: false },
  ])("$label that $serverUrl works only on its own computer", async ({ serverUrl, saysSo }) => {
    const browser = openBrowser(await startDashboardServer({ serverUrl }))

    const listHtml = await (await browser.signIn(PAGE_PATH)).text()
    const secretPage = await browser.post(PAGE_PATH, { action: "create_secret", name: "maya" })
    const secretHtml = await secretPage.text()

    expect(listHtml).toContain('value="create_secret"')
    expect(secretHtml).toContain(`<code>${serverUrl.origin}/mcp</code>`)
    expect({
      list: listHtml.includes("This server's address works only on its own computer."),
      secretPage: secretHtml.includes("This address works only on the server's own computer."),
    }).toEqual({ list: saysSo, secretPage: saysSo })
  })

  it("says on the list what is left to do for the new name", async () => {
    const { post } = await openPage()

    const page = await readList(await post({ action: "show_list", name: "maya" }))

    expect(toAppNames(page)).toEqual({
      ...LIST_PAGE,
      message: "maya can connect once you have added the entry and applied the change.",
    })
  })

  it("offers none while MCP_AUTH_TOKEN is too short to share the server", async () => {
    const { browser } = await openPage({ authToken: SHORT_TOKEN })

    const html = await (await browser.open(PAGE_PATH)).text()

    expect(html).toContain("First set an <code>MCP_AUTH_TOKEN</code> of at least 32 characters.")
    expect(html).not.toContain('value="create_secret"')
  })
})
