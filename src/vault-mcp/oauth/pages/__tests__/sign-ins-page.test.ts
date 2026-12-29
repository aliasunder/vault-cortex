import { runInNewContext } from "node:vm"
import { createFormScriptHarness } from "../../../http/utils/__tests__/helpers/form-script-harness.js"
import { DateTime, Settings } from "luxon"
import { afterEach, beforeEach, describe, expect, it, onTestFinished, vi } from "vitest"
import { renderNewSecretPage, renderSignInsPage, renderSignInsTokenPage } from "../sign-ins-page.js"
import { readDeclarations } from "./helpers/read-declarations.js"

type SignInsPage = Parameters<typeof renderSignInsPage>[0]
type ListedSignIn = SignInsPage["signIns"][number]
type LastAction = NonNullable<SignInsPage["lastAction"]>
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

/** Matches a tag that stands inside a sentence, so no space belongs in its place. */
const INLINE_TAG_PATTERN = /<\/?(?:a|code|strong)\b[^>]*>/g

/** The words of some HTML, without its tags. */
const toWords = (html: string): string => {
  const words = html.replace(INLINE_TAG_PATTERN, "").replace(/<[^>]*>/g, " ")
  return words.trim().split(/\s+/).join(" ")
}

/** Matches the start of a part that opens and closes, capturing whether the server sent
 *  it open and the line that opens it, or the end of one. */
const FOLD_EDGE_PATTERN =
  /<details(?: id="[^"]+")?( open)?>\s*<summary>([^<]*)<\/summary>|<\/details>/g

type Fold = { summary: string; isOpen: boolean; bodyHtml: string }

/** Every part of a page that opens and closes, in page order. The body of an outer part
 *  includes the parts inside it. */
const readFolds = (html: string): Fold[] => {
  const folds: Array<Fold & { bodyStart: number }> = []
  const unclosed: Array<Fold & { bodyStart: number }> = []

  // Each end closes the last part still open, so the edges are read in page order.
  for (const edge of html.matchAll(FOLD_EDGE_PATTERN)) {
    const [text, open, summary] = edge

    if (summary !== undefined) {
      const fold = {
        summary,
        isOpen: Boolean(open),
        bodyHtml: "",
        bodyStart: edge.index + text.length,
      }
      folds.push(fold)
      unclosed.push(fold)
      continue
    }
    const closed = unclosed.pop()

    if (!closed) throw new Error("a part ends that never started")
    closed.bodyHtml = html.slice(closed.bodyStart, edge.index)
  }
  return folds.map(({ summary, isOpen, bodyHtml }) => ({ summary, isOpen, bodyHtml }))
}

const readFoldWords = (html: string, summary: string): string => {
  const fold = readFolds(html).find((candidate) => candidate.summary === summary)

  if (!fold) throw new Error(`the page has no part "${summary}"`)
  return toWords(fold.bodyHtml)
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

/** Matches a value with its hidden Copy button, capturing the value. */
const COPY_BUTTON_PATTERN =
  /<code>([^<]*)<\/code><button type="button" class="secondary" data-copy hidden/g

/** Each value to copy with the name a screen reader gives its button. */
const readCopyButtonNames = (html: string): Array<{ value: string; name: string }> => {
  return [...html.matchAll(/<code>([^<]*)<\/code><button[^>]* aria-label="([^"]+)"/g)].map(
    ([, value = "", name = ""]) => ({ value, name }),
  )
}

/** Loads a page in a browser with the given clipboard and returns its Copy buttons. */
const loadCopyButtons = ({
  html,
  clipboard,
}: {
  html: string
  clipboard: { writeText: (text: string) => unknown } | undefined
}) => {
  const buttons = [...html.matchAll(COPY_BUTTON_PATTERN)].map(([, value]) => {
    return Object.assign(new EventTarget(), {
      hidden: true,
      textContent: "Copy",
      previousElementSibling: { textContent: value },
    })
  })
  runScripts(html, {
    document: Object.assign(new EventTarget(), {
      querySelectorAll: (selector: string) => (selector === "[data-copy]" ? buttons : []),
    }),
    navigator: { clipboard },
    setTimeout: vi.fn(),
  })
  return buttons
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
    })

    const [name, , , approver] = readRows(html)[0] ?? []
    expect([name, approver]).toEqual([
      "&lt;b&gt;App&lt;/b&gt;",
      "Approved by &lt;i&gt;alex&lt;/i&gt;",
    ])
    expect(["<b>", "<i>", '"><script>'].filter((markup) => html.includes(markup))).toEqual([])
  })

  it("has forms that work without scripts", () => {
    const html = renderSignInsPage({
      ...LIST,
      signIns: [createSignIn(), createSignIn({ id: "sign-in-2" })],
    })

    expect(readForms(html)).toEqual([
      { action: "/oauth/sign-ins", fields: ["page_id=page-1", "name", "action=create_secret"] },
      {
        action: "/oauth/sign-ins",
        fields: [
          "page_id=page-1",
          "sign_in_id=sign-in-1",
          "sign_in_id=sign-in-2",
          "action=sign_out",
        ],
      },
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

  // The line has no min-height. Its text is 1.425rem high and its padding adds 1.4rem,
  // which makes 45.2 pixels.
  it("makes the line that opens a part big enough for a phone", () => {
    const html = renderSignInsPage({ ...LIST, signIns: [] })

    const sizes = readDeclarations(html, /^(padding|font-size|line-height):/)
    expect(sizes.filter((declaration) => declaration.startsWith("summary "))).toEqual([
      "summary padding:.7rem 0",
      "summary font-size:.95rem",
      "summary line-height:1.5",
    ])
  })

  it("explains check-ins, what the list can't show and what a sign-out does", () => {
    const html = renderSignInsPage({ ...LIST, signIns: [createSignIn()] })

    const notes = [...html.matchAll(/<p class="muted">(.*?)<\/p>/gs)].map(([, note]) => note)
    expect(notes).toEqual([
      "An app in use checks in about every 6 hours. A check-in doesn't show whether anyone read your notes. The server doesn't know which device an app is on. Claude's web, desktop and phone apps on one account sign out together.",
      "A signed-out app loses access at once, and comes back only when someone approves it again.",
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

    expect(readFoldWords(html, "Add a person or device")).toContain(
      "Added already: alex, sam, and maya.",
    )
    expect(readFoldWords(html, "Remove a person or device")).toContain(
      "Added: alex, sam, and maya.",
    )
  })

  it("shows markup in a member's name as text", () => {
    const html = renderSignInsPage({ ...LIST, signIns: [], memberNames: ["<i>sam</i>"] })

    expect(html).toContain("Added already: &lt;i&gt;sam&lt;/i&gt;.")
    expect(html).toContain("Added: &lt;i&gt;sam&lt;/i&gt;.")
    expect(html).not.toContain("<i>")
  })

  it.each(["cli", "compose"] as const)(
    "explains why no one can be added, in place of the form, on %s",
    (installMethod) => {
      const html = renderSignInsPage({
        ...LIST,
        signIns: [],
        canAddMembers: false,
        installMethod,
      })

      expect(readFoldWords(html, "Add a person or device")).toBe(
        "First set an MCP_AUTH_TOKEN of at least 32 characters. The server doesn't start with a shorter one once other people have secrets.",
      )
      expect(readForms(html)).toEqual([])
    },
  )

  it.each([
    { label: "says", showLocalAddressNote: true },
    { label: "does not say", showLocalAddressNote: false },
  ])("$label that a local address works only on its own computer", ({ showLocalAddressNote }) => {
    const html = renderSignInsPage({ ...LIST, signIns: [], showLocalAddressNote })

    const addWords = readFoldWords(html, "Add a person or device")
    expect(
      addWords.includes(
        "This server's address works only on its own computer. To connect another device, give the server an https address first.",
      ),
    ).toBe(showLocalAddressNote)
  })
})

describe("the parts around the list", () => {
  const readFoldStates = (html: string): Array<[summary: string, isOpen: boolean]> => {
    return readFolds(html).map(({ summary, isOpen }) => [summary, isOpen])
  }

  it("are closed on the page the token opens", () => {
    const html = renderSignInsPage({ ...LIST, signIns: [], memberNames: ["sam"] })

    expect(readFoldStates(html)).toEqual([
      ["Lost a device?", false],
      ["Add a person or device", false],
      ["Don't know an app?", false],
      ["Remove a person or device", false],
      ["Change your MCP token", false],
    ])
  })

  it("leave out what needs a member while there is none", () => {
    const html = renderSignInsPage({ ...LIST, signIns: [] })

    expect(readFoldStates(html).map(([summary]) => summary)).toEqual([
      "Lost a device?",
      "Add a person or device",
      "Don't know an app?",
      "Change your MCP token",
    ])
    expect(readFoldWords(html, "Lost a device?")).toBe(
      "Sign out its apps, below. If you can't tell which they are, sign out every app that could be on it. If it uses Claude, log it out in your Claude account's settings too. Otherwise it gets back in the next time you approve Claude. If someone could read your MCP token on it, in a config file or an unlocked password manager, change the token too, on the computer that runs the server. “Change your MCP token” below says how.",
    )
    expect(readFoldWords(html, "Don't know an app?")).toBe(
      "Sign it out. If you never approved it, someone else may have your MCP token. Change the token, below.",
    )
    expect(html).not.toContain("Added already")
  })

  it("say what to do about a member's secret when there are members", () => {
    const html = renderSignInsPage({ ...LIST, signIns: [], memberNames: ["sam"] })

    expect(readFoldWords(html, "Lost a device?")).toBe(
      "Sign out its apps, below. If you can't tell which they are, sign out every app that could be on it. If it uses Claude, log it out in your Claude account's settings too. Otherwise it gets back in the next time you approve Claude. If someone could read your MCP token on it, in a config file or an unlocked password manager, change the token too, on the computer that runs the server. “Change your MCP token” below says how. If its apps were approved by a name, remove that name too, as “Remove a person or device” below says. Then add it again with a new secret.",
    )
    expect(readFoldWords(html, "Don't know an app?")).toBe(
      "Sign it out. If its line names a person, ask them. If nobody knows it, someone else may have what it was approved with. Change your MCP token or remove that person, below.",
    )
  })
})

describe("the page after a refused name", () => {
  const renderRefused = ({
    refusal,
    typedName = "sam",
    installMethod,
  }: {
    refusal: Extract<LastAction, { kind: "name_refused" }>["refusal"]
    typedName?: string
    installMethod?: InstallMethod
  }): string => {
    return renderSignInsPage({
      ...LIST,
      signIns: [],
      memberNames: ["sam"],
      installMethod,
      lastAction: { kind: "name_refused", typedName, refusal },
    })
  }

  /** Matches the reason above the name field and the field's own tag. */
  const REFUSED_FIELD_PATTERN =
    /<div class="error" id="name-problem">([^<]*)<\/div>\s*(<input type="text"[^>]*>)/

  it.each([
    { refusal: { status: "name_missing" }, reason: "Type a name first." },
    {
      refusal: { status: "name_not_allowed" },
      reason: "A name can hold letters, digits, spaces, dots, hyphens and underscores.",
    },
    {
      refusal: { status: "name_listed", name: "sam" },
      reason:
        "sam is added already. For a new secret, remove sam first, as “Remove a person or device” below says. Once the server has restarted, add them again.",
    },
  ] as const)("says why beside the field for $refusal.status", ({ refusal, reason }) => {
    expect(REFUSED_FIELD_PATTERN.exec(renderRefused({ refusal }))?.[1]).toBe(reason)
  })

  it("keeps what was typed and puts the cursor there", () => {
    const html = renderRefused({ refusal: { status: "name_not_allowed" }, typedName: "sam,maya" })

    expect(REFUSED_FIELD_PATTERN.exec(html)?.[2]).toBe(
      '<input type="text" id="name" name="name" value="sam,maya" autofocus aria-invalid="true" aria-describedby="name-problem" placeholder="alex" required autocomplete="off" autocapitalize="off" spellcheck="false">',
    )
  })

  it("shows markup in the typed and the listed name as text", () => {
    const html = renderRefused({
      refusal: { status: "name_listed", name: '"><i>' },
      typedName: '"><i>',
    })

    expect(html).toContain(' value="&quot;&gt;&lt;i&gt;" ')
    expect(html).toContain('id="name-problem">&quot;&gt;&lt;i&gt; is added already.')
    expect(html).not.toContain("<i>")
  })

  it.each([
    { installMethod: "railway", openParts: ["Add a person or device"] },
    {
      installMethod: "cli",
      openParts: ["Add a person or device", "Make the secret here instead (more steps)"],
    },
  ] as const)("opens only the parts the field is in on $installMethod", (testCase) => {
    const { installMethod, openParts } = testCase
    const html = renderRefused({ refusal: { status: "name_missing" }, installMethod })

    const opened = readFolds(html).filter(({ isOpen }) => isOpen)
    expect(opened.map(({ summary }) => summary)).toEqual(openParts)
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
        const harness = createFormScriptHarness({ feedbackReset, pageDocument, pageWindow })
        const button = { dataset: { pressed }, textContent }
        const press = (): boolean => harness.press(button)
        const readState = () => ({ text: button.textContent, classes: [...harness.formClasses] })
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
      originalTexts: ["Create secret", "Sign out selected"],
      pressedTexts: ["Creating…", "Signing out…"],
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
        showLocalAddressNote: false,
        memberNames: [],
        installMethod: undefined,
      }),
    },
  ])("does not send the form that opened $label again", ({ html }) => {
    const replaceState = vi.fn()

    runScripts(html, { history: { replaceState } })

    // A browser forgets the form of an entry that is replaced, address unchanged.
    expect(replaceState).toHaveBeenCalledTimes(1)
    expect(replaceState).toHaveBeenCalledWith(null, "", "/oauth/sign-ins")
  })
})

describe("the parts of the list page that depend on the install", () => {
  const NAME_FORM_WORDS = "Name Create secret"
  const ADD_INTRO =
    "Each gets a secret of their own to approve apps with, so your MCP token stays with you and you can remove one without the others. A secret gives full access to the vault. Make one for all of a person's devices, or one for a single device, such as alex-laptop. Added already: sam."
  const REMOVE_INTRO =
    "Added: sam. Signing out their apps isn't enough, because their secret still works."
  const TOKEN_INTRO =
    "This signs everyone out, so sign in again with the new token on the devices you keep. It is also the only way to stop an app that sends the token itself, such as a script. Those aren't listed here."
  const NEW_TOKEN =
    "Use at least 32 new random letters and digits, which a password manager can make."
  const DIR_NOTE = "If you gave init another folder, add --dir with that folder."
  const COMMAND_PLACE =
    "On the computer that runs the server, in the folder where you ran init (the one that holds the vault-cortex folder), run this with the name at the end:"

  it.each<{
    label: string
    installMethod?: InstallMethod
    add: string
    remove: string
    changeToken: string
  }>([
    {
      label: "Render",
      installMethod: "render",
      add: `You then add the new entry to MEMBER_SECRETS yourself, on your service's Environment tab on Render, and apply the change. ${NAME_FORM_WORDS}`,
      remove:
        "Delete their name and the secret after it from MEMBER_SECRETS on your service's Environment tab on Render. If it is the only entry, delete the whole setting. Save and deploy the change. That signs out their apps.",
      changeToken: `Change MCP_AUTH_TOKEN on your service's Environment tab on Render. ${NEW_TOKEN} Save and deploy the change.`,
    },
    {
      label: "Railway",
      installMethod: "railway",
      add: `You then add the new entry to MEMBER_SECRETS yourself, on your service's Variables tab on Railway, and apply the change. ${NAME_FORM_WORDS}`,
      remove:
        "Delete their name and the secret after it from MEMBER_SECRETS on your service's Variables tab on Railway. If it is the only entry, delete the whole setting. Apply the staged change: press Details, then Deploy. That signs out their apps.",
      changeToken: `Change MCP_AUTH_TOKEN on your service's Variables tab on Railway. ${NEW_TOKEN} Apply the staged change: press Details, then Deploy.`,
    },
    {
      label: "the AWS deployment",
      installMethod: "aws",
      add: `You then add the new entry to MEMBER_SECRETS yourself, in your GitHub repository's Actions secrets, or in ~/.config/vault-cortex/.env if you deploy from your computer, and apply the change. ${NAME_FORM_WORDS}`,
      remove:
        "Delete their name and the secret after it from MEMBER_SECRETS in your GitHub repository's Actions secrets, or in ~/.config/vault-cortex/.env if you deploy from your computer. If it is the only entry, delete the whole setting. Deploy the change: From GitHub: run the Force Deploy workflow. From your computer: run npm run lightsail:up. If you deploy both ways, change it in both places. Otherwise the next deploy from the other one brings the old value back. That signs out their apps.",
      changeToken: "It is kept in several places. Follow Rotating MCP_AUTH_TOKEN.",
    },
    {
      label: "the CLI",
      installMethod: "cli",
      add: `${COMMAND_PLACE} npx vault-cortex@latest member add Copy It saves the entry, restarts the server and shows what to send. Put a name with a space in quotes. ${DIR_NOTE} Make the secret here instead (more steps) You then add the new entry to the .env file and restart the server yourself, on the computer that runs the server. ${NAME_FORM_WORDS}`,
      remove: `${COMMAND_PLACE} npx vault-cortex@latest member remove Copy It deletes the entry, restarts the server and signs out their apps. Put a name with a space in quotes. ${DIR_NOTE}`,
      changeToken: `Change MCP_AUTH_TOKEN in the .env file in your vault-cortex folder, or in the folder you gave init, on the computer that runs the server. ${NEW_TOKEN} On that computer, in the folder where you ran init, run npx vault-cortex@latest restart. ${DIR_NOTE}`,
    },
    {
      label: "Docker Compose",
      installMethod: "compose",
      add: `You then add the new entry to MEMBER_SECRETS yourself, in the .env file next to your docker-compose.yml, on the computer that runs the server, and apply the change. ${NAME_FORM_WORDS}`,
      remove:
        "Delete their name and the secret after it from MEMBER_SECRETS in the .env file next to your docker-compose.yml, on the computer that runs the server. If it is the only entry, delete the whole setting. In that folder, run docker compose up -d. That signs out their apps.",
      changeToken: `Change MCP_AUTH_TOKEN in the .env file next to your docker-compose.yml, on the computer that runs the server. ${NEW_TOKEN} In that folder, run docker compose up -d.`,
    },
    {
      label: "every Docker way when the install is not known",
      add: `You then add the new entry to MEMBER_SECRETS yourself, where you keep your server's settings, on the computer that runs it, and apply the change. ${NAME_FORM_WORDS}`,
      remove: `Delete their name and the secret after it from MEMBER_SECRETS where you keep your server's settings, on the computer that runs it. If it is the only entry, delete the whole setting. Apply the change: Docker Compose: run docker compose up -d. The CLI: run npx vault-cortex@latest restart. ${DIR_NOTE} docker run: remove the container and run your command again. That signs out their apps.`,
      changeToken: `Change MCP_AUTH_TOKEN where you keep your server's settings, on the computer that runs it. ${NEW_TOKEN} Apply the change: Docker Compose: run docker compose up -d. The CLI: run npx vault-cortex@latest restart. ${DIR_NOTE} docker run: remove the container and run your command again.`,
    },
  ])("give the steps of $label", ({ installMethod, add, remove, changeToken }) => {
    const html = renderSignInsPage({ ...LIST, signIns: [], memberNames: ["sam"], installMethod })

    expect({
      add: readFoldWords(html, "Add a person or device"),
      remove: readFoldWords(html, "Remove a person or device"),
      changeToken: readFoldWords(html, "Change your MCP token"),
    }).toEqual({
      add: `${ADD_INTRO} ${add}`,
      remove: `${REMOVE_INTRO} ${remove}`,
      changeToken: `${TOKEN_INTRO} ${changeToken}`,
    })
  })

  it.each([
    { installMethod: "render", where: "on Render" },
    { installMethod: "railway", where: "on Railway" },
    { installMethod: "aws", where: "where you deploy the server from" },
    { installMethod: "cli", where: "on the computer that runs the server" },
    { installMethod: "compose", where: "on the computer that runs the server" },
  ] as const)("say where the token is changed on $installMethod", ({ installMethod, where }) => {
    const html = renderSignInsPage({ ...LIST, signIns: [], installMethod })

    expect(readFoldWords(html, "Lost a device?")).toContain(
      `change the token too, ${where}. “Change your MCP token” below says how.`,
    )
  })

  it.each([
    { installMethod: "railway", hidden: "Railway doesn't show a sealed variable" },
    { installMethod: "aws", hidden: "GitHub doesn't show a saved secret" },
  ] as const)(
    "say how to remove one of several from a list $installMethod can hide",
    ({ installMethod, hidden }) => {
      const memberNames = ["sam", "maya"]
      const html = renderSignInsPage({ ...LIST, signIns: [], memberNames, installMethod })

      const removeWords = readFoldWords(html, "Remove a person or device")
      expect(removeWords).toContain(
        `${hidden}, so enter its whole list again. If you no longer have someone's secret, leave them out and make them a new one afterwards.`,
      )
      expect(removeWords).not.toContain("If it is the only entry")
    },
  )

  it("say nothing about an only entry while several people are added", () => {
    const html = renderSignInsPage({
      ...LIST,
      signIns: [],
      memberNames: ["sam", "maya"],
      installMethod: "render",
    })

    expect(readFoldWords(html, "Remove a person or device")).toBe(
      "Added: sam and maya. Signing out their apps isn't enough, because their secret still works. Delete their name and the secret after it from MEMBER_SECRETS on your service's Environment tab on Render. Save and deploy the change. That signs out their apps.",
    )
  })

  it("links an AWS owner to the guide for changing the token", () => {
    const html = renderSignInsPage({ ...LIST, signIns: [], installMethod: "aws" })

    expect(html).toContain(
      '<a href="https://github.com/aliasunder/vault-cortex/blob/main/DEPLOY.md#rotating-mcp_auth_token">Rotating <code>MCP_AUTH_TOKEN</code></a>',
    )
  })

  // With an example name in it, a pasted command would add or remove someone else.
  it("offers the CLI's commands to copy without a name", () => {
    const html = renderSignInsPage({
      ...LIST,
      signIns: [],
      memberNames: ["sam"],
      installMethod: "cli",
    })

    const copied = [...html.matchAll(COPY_BUTTON_PATTERN)].map(([, value]) => value)
    expect(copied).toEqual([
      "npx vault-cortex@latest member add ",
      "npx vault-cortex@latest member remove ",
    ])
    const buttons = loadCopyButtons({ html, clipboard: { writeText: vi.fn() } })
    expect(buttons.map(({ hidden }) => hidden)).toEqual([false, false])
  })

  it("names the button beside each of the CLI's commands, for a screen reader", () => {
    const html = renderSignInsPage({
      ...LIST,
      signIns: [],
      memberNames: ["sam"],
      installMethod: "cli",
    })

    expect(readCopyButtonNames(html)).toEqual([
      { value: "npx vault-cortex@latest member add ", name: "Copy the command" },
      { value: "npx vault-cortex@latest member remove ", name: "Copy the command" },
    ])
  })
})

describe("the page after an action", () => {
  /** Matches the message above the page, capturing its style and its text. */
  const MESSAGE_PATTERN = /<div class="(notice|error)" role="status">(.*?)<\/div>/

  const renderAfter = (lastAction: LastAction): string => {
    return renderSignInsPage({ ...LIST, signIns: [], memberNames: ["sam"], lastAction })
  }

  it.each<{ label: string; signedOut: ListedSignIn[]; text: string }>([
    {
      label: "one app",
      signedOut: [createSignIn({ appName: "Claude" })],
      text: "Signed out Claude. If you lost a device, “Lost a device?” says what else to do.",
    },
    {
      label: "an app with no name of its own by its document's host",
      signedOut: [createSignIn({ appName: undefined })],
      text: "Signed out app.example. If you lost a device, “Lost a device?” says what else to do.",
    },
    {
      label: "several sign-ins of one app",
      signedOut: ["Claude Code", "Claude", "Claude Code"].map((appName) =>
        createSignIn({ appName }),
      ),
      text: "Signed out 2 sign-ins of Claude Code and Claude. If you lost a device, “Lost a device?” says what else to do.",
    },
    {
      label: "every sign-in of a row that holds several",
      signedOut: [
        createSignIn({ appName: "Claude", signInCount: 3 }),
        createSignIn({ appName: "Claude" }),
      ],
      text: "Signed out 4 sign-ins of Claude. If you lost a device, “Lost a device?” says what else to do.",
    },
    {
      label: "whose app it was, and that the person can still approve apps",
      signedOut: [
        createSignIn({ appName: "ChatGPT" }),
        createSignIn({ appName: "ChatGPT", approvedBy: "sam" }),
        createSignIn({ appName: "Cursor", approvedBy: "sam" }),
      ],
      text: "Signed out ChatGPT, ChatGPT (approved by sam), and Cursor (approved by sam). sam can still approve apps, until you remove them. If you lost a device, “Lost a device?” says what else to do.",
    },
    {
      label: "each person who approved one",
      signedOut: ["sam", "maya"].map((approvedBy) =>
        createSignIn({ appName: "Claude", approvedBy }),
      ),
      text: "Signed out Claude (approved by sam) and Claude (approved by maya). sam and maya can still approve apps, until you remove them. If you lost a device, “Lost a device?” says what else to do.",
    },
    { label: "none, because they had ended", signedOut: [], text: "Already signed out." },
  ])("names $label", ({ signedOut, text }) => {
    const [, className, messageHtml = ""] =
      MESSAGE_PATTERN.exec(renderAfter({ kind: "signed_out", signedOut })) ?? []

    expect({ className, message: toWords(messageHtml) }).toEqual({
      className: "notice",
      message: text,
    })
  })

  it("shows markup in an app's name or an approver as text", () => {
    const signedOut = [createSignIn({ appName: "<b>App</b>", approvedBy: "<i>sam</i>" })]

    const html = renderAfter({ kind: "signed_out", signedOut })

    expect(html).toContain(
      "Signed out &lt;b&gt;App&lt;/b&gt; (approved by &lt;i&gt;sam&lt;/i&gt;).",
    )
    expect(html).not.toMatch(/<[bi]>/)
  })

  it.each([
    { label: "the owner approved", approvers: [undefined], opened: ["Lost a device?"] },
    { label: "a person approved", approvers: ["sam"], opened: ["Remove a person or device"] },
    {
      label: "both approved",
      approvers: [undefined, "sam"],
      opened: ["Lost a device?", "Remove a person or device"],
    },
  ])("opens the part about what is left to do for an app that $label", (testCase) => {
    const { approvers, opened } = testCase
    const signedOut = approvers.map((approvedBy) => createSignIn({ approvedBy }))

    const html = renderAfter({ kind: "signed_out", signedOut })

    const openParts = readFolds(html).filter(({ isOpen }) => isOpen)
    expect(openParts.map(({ summary }) => summary)).toEqual(opened)
  })

  it("opens nothing when the apps had ended before", () => {
    const html = renderAfter({ kind: "signed_out", signedOut: [] })

    expect(readFolds(html).filter(({ isOpen }) => isOpen)).toEqual([])
  })

  it("links to the part about removing the person", () => {
    const signedOut = [createSignIn({ approvedBy: "sam" })]

    const html = renderAfter({ kind: "signed_out", signedOut })

    expect(html).toContain('until you <a href="#remove-member">remove them</a>.')
    expect(html).toContain('<details id="remove-member" open>')
  })

  it("says what is left to do after a new secret, and opens nothing", () => {
    const html = renderAfter({ kind: "secret_shown", name: "<i>maya</i>" })

    const [, className, message] = MESSAGE_PATTERN.exec(html) ?? []
    expect({ className, message }).toEqual({
      className: "notice",
      message:
        "&lt;i&gt;maya&lt;/i&gt; can connect once you have added the entry and applied the change.",
    })
    expect(readFolds(html).filter(({ isOpen }) => isOpen)).toEqual([])
  })

  it("asks for a tick when none was made, and opens nothing", () => {
    const html = renderAfter({ kind: "nothing_ticked" })

    const [, className, message] = MESSAGE_PATTERN.exec(html) ?? []
    expect({ className, message }).toEqual({
      className: "error",
      message: "Tick the apps to sign out first.",
    })
    expect(readFolds(html).filter(({ isOpen }) => isOpen)).toEqual([])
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
      showLocalAddressNote: false,
      memberNames,
      installMethod,
    })
  }

  const OTHER_ENTRIES_HINT =
    "If the setting already has entries, keep them, with a comma between entries. If there is one for maya from an earlier try, replace it."
  const LOST_SECRETS_HINT =
    "If you no longer have someone's secret, leave them out and make them a new one afterwards."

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
      hint: `${OTHER_ENTRIES_HINT} Railway doesn't show a sealed variable, so enter its whole list again. ${LOST_SECRETS_HINT}`,
      apply:
        "Apply the staged change: press <strong>Details</strong>, then <strong>Deploy</strong>.",
    },
    {
      label: "the AWS deployment",
      installMethod: "aws",
      place:
        "in your GitHub repository's Actions secrets, or in <code>~/.config/vault-cortex/.env</code> if you deploy from your computer",
      hint: `${OTHER_ENTRIES_HINT} GitHub doesn't show a saved secret, so enter its whole list again. ${LOST_SECRETS_HINT}`,
      apply:
        'Deploy the change: <ul class="plain"> <li>From GitHub: run the <strong>Force Deploy</strong> workflow.</li> <li>From your computer: run <code>npm run lightsail:up</code>.</li> </ul> <p class="hint">If you deploy both ways, change it in both places. Otherwise the next deploy from the other one brings the old value back.</p>',
    },
    {
      label: "the CLI",
      installMethod: "cli",
      place:
        "in the <code>.env</code> file in your <code>vault-cortex</code> folder, or in the folder you gave <code>init</code>, on the computer that runs the server",
      hint: OTHER_ENTRIES_HINT,
      apply:
        "On that computer, in the folder where you ran <code>init</code>, run <code>npx vault-cortex@latest restart</code>. If you gave <code>init</code> another folder, add <code>--dir</code> with that folder.",
    },
    {
      label: "Docker Compose",
      installMethod: "compose",
      place:
        "in the <code>.env</code> file next to your <code>docker-compose.yml</code>, on the computer that runs the server",
      hint: OTHER_ENTRIES_HINT,
      apply: "In that folder, run <code>docker compose up -d</code>.",
    },
    {
      label: "every Docker way when the install is not known",
      place: "where you keep your server's settings, on the computer that runs it",
      hint: OTHER_ENTRIES_HINT,
      apply:
        'Apply the change: <ul class="plain"> <li>Docker Compose: run <code>docker compose up -d</code>.</li> <li>The CLI: run <code>npx vault-cortex@latest restart</code>. If you gave <code>init</code> another folder, add <code>--dir</code> with that folder.</li> <li><code>docker run</code>: remove the container and run your command again.</li> </ul>',
    },
  ])("gives the steps of $label", ({ installMethod, place, hint, apply }) => {
    const html = renderFor([], installMethod)

    const [, fromSteps = ""] = html.split("<ol>")
    const [settingSteps = ""] = fromSteps.split("<li>Send the person")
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
      "Keep the entries already there (alex and sam, and any you haven't applied yet), so that it reads <code>alex:…,sam:…,maya:…</code>. Leaving one out signs that person out.",
    )
  })

  it("says to keep other entries when the server started with none", () => {
    expect(renderFor([])).toContain(`<p class="hint">${OTHER_ENTRIES_HINT}</p>`)
  })

  it("says when the person can connect, and what to do with the address and the secret", () => {
    const words = toWords(renderFor())

    expect(words).toContain(
      "You see it only now, because the server doesn't save it. If you reload, go back or lose it, make another. maya can connect once steps 1 and 2 are done.",
    )
    expect(words).toContain(
      "Send the person this address and this secret, or use them on your own new device. In the app's settings, add the address as a connector or MCP server. Then paste the secret on the approval page that opens. The app shows in the list as “Approved by maya”. Address https://vault.example/mcp",
    )
  })

  it.each([
    { label: "says", showLocalAddressNote: true },
    { label: "does not say", showLocalAddressNote: false },
  ])("$label that a local address works only on its own computer", ({ showLocalAddressNote }) => {
    const html = renderNewSecretPage({
      pageId: "page-1",
      name: "maya",
      secret: "s3cret",
      mcpUrl: new URL("http://localhost:8000/mcp"),
      showLocalAddressNote,
      memberNames: [],
      installMethod: undefined,
    })

    expect(html.includes("This address works only on the server's own computer.")).toBe(
      showLocalAddressNote,
    )
  })

  it("shows markup in a listed name as text", () => {
    const html = renderFor(["<i>sam</i>"])

    expect(html).toContain("Keep the entries already there (&lt;i&gt;sam&lt;/i&gt;, and any")
    expect(html).not.toContain("<i>")
  })

  describe("beside each value", () => {
    it("offers a button that copies that value", async () => {
      const writeText = vi.fn()
      const buttons = loadCopyButtons({ html: renderFor(), clipboard: { writeText } })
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
      expect(writeText).toHaveBeenCalledTimes(3)
      expect(writeText).toHaveBeenNthCalledWith(1, "maya:s3cret")
      expect(writeText).toHaveBeenNthCalledWith(2, "https://vault.example/mcp")
      expect(writeText).toHaveBeenNthCalledWith(3, "s3cret")
    })

    it("names each button by what it copies, for a screen reader", () => {
      expect(readCopyButtonNames(renderFor())).toEqual([
        { value: "maya:s3cret", name: "Copy the entry" },
        { value: "https://vault.example/mcp", name: "Copy the address" },
        { value: "s3cret", name: "Copy the secret" },
      ])
    })

    it("hides the button where the browser offers no clipboard", () => {
      const buttons = loadCopyButtons({ html: renderFor(), clipboard: undefined })

      expect(buttons.map(({ hidden }) => hidden)).toEqual([true, true, true])
    })
  })

  it("leads back to the list without the token, and says whose secret it was", () => {
    expect(readForms(renderFor())).toEqual([
      { action: "/oauth/sign-ins", fields: ["page_id=page-1", "name=maya", "action=show_list"] },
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

    expect(replace).toHaveBeenCalledTimes(movesTo.length)
    for (const [callIndex, argumentsForCall] of movesTo.entries()) {
      expect(replace).toHaveBeenNthCalledWith(callIndex + 1, ...argumentsForCall)
    }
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
