import { DateTime } from "luxon"
import { describe, expect, it } from "vitest"
import {
  renderNewSecretPage,
  renderSignInsPage,
  renderSignInsTokenPage,
  signedOutMessage,
} from "../sign-ins-page.js"

type ListedSignIn = Parameters<typeof signedOutMessage>[0][number]

const FORM = { formAction: "/oauth/sign-ins", pageId: "page-1" }
const LIST = { ...FORM, memberNames: [], canAddMembers: true }

/** 9:00 AM on March 1, 2026, in UTC. */
const MARCH_FIRST = DateTime.fromISO("2026-03-01T09:00:00Z", { zone: "utc" })

const createSignIn = (changedFields: Partial<ListedSignIn> = {}): ListedSignIn => ({
  id: "sign-in-1",
  appId: "https://app.example/client.json",
  appName: "Example App",
  date: { event: "signed_in", unixSeconds: MARCH_FIRST.toUnixInteger() },
  approvedBy: undefined,
  lastRenewedAt: MARCH_FIRST,
  signInCount: 1,
  ...changedFields,
})

/** Matches one row of the list. */
const ROW_PATTERN = /<li><label class="app">.*?<\/label><\/li>/gs

/** Matches an element of a row that holds text, capturing what is inside it. */
const ROW_TEXT_PATTERN = /<span class="app-(?:name|detail)[^>]*>(.*?)<\/span>/gs

/** Matches a time, capturing the instant the browser rewrites. */
const TIME_PATTERN = /<time datetime="([^"]+)" data-show="(day|minute)">[^<]*<\/time>/g

/** The lines of each row, with each time as its instant and precision. */
const readRows = (html: string): string[][] => {
  return [...html.matchAll(ROW_PATTERN)].map(([row]) => {
    return [...row.matchAll(ROW_TEXT_PATTERN)].map(([, text = ""]) => {
      return text.replace(TIME_PATTERN, "[$1 to the $2]")
    })
  })
}

/** Matches a form with its fields. */
const FORM_PATTERN = /<form method="POST" action="([^"]*)"[^>]*>(.*?)<\/form>/gs

/** Matches the name and value of a field a form sends as it is, or of a button. */
const SENT_FIELD_PATTERN =
  /<(?:input type="(?:hidden|checkbox)"|button type="submit") name="([^"]+)" value="([^"]+)"/g

/** What each form on a page sends, with no script involved. */
const readForms = (html: string): Array<{ action: string | undefined; fields: string[] }> => {
  return [...html.matchAll(FORM_PATTERN)].map(([, action, body = ""]) => ({
    action,
    fields: [...body.matchAll(SENT_FIELD_PATTERN)].map(([, name, value]) => `${name}=${value}`),
  }))
}

describe("the list of signed-in apps", () => {
  it("shows each app's name, last check-in, day of sign-in and approver", () => {
    const html = renderSignInsPage({
      ...LIST,
      signIns: [createSignIn(), createSignIn({ appName: "Other App", approvedBy: "alex" })],
    })

    const times = [
      "Last check-in [2026-03-01T09:00:00.000Z to the minute]",
      "Signed in [2026-03-01T09:00:00.000Z to the day]",
    ]
    expect(readRows(html)).toEqual([
      ["Example App", ...times, "Approved with your MCP token"],
      ["Other App", ...times, "Approved by alex"],
    ])
  })

  it("calls a registration's date the app's, not the sign-in's", () => {
    const date = { event: "app_registered", unixSeconds: MARCH_FIRST.toUnixInteger() } as const
    const html = renderSignInsPage({ ...LIST, signIns: [createSignIn({ date })] })

    expect(readRows(html)[0]?.[2]).toBe("App first connected [2026-03-01T09:00:00.000Z to the day]")
  })

  it("leaves the date out when none is known", () => {
    const html = renderSignInsPage({ ...LIST, signIns: [createSignIn({ date: undefined })] })

    expect(readRows(html)).toEqual([
      [
        "Example App",
        "Last check-in [2026-03-01T09:00:00.000Z to the minute]",
        "Approved with your MCP token",
      ],
    ])
  })

  it("warns when a row signs out several sign-ins", () => {
    const html = renderSignInsPage({ ...LIST, signIns: [createSignIn({ signInCount: 3 })] })

    expect(readRows(html)[0]?.at(-1)).toBe("Signs out 3 sign-ins of this app")
  })

  it.each([
    {
      label: "its document's host",
      appId: "https://app.example/client.json",
      shown: "app.example",
    },
    { label: "its ID", appId: "1b9d6bcd-app", shown: "1b9d6bcd-app" },
  ])("names an app with no visible name by $label", ({ appId, shown }) => {
    const zeroWidthSpace = String.fromCodePoint(0x200b)
    const html = renderSignInsPage({
      ...LIST,
      signIns: [
        createSignIn({ appId, appName: undefined }),
        createSignIn({ appId, appName: zeroWidthSpace }),
      ],
    })

    expect(readRows(html).map(([name]) => name)).toEqual([shown, shown])
  })

  it("shows markup in a name, an approver or an ID as text", () => {
    const html = renderSignInsPage({
      ...LIST,
      memberNames: ["<i>sam</i>"],
      signIns: [
        createSignIn({
          id: '"><script>',
          appName: "<b>App</b>",
          approvedBy: "<i>alex</i>",
        }),
      ],
      message: { tone: "done", text: "<u>done</u>" },
    })

    const [name, , , approver] = readRows(html)[0] ?? []
    expect([name, approver]).toEqual([
      "&lt;b&gt;App&lt;/b&gt;",
      "Approved by &lt;i&gt;alex&lt;/i&gt;",
    ])
    expect(["<b>", "<i>", "<u>", '"><script>'].filter((markup) => html.includes(markup))).toEqual(
      [],
    )
  })

  it("has forms that work without scripts", () => {
    const html = renderSignInsPage({
      ...LIST,
      signIns: [createSignIn(), createSignIn({ id: "sign-in-2" })],
    })

    expect(readForms(html)).toEqual([
      {
        action: "/oauth/sign-ins",
        fields: [
          "page_id=page-1",
          "sign_in_id=sign-in-1",
          "sign_in_id=sign-in-2",
          "action=sign_out",
        ],
      },
      { action: "/oauth/sign-ins", fields: ["page_id=page-1", "action=create_secret"] },
    ])
  })

  it("says so when no app is signed in, and offers nothing to sign out", () => {
    const html = renderSignInsPage({ ...LIST, signIns: [] })

    expect(html).toContain("<p>No app is signed in.</p>")
    expect(readForms(html).map(({ fields }) => fields)).toEqual([
      ["page_id=page-1", "action=create_secret"],
    ])
  })

  it("names the members the server started with", () => {
    const html = renderSignInsPage({ ...LIST, signIns: [], memberNames: ["alex", "sam", "maya"] })

    expect(html).toContain("Added already: alex, sam, and maya.")
  })

  it("explains why no one can be added, in place of the form", () => {
    const html = renderSignInsPage({ ...LIST, signIns: [], canAddMembers: false })

    expect(html).toContain("First set an <code>MCP_AUTH_TOKEN</code> of at least 32 characters.")
    expect(readForms(html)).toEqual([])
  })
})

describe("the message after signing apps out", () => {
  it.each([
    { label: "one app", appNames: ["Claude"], text: "Signed out Claude." },
    {
      label: "several sign-ins of one app beside another",
      appNames: ["Claude Code", "Claude", "Claude Code"],
      text: "Signed out Claude Code (2) and Claude.",
    },
    { label: "none, because they had ended", appNames: [], text: "Already signed out." },
  ])("names $label", ({ appNames, text }) => {
    const signedOut = appNames.map((appName) => createSignIn({ appName }))

    expect(signedOutMessage(signedOut)).toEqual({ tone: "done", text })
  })
})

describe("the page with a new secret", () => {
  /** Matches a value to copy. */
  const COPY_PATTERN = /<div class="copy"><code>([^<]*)<\/code>/g

  const renderFor = ({
    memberNames = [],
    mcpUrl = "https://vault.example/mcp",
  }: { memberNames?: ReadonlyArray<string>; mcpUrl?: string } = {}): string => {
    return renderNewSecretPage({
      ...FORM,
      name: "maya",
      secret: "s3cret",
      mcpUrl: new URL(mcpUrl),
      memberNames,
    })
  }

  it("shows the entry, the address and the secret, each to copy on its own", () => {
    const copied = [...renderFor().matchAll(COPY_PATTERN)].map(([, value]) => value)

    expect(copied).toEqual(["maya:s3cret", "https://vault.example/mcp", "s3cret"])
  })

  it("names the entries the setting has to keep", () => {
    expect(renderFor({ memberNames: ["alex", "sam"] })).toContain(
      "Keep the entries already there (alex and sam, and any you added since the server last started), with a comma between entries. Leaving one out signs that person out.",
    )
  })

  it.each([
    {
      label: "warns about an address on this computer",
      host: "http://localhost:8000",
      warnings: 1,
    },
    { label: "has no warning for an https address", host: "https://vault.example", warnings: 0 },
  ])("$label", ({ host, warnings }) => {
    const html = renderFor({ mcpUrl: `${host}/mcp` })

    expect(html.split("This address works only on the server's own computer.")).toHaveLength(
      warnings + 1,
    )
  })

  it("leads back to the list without the token", () => {
    expect(readForms(renderFor())).toEqual([
      { action: "/oauth/sign-ins", fields: ["page_id=page-1", "action=show_list"] },
    ])
  })
})

describe("the page before it is opened", () => {
  it("masks the token and escapes an error", () => {
    const html = renderSignInsTokenPage({ formAction: "/oauth/sign-ins", error: "<b>no</b>" })

    expect(html).toContain('<input type="password" id="token" name="token"')
    expect(html).toContain('role="status">&lt;b&gt;no&lt;/b&gt;</div>')
  })
})
