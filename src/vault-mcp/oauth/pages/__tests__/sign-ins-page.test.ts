import { runInNewContext } from "node:vm"
import { DateTime, Settings } from "luxon"
import { afterEach, beforeEach, describe, expect, it, onTestFinished, vi } from "vitest"
import {
  renderNewSecretPage,
  renderSignInsPage,
  renderSignInsTokenPage,
  signedOutMessage,
} from "../sign-ins-page.js"
import { readDeclarations } from "./helpers/read-declarations.js"

type ListedSignIn = Parameters<typeof signedOutMessage>[0][number]
type InstallMethod = NonNullable<Parameters<typeof renderNewSecretPage>[0]["installMethod"]>

const LIST = {
  pageId: "page-1",
  memberNames: [],
  canAddMembers: true,
  showLocalAddressNote: false,
  installMethod: undefined,
}

const PAGE_ADDRESS = "https://vault.example/oauth/sign-ins"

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

/** Matches a field a form sends, or its button, capturing the name and the value. A
 *  field the visitor types in has no value yet. */
const SENT_FIELD_PATTERN =
  /<(?:input type="(?:hidden|checkbox|text|password)"|button type="submit")(?: id="[^"]+")? name="([^"]+)"(?: value="([^"]+)")?/g

/** What each form on a page sends, with no script involved. A field the visitor types
 *  in is its name alone. */
const readForms = (html: string): Array<{ action: string | undefined; fields: string[] }> => {
  return [...html.matchAll(FORM_PATTERN)].map(([, action, body = ""]) => ({
    action,
    fields: [...body.matchAll(SENT_FIELD_PATTERN)].map(([, name = "", value]) => {
      return value === undefined ? name : `${name}=${value}`
    }),
  }))
}

/** Stands in for a page whose form carries the page's address. */
const createPageDocument = (pageAddress = PAGE_ADDRESS) => {
  return Object.assign(new EventTarget(), {
    querySelector: (selector: string) => {
      return selector === "form" ? { dataset: { pageAddress } } : null
    },
    querySelectorAll: () => [],
  })
}

/** Runs the page's scripts in page order. `browserGlobals` replaces the parts of the
 *  stand-in browser that a test reads. */
const runScripts = (html: string, browserGlobals: object): void => {
  const browser = {
    URL,
    document: createPageDocument(),
    history: { replaceState: () => undefined },
    isSecureContext: true,
    location: { origin: "https://vault.example", pathname: "/oauth/sign-ins" },
    window: new EventTarget(),
    setTimeout,
    clearTimeout,
    ...browserGlobals,
  }
  const [, ...fromEachScript] = html.split("<script>")
  for (const htmlFromScript of fromEachScript) {
    const [script = ""] = htmlFromScript.split("</script>")
    runInNewContext(script, browser)
  }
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

  it("says how many sign-ins a row signs out together", () => {
    const html = renderSignInsPage({ ...LIST, signIns: [createSignIn({ signInCount: 3 })] })

    expect(readRows(html)[0]?.at(-1)).toBe("3 sign-ins, signed out together")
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

  it("keeps a name of any length on one line, so it can't look like other rows", () => {
    const appName = "a".repeat(4500)
    const html = renderSignInsPage({ ...LIST, signIns: [createSignIn({ appName })] })

    expect(html).toContain(
      ".app-name{display:block;font-size:1rem;font-weight:500;color:#fafafa;white-space:nowrap;overflow:hidden;text-overflow:ellipsis}",
    )
    expect(html).toContain(`<span class="app-name">${appName}</span>`)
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

  it.each([
    { tone: "done", className: "notice" },
    { tone: "problem", className: "error" },
  ] as const)("shows a $tone message in the $className style", ({ tone, className }) => {
    const html = renderSignInsPage({
      ...LIST,
      signIns: [],
      message: { tone, text: "What happened." },
    })

    expect(html).toContain(`<div class="${className}" role="status">What happened.</div>`)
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
      { action: "/oauth/sign-ins", fields: ["page_id=page-1", "name", "action=create_secret"] },
    ])
  })

  // A finger needs 44 pixels. Every height is listed, because a height on a rule for one
  // field or button would replace the 44 pixels.
  it("makes every text field and button big enough for a phone", () => {
    const html = renderSignInsPage({ ...LIST, signIns: [] })

    expect(readDeclarations(html, /^(min-|max-)?height:/)).toEqual([
      "body min-height:100vh",
      "input[type=text],input[type=password] min-height:44px",
      ".primary min-height:44px",
      ".secondary,.reveal min-height:44px",
      ".app input height:1.35rem",
    ])
  })

  it("says so when no app is signed in, and offers nothing to sign out", () => {
    const html = renderSignInsPage({ ...LIST, signIns: [] })

    expect(html).toContain("<p>No app is signed in.</p>")
    expect(readForms(html).map(({ fields }) => fields)).toEqual([
      ["page_id=page-1", "name", "action=create_secret"],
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

describe("the times on the list", () => {
  /** Matches a time, capturing its instant, its precision and the server's text. */
  const TIME_TEXT_PATTERN = /<time datetime="([^"]+)" data-show="(day|minute)">([^<]*)<\/time>/g

  /** Turns every space into a plain one. English times hold a narrow no-break space. */
  const toPlainSpaces = (text: string): string => text.replace(/\s/g, " ")

  it("are in the server's time zone for a browser without scripts", () => {
    Settings.defaultZone = "utc"
    onTestFinished(() => {
      Settings.defaultZone = "system"
    })
    const html = renderSignInsPage({ ...LIST, signIns: [createSignIn()] })

    const texts = [...html.matchAll(TIME_TEXT_PATTERN)].map(([, , , text = ""]) => {
      return toPlainSpaces(text)
    })
    expect(texts).toEqual(["Mar 1, 2026, 9:00 AM UTC", "Mar 1, 2026"])
  })

  it("change to the visitor's time zone, with the year only when it is another one", () => {
    /** The clock of a visitor in Tokyo, whose browser is in English. */
    class TokyoDate extends Date {
      constructor(value = "2026-06-01T00:00:00Z") {
        super(value)
      }
      override toLocaleString(
        _locales?: Intl.LocalesArgument,
        options?: Intl.DateTimeFormatOptions,
      ): string {
        return super.toLocaleString("en-US", { ...options, timeZone: "Asia/Tokyo" })
      }
    }
    const lastYear = DateTime.fromISO("2025-08-10T20:00:00Z")
    const html = renderSignInsPage({
      ...LIST,
      signIns: [
        createSignIn({ date: { event: "signed_in", unixSeconds: lastYear.toUnixInteger() } }),
      ],
    })
    const times = [...html.matchAll(TIME_TEXT_PATTERN)].map(([, dateTime, show, text = ""]) => ({
      dateTime,
      dataset: { show },
      textContent: text,
    }))

    runScripts(html, {
      Date: TokyoDate,
      document: Object.assign(new EventTarget(), {
        querySelectorAll: (selector: string) => (selector === "time" ? times : []),
      }),
    })

    expect(times.map(({ textContent }) => toPlainSpaces(textContent))).toEqual([
      "Mar 1, 6:00 PM",
      "Aug 11, 2025",
    ])
  })
})

describe("a pressed button", () => {
  beforeEach(() => vi.useFakeTimers())
  afterEach(() => vi.useRealTimers())

  /** Matches a submit button, capturing its pressed text, if it has one, and its own. */
  const SUBMIT_BUTTON_PATTERN = /<button type="submit"[^>]*?(?: data-pressed="([^"]+)")?>([^<]*)</g

  /** Matches a form's feedback restoration policy. */
  const FEEDBACK_RESET_PATTERN = /data-feedback-reset="([^"]+)"/

  /** Loads the page's script with a stand-in for each rendered form and submit button. */
  const loadButtonForms = (html: string) => {
    const pageDocument = createPageDocument()
    const pageWindow = new EventTarget()
    runScripts(html, { document: pageDocument, window: pageWindow })
    const forms = [...html.matchAll(FORM_PATTERN)].flatMap(([formHtml]) => {
      const feedbackReset = FEEDBACK_RESET_PATTERN.exec(formHtml)?.[1]
      return [...formHtml.matchAll(SUBMIT_BUTTON_PATTERN)].map(([, pressed, textContent = ""]) => {
        const formClasses = new Set<string>()
        const form = {
          dataset: { feedbackReset },
          classList: {
            add: (name: string) => formClasses.add(name),
            remove: (name: string) => formClasses.delete(name),
            contains: (name: string) => formClasses.has(name),
          },
        }
        const button = { dataset: { pressed }, textContent }
        const press = (): boolean => {
          // The event reaches the document, and its target stays the form.
          const submitEvent = Object.defineProperties(new Event("submit", { cancelable: true }), {
            target: { value: form },
            submitter: { value: button },
          })
          return pageDocument.dispatchEvent(submitEvent)
        }
        const readState = () => ({ text: button.textContent, classes: [...formClasses] })
        return { press, readState }
      })
    })
    return { pageWindow, forms }
  }

  it.each([
    {
      label: "the page before it is opened",
      html: renderSignInsTokenPage({ pageAddress: PAGE_ADDRESS }),
      originalTexts: ["Open"],
      pressedTexts: ["Opening…"],
    },
    {
      label: "the open page",
      html: renderSignInsPage({ ...LIST, signIns: [createSignIn()] }),
      originalTexts: ["Sign out selected", "Create secret"],
      pressedTexts: ["Signing out…", "Creating…"],
    },
  ])(
    "on $label keeps pending feedback through departure",
    ({ html, originalTexts, pressedTexts }) => {
      const page = loadButtonForms(html)

      expect(page.forms.map((form) => form.press())).toEqual(pressedTexts.map(() => true))
      expect(page.forms.map((form) => form.readState())).toEqual(
        pressedTexts.map((text) => ({ text, classes: ["sent"] })),
      )
      page.pageWindow.dispatchEvent(new Event("pagehide"))
      vi.advanceTimersByTime(9_999)

      expect(page.forms.map((form) => form.press())).toEqual(pressedTexts.map(() => false))
      expect(page.forms.map((form) => form.readState())).toEqual(
        pressedTexts.map((text) => ({ text, classes: ["sent"] })),
      )
      vi.advanceTimersByTime(1)

      expect(page.forms.map((form) => form.readState())).toEqual(
        originalTexts.map((text) => ({ text, classes: [] })),
      )
      expect(page.forms.map((form) => form.press())).toEqual(pressedTexts.map(() => true))
    },
  )
})

describe("a reload", () => {
  it.each([
    {
      label: "a refusal",
      html: renderSignInsTokenPage({ pageAddress: PAGE_ADDRESS, error: "Wrong token." }),
    },
    { label: "the list", html: renderSignInsPage({ ...LIST, signIns: [] }) },
    {
      label: "the page with a new secret",
      html: renderNewSecretPage({
        pageId: "page-1",
        name: "maya",
        secret: "s3cret",
        mcpUrl: new URL("https://vault.example/mcp"),
        memberNames: [],
        installMethod: undefined,
      }),
    },
  ])("does not send the form that opened $label again", ({ html }) => {
    const replaceState = vi.fn()

    runScripts(html, { history: { replaceState } })

    // A browser forgets the form of an entry that is replaced, address unchanged.
    expect(replaceState.mock.calls).toEqual([[null, "", "/oauth/sign-ins"]])
  })
})

describe("the parts of the list page that depend on the install", () => {
  /** What the help says about changing a setting. */
  const readChangeSettingHelp = (installMethod: InstallMethod | undefined): string => {
    const html = renderSignInsPage({ ...LIST, signIns: [], installMethod })
    const [, fromHelp = ""] = html.split("<summary>How to change a setting</summary>")
    const [help = ""] = fromHelp.split("</details>")
    return help.trim().split(/\s+/).join(" ")
  }

  it("gives the install's steps for changing a setting after a device is lost", () => {
    expect(readChangeSettingHelp("compose")).toBe(
      "<ol> <li>Change it in the <code>.env</code> file next to your <code>docker-compose.yml</code>.</li> <li>In that folder, run <code>docker compose up -d</code>.</li> </ol>",
    )
  })

  it("says to enter the whole list again only where the saved one can be hidden", () => {
    const installMethods = ["render", "railway", "aws", "cli", "compose", undefined] as const
    const advice = installMethods.map((installMethod) => {
      const html = renderSignInsPage({ ...LIST, signIns: [], installMethod })
      return html.split("\n").filter((line) => line.includes("replace that entry"))
    })

    const replaceEntry =
      "    <li>If it may have a secret from <code>MEMBER_SECRETS</code>, its own or another person's, replace that entry. Until then, an app can sign in with that secret again."
    expect(advice).toEqual([
      [`${replaceEntry}</li>`],
      [
        `${replaceEntry} Railway doesn't show a sealed variable, so enter its whole list again.</li>`,
      ],
      [`${replaceEntry} GitHub doesn't show a saved secret, so enter its whole list again.</li>`],
      [`${replaceEntry}</li>`],
      [`${replaceEntry}</li>`],
      [`${replaceEntry}</li>`],
    ])
  })

  it("sends the owner of an AWS deployment to the guide for changing the token", () => {
    const [, tokenNote = ""] = readChangeSettingHelp("aws").split("</ol> ")

    expect(tokenNote).toBe(
      '<p><code>MCP_AUTH_TOKEN</code> is kept in more places than that. Follow <a href="https://github.com/aliasunder/vault-cortex/blob/main/DEPLOY.md#rotating-mcp_auth_token">Rotating <code>MCP_AUTH_TOKEN</code></a> to change it.</p>',
    )
  })

  it("names the CLI's own command only on a CLI install", () => {
    const installMethods = ["render", "railway", "aws", "cli", "compose", undefined] as const
    const commandLines = installMethods.map((installMethod) => {
      const html = renderSignInsPage({ ...LIST, signIns: [], installMethod })
      const lines = html.split("\n").filter((line) => line.includes("member add"))
      return { installMethod, lines }
    })

    const cliLine =
      '<p class="muted">You can also use the CLI: in the folder where you ran <code>init</code>, run <code>npx vault-cortex@latest member add alex-laptop</code>. If <code>init</code> put its files in a folder other than <code>./vault-cortex</code>, add <code>--dir</code> with that folder. The command saves the entry, restarts the server and shows the secret.</p>'
    expect(commandLines).toEqual([
      { installMethod: "render", lines: [] },
      { installMethod: "railway", lines: [] },
      { installMethod: "aws", lines: [] },
      { installMethod: "cli", lines: [cliLine] },
      { installMethod: "compose", lines: [] },
      { installMethod: undefined, lines: [] },
    ])
  })
})

describe("the message after signing apps out", () => {
  it.each([
    {
      label: "one app",
      appNames: ["Claude"],
      text: "Signed out Claude. If you lost a device, the help below says what else to do.",
    },
    {
      label: "several sign-ins of one app",
      appNames: ["Claude Code", "Claude", "Claude Code"],
      text: "Signed out Claude Code (2) and Claude. If you lost a device, the help below says what else to do.",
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

  const renderFor = (
    memberNames: ReadonlyArray<string> = [],
    installMethod?: InstallMethod,
  ): string => {
    return renderNewSecretPage({
      pageId: "page-1",
      name: "maya",
      secret: "s3cret",
      mcpUrl: new URL("https://vault.example/mcp"),
      memberNames,
      installMethod,
    })
  }

  const OTHER_ENTRIES_HINT =
    "If the setting already has entries, keep them, with a comma between entries."

  it.each<{
    label: string
    installMethod?: InstallMethod
    place: string
    hint: string
    apply: string
  }>([
    {
      label: "Render",
      installMethod: "render",
      place: "on your service's <strong>Environment</strong> tab on Render",
      hint: OTHER_ENTRIES_HINT,
      apply: "Save and deploy the change.",
    },
    {
      label: "Railway",
      installMethod: "railway",
      place: "on your service's <strong>Variables</strong> tab on Railway",
      hint: `${OTHER_ENTRIES_HINT} Railway doesn't show a sealed variable, so enter its whole list again.`,
      apply: "Apply the staged change.",
    },
    {
      label: "the AWS deployment",
      installMethod: "aws",
      place:
        "in your GitHub repository's Actions secrets, or in <code>~/.config/vault-cortex/.env</code> if you deploy from your computer",
      hint: `${OTHER_ENTRIES_HINT} GitHub doesn't show a saved secret, so enter its whole list again.`,
      apply:
        'Deploy the change: <ul class="plain"> <li>From GitHub: run the <strong>Force Deploy</strong> workflow.</li> <li>From your computer: run <code>npm run lightsail:up</code>.</li> </ul> <p class="hint">If you deploy both ways, change it in both places. Otherwise the next deploy from the other one brings the old value back.</p>',
    },
    {
      label: "the CLI",
      installMethod: "cli",
      place: "in the <code>.env</code> file that <code>init</code> made",
      hint: OTHER_ENTRIES_HINT,
      apply:
        "In the folder where you ran <code>init</code>, run <code>npx vault-cortex@latest restart</code>. If <code>init</code> put its files in a folder other than <code>./vault-cortex</code>, add <code>--dir</code> with that folder.",
    },
    {
      label: "Docker Compose",
      installMethod: "compose",
      place: "in the <code>.env</code> file next to your <code>docker-compose.yml</code>",
      hint: OTHER_ENTRIES_HINT,
      apply: "In that folder, run <code>docker compose up -d</code>.",
    },
    {
      label: "every Docker way when the install is not known",
      place: "in the place where you keep <code>MCP_AUTH_TOKEN</code>",
      hint: OTHER_ENTRIES_HINT,
      apply:
        'Apply the change: <ul class="plain"> <li>Docker Compose: run <code>docker compose up -d</code>.</li> <li>The CLI: run <code>npx vault-cortex@latest restart</code>. If <code>init</code> put its files in a folder other than <code>./vault-cortex</code>, add <code>--dir</code> with that folder.</li> <li><code>docker run</code>: remove the container and run your command again.</li> </ul>',
    },
  ])("gives the steps of $label", ({ installMethod, place, hint, apply }) => {
    const html = renderFor([], installMethod)

    const [, fromSteps = ""] = html.split("<ol>")
    const [settingSteps = ""] = fromSteps.split("<li>Connect the new app:")
    const entryField =
      '<div class="copy"><code>maya:s3cret</code><button type="button" class="secondary" data-copy hidden aria-label="Copy the entry">Copy</button></div>'
    expect(settingSteps.trim().split(/\s+/).join(" ")).toBe(
      `<li>Add this to <code>MEMBER_SECRETS</code> ${place}. ${entryField} <p class="hint">${hint}</p> </li> <li>${apply}</li>`,
    )
  })

  it("shows the entry, the address and the secret, each to copy on its own", () => {
    const copied = [...renderFor().matchAll(COPY_PATTERN)].map(([, value]) => value)

    expect(copied).toEqual(["maya:s3cret", "https://vault.example/mcp", "s3cret"])
  })

  it("names the entries the setting has to keep", () => {
    expect(renderFor(["alex", "sam"])).toContain(
      "Keep the entries already there (alex and sam, and any you haven't applied yet), with a comma between entries. Leaving one out signs that person out.",
    )
  })

  it("says to keep other entries when the server started with none", () => {
    expect(renderFor([])).toContain(
      '<p class="hint">If the setting already has entries, keep them, with a comma between entries.</p>',
    )
  })

  it("shows markup in a listed name as text", () => {
    const html = renderFor(["<i>sam</i>"])

    expect(html).toContain("Keep the entries already there (&lt;i&gt;sam&lt;/i&gt;, and any")
    expect(html).not.toContain("<i>")
  })

  describe("beside each value", () => {
    /** Matches a value with its hidden Copy button, capturing the value. */
    const COPY_BUTTON_PATTERN =
      /<code>([^<]*)<\/code><button type="button" class="secondary" data-copy hidden/g

    /** Loads the page in a browser with the given clipboard. */
    const loadCopyButtons = (clipboard: { writeText: (text: string) => unknown } | undefined) => {
      const html = renderFor()
      const buttons = [...html.matchAll(COPY_BUTTON_PATTERN)].map(([, value]) => {
        return Object.assign(new EventTarget(), {
          hidden: true,
          textContent: "Copy",
          previousElementSibling: { textContent: value },
        })
      })
      runScripts(html, {
        document: {
          querySelectorAll: (selector: string) => (selector === "[data-copy]" ? buttons : []),
        },
        navigator: { clipboard },
        setTimeout: vi.fn(),
      })
      return buttons
    }

    it("offers a button that copies that value", async () => {
      const writeText = vi.fn()
      const buttons = loadCopyButtons({ writeText })
      const hiddenStates = buttons.map(({ hidden }) => hidden)

      for (const button of buttons) button.dispatchEvent(new Event("click"))
      await vi.waitFor(() => {
        expect(buttons.map(({ textContent }) => textContent)).toEqual([
          "Copied",
          "Copied",
          "Copied",
        ])
      })

      expect(hiddenStates).toEqual([false, false, false])
      expect(writeText.mock.calls).toEqual([
        ["maya:s3cret"],
        ["https://vault.example/mcp"],
        ["s3cret"],
      ])
    })

    it("names each button by what it copies, for a screen reader", () => {
      const buttonNames = [
        ...renderFor().matchAll(/<code>([^<]*)<\/code><button[^>]* aria-label="([^"]+)"/g),
      ].map(([, value, name]) => ({ value, name }))

      expect(buttonNames).toEqual([
        { value: "maya:s3cret", name: "Copy the entry" },
        { value: "https://vault.example/mcp", name: "Copy the address" },
        { value: "s3cret", name: "Copy the secret" },
      ])
    })

    it("hides the button where the browser offers no clipboard", () => {
      expect(loadCopyButtons(undefined).map(({ hidden }) => hidden)).toEqual([true, true, true])
    })
  })

  it("leads back to the list without the token", () => {
    expect(readForms(renderFor())).toEqual([
      { action: "/oauth/sign-ins", fields: ["page_id=page-1", "action=show_list"] },
    ])
  })
})

describe("the page before it is opened", () => {
  it("titles the browser tab", () => {
    const title = /<title>([^<]*)<\/title>/.exec(
      renderSignInsTokenPage({ pageAddress: PAGE_ADDRESS }),
    )?.[1]

    expect(title).toBe("Signed-in apps — Vault Cortex")
  })

  it("carries its own address, which the script below reads", () => {
    const html = renderSignInsTokenPage({ pageAddress: PAGE_ADDRESS })

    expect(html).toContain(
      `<form method="POST" action="/oauth/sign-ins" data-page-address="${PAGE_ADDRESS}">`,
    )
  })

  it.each([
    {
      label: "moves a visitor who came to another address over plain http",
      pageAddress: PAGE_ADDRESS,
      visited: { isSecureContext: false, origin: "http://203.0.113.5:8000" },
      movesTo: [[PAGE_ADDRESS]],
    },
    {
      label: "stays at another address over https",
      pageAddress: PAGE_ADDRESS,
      visited: { isSecureContext: true, origin: "https://other.example" },
      movesTo: [],
    },
    {
      label: "stays at its own address when that is plain http",
      pageAddress: "http://localhost:8000/oauth/sign-ins",
      visited: { isSecureContext: false, origin: "http://localhost:8000" },
      movesTo: [],
    },
  ])("$label", ({ pageAddress, visited: { isSecureContext, origin }, movesTo }) => {
    const replace = vi.fn()
    const location = { origin, pathname: "/oauth/sign-ins", replace }

    runScripts(renderSignInsTokenPage({ pageAddress }), {
      document: createPageDocument(pageAddress),
      isSecureContext,
      location,
    })

    expect(replace.mock.calls).toEqual(movesTo)
  })

  it("masks the token", () => {
    expect(renderSignInsTokenPage({ pageAddress: PAGE_ADDRESS })).toContain(
      '<input type="password" id="token" name="token"',
    )
  })

  it("sends the typed token without scripts", () => {
    expect(readForms(renderSignInsTokenPage({ pageAddress: PAGE_ADDRESS }))).toEqual([
      { action: "/oauth/sign-ins", fields: ["token"] },
    ])
  })

  it("shows markup in an error as text", () => {
    const html = renderSignInsTokenPage({ pageAddress: PAGE_ADDRESS, error: "<b>no</b>" })

    expect(html).toContain('role="status">&lt;b&gt;no&lt;/b&gt;</div>')
  })
})
