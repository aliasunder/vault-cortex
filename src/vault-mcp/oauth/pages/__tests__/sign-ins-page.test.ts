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
type MemberAccessByName = SignInsPage["memberAccessByName"]

const LIST = {
  pageId: "page-1",
  memberNames: [],
  memberAccessByName: new Map(),
  serverIsReadOnly: false,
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

/** Matches a day, capturing the instant the browser rewrites. */
const TIME_PATTERN = /<time datetime="([^"]+)">[^<]*<\/time>/g

/** The lines of each row, with each day as its instant. */
const readRows = (html: string): string[][] => {
  return [...html.matchAll(ROW_PATTERN)].map(([row]) => {
    return [...row.matchAll(ROW_TEXT_PATTERN)].map(([, text = ""]) => {
      return text.replace(TIME_PATTERN, "[$1]")
    })
  })
}

/** Each group of the list with the names of its apps, in page order. */
const readGroups = (html: string): Array<{ heading: string; appNames: string[] }> => {
  const [list = ""] = html.split("<h2>Something wrong?</h2>")
  const [, ...groups] = list.split(/<h2[^>]*>/)
  return groups.map((group) => {
    const [heading = ""] = group.split("</h2>")
    return { heading, appNames: readRows(group).map(([name = ""]) => name) }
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
  /<details(?: id="[^"]+")?(?: class="[^"]+")?( open)?>\s*<summary>([^<]*)<\/summary>|<\/details>/g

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
  /<code[^>]*>([^<]*)<\/code><button type="button" class="secondary" data-copy hidden/g

/** Each value to copy with the name a screen reader gives its button. */
const readCopyButtonNames = (html: string): Array<{ value: string; name: string }> => {
  return [...html.matchAll(/<code[^>]*>([^<]*)<\/code><button[^>]* aria-label="([^"]+)"/g)].map(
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
  it("shows each app's name, its day of sign-in and the last renewal", () => {
    const html = renderSignInsPage({
      ...LIST,
      signIns: [createSignIn(), createSignIn({ appName: "Other App" })],
    })

    const dates = "Signed in [2026-03-01T09:00:00.000Z], renewed [2026-03-01T09:00:00.000Z]"
    expect(readRows(html)).toEqual([
      ["Example App", dates],
      ["Other App", dates],
    ])
  })

  it("groups the apps by who approved them, with every added person", () => {
    const html = renderSignInsPage({
      ...LIST,
      memberNames: ["sam", "maya"],
      signIns: [
        createSignIn({ appName: "Claude" }),
        createSignIn({ appName: "ChatGPT", approvedBy: "sam" }),
        createSignIn({ appName: "Cursor" }),
      ],
    })

    expect(readGroups(html)).toEqual([
      { heading: "Approved with your MCP token", appNames: ["Claude", "Cursor"] },
      { heading: "Approved by sam", appNames: ["ChatGPT"] },
      { heading: "Approved by maya", appNames: [] },
    ])
    const mayaGroup = html.slice(html.indexOf("Approved by maya</h2>"))
    expect(mayaGroup).toMatch(
      /^Approved by maya<\/h2>\s*<p class="muted">Same access as your MCP token\.<\/p>\s*<p class="muted">No app signed in\.<\/p>\s*<details>\s*<summary>How to remove maya</,
    )
  })

  it.each([
    {
      label: "while the server allows every change",
      serverIsReadOnly: false,
      importerNote: "Can only read, search and add (create-only).",
    },
    {
      label: "while the server is read-only",
      serverIsReadOnly: true,
      importerNote:
        "Can only read and search while the server is read-only. Their own limit is create-only.",
    },
  ])(
    "says under each person's name what their apps can do $label",
    ({ serverIsReadOnly, importerNote }) => {
      const html = renderSignInsPage({
        ...LIST,
        memberNames: ["sam", "importer", "review-bot"],
        memberAccessByName: new Map([
          ["importer", "create-only"],
          ["review-bot", "read-only"],
        ]),
        serverIsReadOnly,
        signIns: [createSignIn({ approvedBy: "review-bot" })],
      })

      // The first note of each group stands under its heading
      const notesByHeading = html.matchAll(
        /<h2[^>]*>(Approved by [^<]*)<\/h2>\s*<p[^>]*>(.*?)<\/p>/g,
      )
      expect([...notesByHeading].map(([, heading, note = ""]) => [heading, toWords(note)])).toEqual(
        [
          ["Approved by sam", "Same access as your MCP token."],
          ["Approved by importer", importerNote],
          ["Approved by review-bot", "Can only read and search (read-only)."],
        ],
      )
    },
  )

  it("leaves the token's group out when it approved no app", () => {
    const html = renderSignInsPage({
      ...LIST,
      memberNames: ["sam"],
      signIns: [createSignIn({ approvedBy: "sam" })],
    })

    expect(readGroups(html).map(({ heading }) => heading)).toEqual(["Approved by sam"])
  })

  it("offers the sign-out when only an added person approved an app", () => {
    const html = renderSignInsPage({
      ...LIST,
      memberNames: ["sam"],
      signIns: [createSignIn({ approvedBy: "sam" })],
    })

    expect(readForms(html)).toEqual([
      { action: "/oauth/sign-ins", fields: ["page_id=page-1", "name", "action=create_secret"] },
      {
        action: "/oauth/sign-ins",
        fields: ["page_id=page-1", "sign_in_id=sign-in-1", "action=sign_out"],
      },
    ])
    expect(html).not.toContain("No app is signed in.")
  })

  it("has no headings while nobody is added", () => {
    const html = renderSignInsPage({ ...LIST, signIns: [createSignIn()] })

    expect(readRows(html)).toHaveLength(1)
    expect(readGroups(html)).toEqual([])
  })

  // An app that has access and isn't shown can't be signed out.
  it("shows an app whose approver isn't among the added people", () => {
    const html = renderSignInsPage({
      ...LIST,
      memberNames: [],
      signIns: [createSignIn({ appName: "Claude" }), createSignIn({ approvedBy: "alex" })],
    })

    expect(readGroups(html)).toEqual([
      { heading: "Approved with your MCP token", appNames: ["Claude"] },
      { heading: "Approved by alex", appNames: ["Example App"] },
    ])
  })

  it.each([
    {
      label: "who has access",
      memberNames: [],
      lead: "These apps have access to your notes. If you lost a device, sign out every app that could be on it.",
    },
    {
      label: "who else can approve apps",
      memberNames: ["sam", "maya"],
      lead: "These apps have access to your notes. sam and maya can approve apps too. If you lost a device, sign out every app that could be on it.",
    },
  ])("begins with $label", ({ memberNames, lead }) => {
    const html = renderSignInsPage({ ...LIST, memberNames, signIns: [createSignIn()] })

    const [, leadHtml = ""] = /<h1>Signed-in apps<\/h1>\s*<p>(.*?)<\/p>/s.exec(html) ?? []
    expect(toWords(leadHtml)).toBe(lead)
  })

  it("links each added person's name to their group", () => {
    const memberNames = ["sam", "alex laptop"]
    const html = renderSignInsPage({ ...LIST, memberNames, signIns: [createSignIn()] })

    expect(html).toContain(
      '<a href="#person-sam">sam</a> and <a href="#person-alex%20laptop">alex laptop</a>',
    )
    expect(html).toContain('<h2 id="person-sam">Approved by sam</h2>')
    expect(html).toContain('<h2 id="person-alex%20laptop">Approved by alex laptop</h2>')
  })

  it.each([
    { label: "with the form", canAddMembers: true },
    { label: "when no one can be added", canAddMembers: false },
  ])("makes the line for adding a person look like a button $label", ({ canAddMembers }) => {
    const html = renderSignInsPage({ ...LIST, signIns: [], canAddMembers })

    expect(html).toMatch(/<details class="button-fold">\s*<summary>Add a person or device</)
  })

  it("colours the button for signing out only once an app is ticked", () => {
    const html = renderSignInsPage({ ...LIST, signIns: [createSignIn()] })

    expect(html).toContain(
      ".sign-out:not(:has(:checked)) .primary{background:#27272a;color:#a1a1aa;box-shadow:inset 0 0 0 1px #3f3f4a}",
    )
    expect(html).toMatch(
      /<form [^>]*class="sign-out">(?:(?!<\/form>).)*value="sign_out" class="primary"/s,
    )
  })

  it("keeps the button for signing out in view only once an app is ticked", () => {
    const html = renderSignInsPage({ ...LIST, signIns: [createSignIn()] })

    const barDeclarations = readDeclarations(html, /^(position|bottom):/)
    expect(barDeclarations.filter((declaration) => declaration.includes(".bar "))).toEqual([
      ".bar position:sticky",
      ".bar bottom:0",
      ".sign-out:not(:has(:checked)) .bar position:static",
    ])
    expect(html).toMatch(
      /<form [^>]*class="sign-out">(?:(?!<\/form>).)*<div class="bar"><button type="submit" name="action" value="sign_out"/s,
    )
  })

  it("calls a registration's date the app's, not the sign-in's", () => {
    const date = { event: "app_registered", unixSeconds: MARCH_FIRST.toUnixInteger() } as const
    const html = renderSignInsPage({ ...LIST, signIns: [createSignIn({ date })] })

    expect(readRows(html)[0]?.[1]).toBe(
      "App first connected [2026-03-01T09:00:00.000Z], renewed [2026-03-01T09:00:00.000Z]",
    )
  })

  it("leaves the date out when none is known", () => {
    const html = renderSignInsPage({ ...LIST, signIns: [createSignIn({ date: undefined })] })

    expect(readRows(html)).toEqual([["Example App", "Renewed [2026-03-01T09:00:00.000Z]"]])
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

    expect(readGroups(html)).toEqual([
      { heading: "Approved by &lt;i&gt;sam&lt;/i&gt;", appNames: [] },
      { heading: "Approved by &lt;i&gt;alex&lt;/i&gt;", appNames: ["&lt;b&gt;App&lt;/b&gt;"] },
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
      ".button-fold>summary min-height:44px",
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

  it("explains what a sign-out does, what a renewal shows and which apps are missing", () => {
    const html = renderSignInsPage({ ...LIST, signIns: [createSignIn()] })

    const notes = [...html.matchAll(/<p class="muted">(.*?)<\/p>/gs)].map(([, note]) => note)
    expect(notes).toEqual([
      "A signed-out app loses access at once, and comes back only when someone approves it again. Claude's web, desktop and phone apps on one account sign out together.",
      "“Renewed” means the app extended its sign-in, as an app in use does about every 6 hours. It doesn't show whether anyone read your notes. An app that sends your MCP token itself, such as a script, isn't listed here.",
    ])
  })

  it.each<{ label: string; apps: Array<Partial<ListedSignIn>>; isExplained: boolean }>([
    {
      label: "explains one person's two approvals",
      apps: [{ approvedBy: "sam" }, {}, { approvedBy: "sam" }],
      isExplained: true,
    },
    {
      label: "explains the owner's two approvals",
      apps: [{}, {}],
      isExplained: true,
    },
    {
      // An app that registers gets another ID on each computer.
      label: "explains one app under two IDs",
      apps: [{ appId: "id-on-laptop" }, { appId: "id-on-desktop" }],
      isExplained: true,
    },
    {
      label: "ignores one app two people approved",
      apps: [{}, { approvedBy: "sam" }],
      isExplained: false,
    },
    {
      label: "ignores two apps of one person",
      apps: [{ appName: "Claude" }, { appName: "Cursor" }],
      isExplained: false,
    },
    {
      label: "ignores two apps shown by their hosts",
      apps: [
        { appName: undefined, appId: "https://one.example/client.json" },
        { appName: undefined, appId: "https://two.example/client.json" },
      ],
      isExplained: false,
    },
  ])("the note about an app listed twice $label", ({ apps, isExplained }) => {
    const signIns = apps.map((app) => createSignIn(app))
    const html = renderSignInsPage({ ...LIST, memberNames: ["sam"], signIns })

    const explanation = "An app listed twice was approved twice, such as on two computers."
    expect(html.includes(explanation)).toBe(isExplained)
  })

  it("marks the part of the help that a link led to", () => {
    const html = renderSignInsPage({ ...LIST, signIns: [] })

    expect(html).toContain("details:target>summary{color:#fafafa;font-weight:600}")
  })

  it("says that no app is signed in only once when people are added", () => {
    const html = renderSignInsPage({ ...LIST, memberNames: ["sam"], signIns: [] })

    expect(readGroups(html)).toEqual([{ heading: "Approved by sam", appNames: [] }])
    expect(html).not.toContain("No app is signed in.")
    const notes = [...html.matchAll(/<p class="muted">(.*?)<\/p>/gs)].map(([, note]) => note)
    expect(notes).toEqual([
      "Same access as your MCP token.",
      "No app signed in.",
      "An app that sends your MCP token itself, such as a script, isn't listed here.",
    ])
  })

  it("says so when no app is signed in, and offers nothing to sign out", () => {
    const html = renderSignInsPage({ ...LIST, signIns: [] })

    expect(html).toMatch(
      /<p>No app is signed in\.<\/p>\s*<p class="muted">An app that sends your MCP token itself, such as a script, isn't listed here\.<\/p>/,
    )
    expect(html).not.toContain("These apps have access")
    expect(readForms(html).map(({ fields }) => fields)).toEqual([
      ["page_id=page-1", "name", "action=create_secret"],
    ])
  })

  it.each([{ installMethod: "cli" }, { installMethod: "compose" }] as const)(
    "explains why no one can be added, in place of the form, on $installMethod",
    ({ installMethod }) => {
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
      ["Add a person or device", false],
      ["How to remove sam", false],
      ["Lost a device?", false],
      ["Don't know an app?", false],
      ["Change your MCP token", false],
    ])
  })

  it("leave out what needs a member while there is none", () => {
    const html = renderSignInsPage({ ...LIST, signIns: [] })

    expect(readFoldStates(html).map(([summary]) => summary)).toEqual([
      "Add a person or device",
      "Lost a device?",
      "Don't know an app?",
      "Change your MCP token",
    ])
    expect(readFoldWords(html, "Lost a device?")).toBe(
      "Sign out its apps, above. If you can't tell which they are, sign out every app that could be on it. If it uses Claude, log it out in your Claude account's settings too. Otherwise it gets back in the next time you approve Claude. If your MCP token could be on it, in a config file or a password manager, change the token too. “Change your MCP token” below says how.",
    )
    expect(readFoldWords(html, "Don't know an app?")).toBe(
      "Sign it out. If you never approved it, someone else may have your MCP token. Change the token, below.",
    )
  })

  it("say what to do about a member's secret when there are members", () => {
    const html = renderSignInsPage({ ...LIST, signIns: [], memberNames: ["sam"] })

    expect(readFoldWords(html, "Lost a device?")).toBe(
      "Sign out its apps, above. If you can't tell which they are, sign out every app that could be on it. If it uses Claude, log it out in your Claude account's settings too. Otherwise it gets back in the next time you approve Claude. If your MCP token could be on it, in a config file or a password manager, change the token too. “Change your MCP token” below says how. If its apps are listed under a person's or a device's name, remove that name too, above. Then add it again with a new secret.",
    )
    expect(readFoldWords(html, "Don't know an app?")).toBe(
      "Sign it out. Then: If it was approved with your MCP token, someone else may have the token. Change it, below. If it was approved by a person, ask them. If they don't know it either, remove them, above.",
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
        "sam is added already. For a new secret, remove sam first, as “How to remove sam” below says. Once the server has restarted, add them again.",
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
  /** Matches a day, capturing its instant and the server's text. */
  const TIME_TEXT_PATTERN = /<time datetime="([^"]+)">([^<]*)<\/time>/g

  it("are in the server's time zone for a browser without scripts", () => {
    Settings.defaultZone = "utc"
    onTestFinished(() => {
      Settings.defaultZone = "system"
    })
    // Already March 2 east of UTC.
    const lateEvening = DateTime.fromISO("2026-03-01T23:30:00Z")
    const html = renderSignInsPage({
      ...LIST,
      signIns: [createSignIn({ lastRenewedAt: lateEvening })],
    })

    const texts = [...html.matchAll(TIME_TEXT_PATTERN)].map(([, , text]) => text)
    expect(texts).toEqual(["Mar 1, 2026", "Mar 1, 2026"])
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
    const lateEvening = DateTime.fromISO("2026-03-01T23:30:00Z")
    const html = renderSignInsPage({
      ...LIST,
      signIns: [
        createSignIn({
          date: { event: "signed_in", unixSeconds: lastYear.toUnixInteger() },
          lastRenewedAt: lateEvening,
        }),
      ],
    })
    const times = [...html.matchAll(TIME_TEXT_PATTERN)].map(([, dateTime, text = ""]) => ({
      dateTime,
      textContent: text,
    }))

    runScripts(html, {
      Date: TokyoDate,
      document: Object.assign(new EventTarget(), {
        querySelectorAll: (selector: string) => (selector === "time" ? times : []),
      }),
    })

    expect(times.map(({ textContent }) => textContent)).toEqual(["Aug 11, 2025", "Mar 2"])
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
        memberAccessByName: new Map(),
        serverIsReadOnly: false,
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
    "Each gets a secret, which is a password of their own for approving apps. Your MCP token stays with you, and you can remove one without the others. A secret gives the same access to the vault as your MCP token, unless MEMBER_ACCESS limits its name to read-only or create-only. Make one for all of a person's devices, or one for a single device, such as alex-laptop."
  const REMOVE_INTRO = "Signing out their apps isn't enough, because their secret still works."
  const TOKEN_INTRO =
    "This signs out every app, so sign in again with the new token on the devices you keep. It is also the only way to stop an app that sends the token itself, such as a script. Other people sign in again with their own secrets, which stay the same."
  const NEW_TOKEN =
    "Use at least 32 new random letters and digits, which a password manager can make."
  const DIR_NOTE = "If you gave init another folder, add --dir with that folder."
  const COMMAND_PLACE =
    "On the computer that runs the server, in the folder where you ran init (the one that holds the vault-cortex folder), run this"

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
        "Delete sam and the secret after it from MEMBER_SECRETS on your service's Environment tab on Render. If it is the only entry, delete the whole setting. Save and deploy the change. That signs out their apps.",
      changeToken: `Change MCP_AUTH_TOKEN on your service's Environment tab on Render. ${NEW_TOKEN} Save and deploy the change.`,
    },
    {
      label: "Railway",
      installMethod: "railway",
      add: `You then add the new entry to MEMBER_SECRETS yourself, on your service's Variables tab on Railway, and apply the change. ${NAME_FORM_WORDS}`,
      remove:
        "Delete sam and the secret after it from MEMBER_SECRETS on your service's Variables tab on Railway. If it is the only entry, delete the whole setting. Apply the staged change: press Details, then Deploy. That signs out their apps.",
      changeToken: `Change MCP_AUTH_TOKEN on your service's Variables tab on Railway. ${NEW_TOKEN} Apply the staged change: press Details, then Deploy.`,
    },
    {
      label: "the AWS deployment",
      installMethod: "aws",
      add: `You then add the new entry to MEMBER_SECRETS yourself, in your GitHub repository's Actions secrets, or in ~/.config/vault-cortex/.env if you deploy from your computer, and apply the change. ${NAME_FORM_WORDS}`,
      remove:
        "Delete sam and the secret after it from MEMBER_SECRETS in your GitHub repository's Actions secrets, or in ~/.config/vault-cortex/.env if you deploy from your computer. If it is the only entry, delete the whole setting. Deploy the change: From GitHub: run the Force Deploy workflow. From your computer: run npm run lightsail:up. If you deploy both ways, change it in both places. Otherwise the next deploy from the other one brings the old value back. That signs out their apps.",
      changeToken: "It is kept in several places. Follow Rotating MCP_AUTH_TOKEN.",
    },
    {
      label: "the CLI",
      installMethod: "cli",
      add: `${COMMAND_PLACE} with the name in double quotes at the end: npx vault-cortex@latest member add Copy It makes the secret, restarts the server and shows the address and the secret to send. ${DIR_NOTE} Make the secret here instead (more steps) You then add the new entry to the .env file and restart the server yourself, on the computer that runs the server. ${NAME_FORM_WORDS}`,
      remove: `${COMMAND_PLACE}: npx vault-cortex@latest member remove sam Copy It deletes the entry, restarts the server and signs out their apps. ${DIR_NOTE}`,
      changeToken: `Change MCP_AUTH_TOKEN in the .env file in your vault-cortex folder, or in the folder you gave init, on the computer that runs the server. ${NEW_TOKEN} On that computer, in the folder where you ran init, run npx vault-cortex@latest restart. ${DIR_NOTE}`,
    },
    {
      label: "Docker Compose",
      installMethod: "compose",
      add: `You then add the new entry to MEMBER_SECRETS yourself, in the .env file next to your docker-compose.yml, on the computer that runs the server, and apply the change. ${NAME_FORM_WORDS}`,
      remove:
        "Delete sam and the secret after it from MEMBER_SECRETS in the .env file next to your docker-compose.yml, on the computer that runs the server. If it is the only entry, delete the whole setting. In that folder, run docker compose up -d. That signs out their apps.",
      changeToken: `Change MCP_AUTH_TOKEN in the .env file next to your docker-compose.yml, on the computer that runs the server. ${NEW_TOKEN} In that folder, run docker compose up -d.`,
    },
    {
      label: "every Docker way when the install is not known",
      add: `You then add the new entry to MEMBER_SECRETS yourself, where you keep your server's settings, on the computer that runs it, and apply the change. ${NAME_FORM_WORDS}`,
      remove: `Delete sam and the secret after it from MEMBER_SECRETS where you keep your server's settings, on the computer that runs it. If it is the only entry, delete the whole setting. Apply the change: Docker Compose: run docker compose up -d. The CLI: run npx vault-cortex@latest restart. ${DIR_NOTE} docker run: remove the container and run your command again. That signs out their apps.`,
      changeToken: `Change MCP_AUTH_TOKEN where you keep your server's settings, on the computer that runs it. ${NEW_TOKEN} Apply the change: Docker Compose: run docker compose up -d. The CLI: run npx vault-cortex@latest restart. ${DIR_NOTE} docker run: remove the container and run your command again.`,
    },
  ])("give the steps of $label", ({ installMethod, add, remove, changeToken }) => {
    const html = renderSignInsPage({ ...LIST, signIns: [], memberNames: ["sam"], installMethod })

    expect({
      add: readFoldWords(html, "Add a person or device"),
      remove: readFoldWords(html, "How to remove sam"),
      changeToken: readFoldWords(html, "Change your MCP token"),
    }).toEqual({
      add: `${ADD_INTRO} ${add}`,
      remove: `${REMOVE_INTRO} ${remove}`,
      changeToken: `${TOKEN_INTRO} ${changeToken}`,
    })
  })

  describe("for a person that MEMBER_ACCESS limits", () => {
    const renderLimited = ({
      memberName = "sam",
      installMethod,
    }: {
      memberName?: string
      installMethod: InstallMethod
    }): string => {
      return renderSignInsPage({
        ...LIST,
        signIns: [],
        memberNames: [memberName, "maya"],
        memberAccessByName: new Map([[memberName, "read-only"]]),
        installMethod,
      })
    }

    it("name both settings in the steps for removing them, and the limit for adding them again", () => {
      const html = renderLimited({ installMethod: "compose" })

      expect(readFoldWords(html, "How to remove sam")).toBe(
        `${REMOVE_INTRO} Delete sam and the secret after it from MEMBER_SECRETS in the .env file next to your docker-compose.yml, on the computer that runs the server. Delete sam:read-only from MEMBER_ACCESS there too. If it is the only entry, delete the whole setting. The server doesn't start while that setting names someone who isn't in MEMBER_SECRETS. In that folder, run docker compose up -d. That signs out their apps. If you add sam again, put sam:read-only back in MEMBER_ACCESS too. Without it, they get the same access as your MCP token.`,
      )
    })

    it("name the other people's limits, which a hidden setting does not show", () => {
      const html = renderSignInsPage({
        ...LIST,
        signIns: [],
        memberNames: ["sam", "maya", "importer"],
        memberAccessByName: new Map([
          ["maya", "read-only"],
          ["sam", "read-only"],
          ["importer", "create-only"],
        ]),
        installMethod: "aws",
      })

      expect(readFoldWords(html, "How to remove sam")).toContain(
        "Delete sam:read-only from MEMBER_ACCESS there too. Keep the other entries (maya:read-only, importer:create-only, and any you haven't applied yet).",
      )
    })

    it("say what the CLI's command deletes, and the limit for adding them again", () => {
      const html = renderLimited({ installMethod: "cli" })

      expect(readFoldWords(html, "How to remove sam")).toBe(
        `${REMOVE_INTRO} ${COMMAND_PLACE}: npx vault-cortex@latest member remove sam Copy It deletes the entry and their limit in MEMBER_ACCESS, restarts the server and signs out their apps. ${DIR_NOTE} If you add sam again, put sam:read-only back in MEMBER_ACCESS too. Without it, they get the same access as your MCP token.`,
      )
    })

    it("show markup in their name as text", () => {
      const html = renderLimited({ memberName: "<i>sam</i>", installMethod: "compose" })

      expect(html).toContain("<code>&lt;i&gt;sam&lt;/i&gt;:read-only</code>")
      expect(html).not.toContain("<i>")
    })
  })

  it.each([
    { installMethod: "railway", hidden: "Railway doesn't show a sealed variable" },
    { installMethod: "aws", hidden: "GitHub doesn't show a saved secret" },
  ] as const)(
    "say how to remove one of several from a list $installMethod can hide",
    ({ installMethod, hidden }) => {
      const memberNames = ["sam", "maya"]
      const html = renderSignInsPage({ ...LIST, signIns: [], memberNames, installMethod })

      const removeWords = readFoldWords(html, "How to remove sam")
      expect(removeWords).toContain(
        `${hidden}, so enter its whole list again. If you no longer have someone's secret, leave them out, with their MEMBER_ACCESS entry if they have one, and make them a new secret afterwards.`,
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

    expect(readFoldWords(html, "How to remove sam")).toBe(
      "Signing out their apps isn't enough, because their secret still works. Delete sam and the secret after it from MEMBER_SECRETS on your service's Environment tab on Render. Save and deploy the change. That signs out their apps.",
    )
  })

  it("links an AWS owner to the guide for changing the token", () => {
    const html = renderSignInsPage({ ...LIST, signIns: [], installMethod: "aws" })

    expect(html).toContain(
      '<a href="https://github.com/aliasunder/vault-cortex/blob/main/DEPLOY.md#rotating-mcp_auth_token">Rotating <code>MCP_AUTH_TOKEN</code></a>',
    )
  })

  it("says that other people sign in again only when there are some", () => {
    const html = renderSignInsPage({ ...LIST, signIns: [], installMethod: "compose" })

    expect(readFoldWords(html, "Change your MCP token")).toBe(
      `This signs out every app, so sign in again with the new token on the devices you keep. It is also the only way to stop an app that sends the token itself, such as a script. Change MCP_AUTH_TOKEN in the .env file next to your docker-compose.yml, on the computer that runs the server. ${NEW_TOKEN} In that folder, run docker compose up -d.`,
    )
  })

  const readCommands = (html: string): string[] => {
    return [...html.matchAll(COPY_BUTTON_PATTERN)].map(([, value = ""]) => value)
  }

  // With an example name in the first one, a pasted command would add someone made up.
  it("offers the CLI's command for adding without a name, and for removing with it", () => {
    const html = renderSignInsPage({
      ...LIST,
      signIns: [],
      memberNames: ["sam", "alex laptop"],
      installMethod: "cli",
    })

    expect(readCommands(html)).toEqual([
      "npx vault-cortex@latest member add ",
      "npx vault-cortex@latest member remove sam",
      "npx vault-cortex@latest member remove &quot;alex laptop&quot;",
    ])
    const buttons = loadCopyButtons({ html, clipboard: { writeText: vi.fn() } })
    expect(buttons.map(({ hidden }) => hidden)).toEqual([false, false, false])
  })

  it("offers the command for a name with an inner hyphen, a dot or letters of any language", () => {
    const html = renderSignInsPage({
      ...LIST,
      signIns: [],
      memberNames: ["alex-laptop", "maya_2.home", "José", "प्रिया"],
      installMethod: "cli",
    })

    expect(readCommands(html)).toEqual([
      "npx vault-cortex@latest member add ",
      "npx vault-cortex@latest member remove alex-laptop",
      "npx vault-cortex@latest member remove maya_2.home",
      "npx vault-cortex@latest member remove José",
      "npx vault-cortex@latest member remove प्रिया",
    ])
  })

  // The word comes from the style, so a copied or selected command ends before it.
  it("shows where the name goes in the command for adding, outside the text to copy", () => {
    const html = renderSignInsPage({ ...LIST, signIns: [], installMethod: "cli" })

    expect(html).toContain(
      '<code data-typed-next="&quot;name&quot;">npx vault-cortex@latest member add </code>',
    )
    expect(html).toContain(".copy code[data-typed-next]::after{content:attr(data-typed-next);")
  })

  it("shows where the name goes only after a command that ends without one", () => {
    const html = renderSignInsPage({
      ...LIST,
      signIns: [],
      memberNames: ["sam"],
      installMethod: "cli",
    })

    const commands = [
      ...html.matchAll(/<code(?: data-typed-next="([^"]*)")?>([^<]*)<\/code><button/g),
    ].map(([, typedNext, command]) => ({ command, typedNext }))
    expect(commands).toEqual([
      { command: "npx vault-cortex@latest member add ", typedNext: "&quot;name&quot;" },
      { command: "npx vault-cortex@latest member remove sam", typedNext: undefined },
    ])
  })

  // Double quotes don't stop a terminal from running what is in $(…), and the CLI reads a
  // leading hyphen as an option.
  it.each([
    { memberName: "$(reboot)", shownName: "$(reboot)" },
    { memberName: "Mum&Dad", shownName: "Mum&amp;Dad" },
    { memberName: "O'Neil", shownName: "O'Neil" },
    { memberName: "-x", shownName: "-x" },
  ])(
    "gives the steps for the .env file, not a command, to remove $memberName",
    ({ memberName, shownName }) => {
      const html = renderSignInsPage({
        ...LIST,
        signIns: [],
        memberNames: [memberName],
        installMethod: "cli",
      })

      expect(readCommands(html)).toEqual(["npx vault-cortex@latest member add "])
      expect(readFoldWords(html, `How to remove ${shownName}`)).toBe(
        `${REMOVE_INTRO} Delete ${shownName} and the secret after it from MEMBER_SECRETS in the .env file in your vault-cortex folder, or in the folder you gave init, on the computer that runs the server. If it is the only entry, delete the whole setting. On that computer, in the folder where you ran init, run npx vault-cortex@latest restart. ${DIR_NOTE} That signs out their apps.`,
      )
    },
  )

  it("names the button beside each of the CLI's commands, for a screen reader", () => {
    const html = renderSignInsPage({
      ...LIST,
      signIns: [],
      memberNames: ["sam"],
      installMethod: "cli",
    })

    expect(readCopyButtonNames(html)).toEqual([
      { value: "npx vault-cortex@latest member add ", name: "Copy the command" },
      { value: "npx vault-cortex@latest member remove sam", name: "Copy the command" },
    ])
  })
})

describe("the page after an action", () => {
  /** Matches the message above the page, capturing its style and its text. */
  const MESSAGE_PATTERN = /<div class="(notice|error)" role="status">(.*?)<\/div>/

  const renderAfter = (
    lastAction: LastAction,
    memberNames: ReadonlyArray<string> = ["sam"],
  ): string => {
    return renderSignInsPage({ ...LIST, signIns: [], memberNames, lastAction })
  }

  it.each<{ label: string; signedOut: ListedSignIn[]; text: string }>([
    {
      label: "one app",
      signedOut: [createSignIn({ appName: "Claude" })],
      text: "Signed out Claude. There is more to do if you lost a device or didn't know an app.",
    },
    {
      label: "an app with no name of its own by its document's host",
      signedOut: [createSignIn({ appName: undefined })],
      text: "Signed out app.example. There is more to do if you lost a device or didn't know an app.",
    },
    {
      label: "several sign-ins of one app",
      signedOut: ["Claude Code", "Claude", "Claude Code"].map((appName) =>
        createSignIn({ appName }),
      ),
      text: "Signed out 2 sign-ins of Claude Code and Claude. There is more to do if you lost a device or didn't know an app.",
    },
    {
      label: "every sign-in of a row that holds several",
      signedOut: [
        createSignIn({ appName: "Claude", signInCount: 3 }),
        createSignIn({ appName: "Claude" }),
      ],
      text: "Signed out 4 sign-ins of Claude. There is more to do if you lost a device or didn't know an app.",
    },
    {
      label: "whose app it was, and that the person can still approve apps",
      signedOut: [
        createSignIn({ appName: "ChatGPT" }),
        createSignIn({ appName: "ChatGPT", approvedBy: "sam" }),
        createSignIn({ appName: "Cursor", approvedBy: "sam" }),
      ],
      text: "Signed out ChatGPT, ChatGPT (approved by sam), and Cursor (approved by sam). sam can still approve apps, until you remove sam. There is more to do if you lost a device or didn't know an app.",
    },
    {
      label: "each person who approved one",
      signedOut: ["sam", "maya"].map((approvedBy) =>
        createSignIn({ appName: "Claude", approvedBy }),
      ),
      text: "Signed out Claude (approved by sam) and Claude (approved by maya). sam and maya can still approve apps, until you remove sam and remove maya. There is more to do if you lost a device or didn't know an app.",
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
    {
      label: "an app the owner approved",
      approvers: [undefined],
      opened: ["Lost a device?", "Don't know an app?"],
    },
    {
      label: "an app a person approved",
      approvers: ["sam"],
      opened: ["How to remove sam", "Lost a device?", "Don't know an app?"],
    },
    {
      label: "apps a person and the owner approved",
      approvers: [undefined, "sam", undefined],
      opened: ["How to remove sam", "Lost a device?", "Don't know an app?"],
    },
  ])("opens what the message leads to after signing out $label", ({ approvers, opened }) => {
    const signedOut = approvers.map((approvedBy) => createSignIn({ approvedBy }))

    const html = renderAfter({ kind: "signed_out", signedOut }, ["maya", "sam"])

    const openParts = readFolds(html).filter(({ isOpen }) => isOpen)
    expect(openParts.map(({ summary }) => summary)).toEqual(opened)
  })

  it("opens the help after a sign-out while nobody is added", () => {
    const html = renderAfter({ kind: "signed_out", signedOut: [createSignIn()] }, [])

    const openParts = readFolds(html).filter(({ isOpen }) => isOpen)
    expect(openParts.map(({ summary }) => summary)).toEqual([
      "Lost a device?",
      "Don't know an app?",
    ])
  })

  it("opens nothing when the apps had ended before", () => {
    const html = renderAfter({ kind: "signed_out", signedOut: [] })

    expect(readFolds(html).filter(({ isOpen }) => isOpen)).toEqual([])
  })

  it("says only that the apps had ended before when none is left on the list", () => {
    const html = renderAfter({ kind: "signed_out", signedOut: [] })

    const [, topHtml = ""] = /<h1>Signed-in apps<\/h1>(.*?)<details/s.exec(html) ?? []
    expect(toWords(topHtml)).toBe("Already signed out.")
  })

  it("has one target for every link within the page", () => {
    const memberNames = ["sam lee", "maya", "प्रिया", "a&b"]
    const signedOut = [...memberNames, undefined].map((approvedBy) => createSignIn({ approvedBy }))
    const opened = renderSignInsPage({ ...LIST, memberNames, signIns: [createSignIn()] })
    const afterSignOut = renderAfter({ kind: "signed_out", signedOut }, memberNames)

    const targetCounts = [opened, afterSignOut].map((html) => {
      const ids = [...html.matchAll(/ id="([^"]+)"/g)].map(([, id]) => id)
      const linkedIds = [...html.matchAll(/ href="#([^"]+)"/g)].map(([, id]) => id)
      return linkedIds.map((linkedId) => ids.filter((id) => id === linkedId).length)
    })
    expect(targetCounts).toEqual([
      [1, 1, 1, 1],
      [1, 1, 1, 1, 1, 1],
    ])
  })

  it("links to the person's group and to the help", () => {
    const signedOut = [createSignIn({ approvedBy: "sam" })]

    const html = renderAfter({ kind: "signed_out", signedOut }, ["maya", "sam"])

    expect(html).toContain('until you <a href="#person-sam">remove sam</a>.')
    expect(html).toContain('<h2 id="person-sam">Approved by sam</h2>')
    expect(html).toContain(
      `if you <a href="#lost-device">lost a device</a> or <a href="#unknown-app">didn't know an app</a>.`,
    )
    expect(html).toMatch(/<details id="lost-device" open>\s*<summary>Lost a device\?</)
    expect(html).toMatch(/<details id="unknown-app" open>\s*<summary>Don't know an app\?</)
  })

  const LEAD =
    "These apps have access to your notes. If you lost a device, sign out every app that could be on it."

  it.each<{ label: string; lastAction: LastAction; top: string }>([
    {
      label: "only the message after a sign-out",
      lastAction: { kind: "signed_out", signedOut: [createSignIn({ id: "sign-in-2" })] },
      top: "Signed out Example App. There is more to do if you lost a device or didn't know an app.",
    },
    {
      label: "message, then lead, for ended apps",
      lastAction: { kind: "signed_out", signedOut: [] },
      top: `Already signed out. ${LEAD}`,
    },
    {
      label: "message, then lead, with nothing ticked",
      lastAction: { kind: "nothing_ticked" },
      top: `Tick the apps to sign out first. ${LEAD}`,
    },
    {
      label: "message, then lead, after a new secret",
      lastAction: { kind: "secret_shown", name: "maya" },
      top: `maya can connect once you have added the entry and applied the change. ${LEAD}`,
    },
    {
      label: "the lead after a refused name",
      lastAction: { kind: "name_refused", typedName: "", refusal: { status: "name_missing" } },
      top: LEAD,
    },
  ])("begins with $label", ({ lastAction, top }) => {
    const html = renderSignInsPage({ ...LIST, signIns: [createSignIn()], lastAction })

    const [, topHtml = ""] = /<h1>Signed-in apps<\/h1>(.*?)<details/s.exec(html) ?? []
    expect(toWords(topHtml)).toBe(top)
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

  const renderFor = ({
    memberNames = [],
    memberAccessByName = new Map(),
    serverIsReadOnly = false,
    installMethod,
  }: {
    memberNames?: ReadonlyArray<string>
    memberAccessByName?: MemberAccessByName
    serverIsReadOnly?: boolean
    installMethod?: InstallMethod | undefined
  } = {}): string => {
    return renderNewSecretPage({
      pageId: "page-1",
      name: "maya",
      secret: "s3cret",
      mcpUrl: new URL("https://vault.example/mcp"),
      showLocalAddressNote: false,
      memberNames,
      memberAccessByName,
      serverIsReadOnly,
      installMethod,
    })
  }

  const OTHER_ENTRIES_HINT =
    "If the setting already has entries, keep them, with a comma between entries. If there is one for maya from an earlier try, replace it."
  const LOST_SECRETS_HINT =
    "If you no longer have someone's secret, leave them out, with their <code>MEMBER_ACCESS</code> entry if they have one, and make them a new secret afterwards."
  const LIMIT_HINT =
    "maya then has the same access as your MCP token. To limit them, also add <code>maya:read-only</code> (read and search) or <code>maya:create-only</code> (read, search and add) to <code>MEMBER_ACCESS</code>, in the same place, with a comma between entries. Keep any entries already there, because anyone left out gets the same access as your MCP token."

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
    const html = renderFor({ installMethod })

    const [, fromSteps = ""] = html.split("<ol>")
    const [settingSteps = ""] = fromSteps.split("<li>Send the person")
    const entryField =
      '<div class="copy"><code>maya:s3cret</code><button type="button" class="secondary" data-copy hidden aria-label="Copy the entry">Copy</button></div>'
    expect(settingSteps.trim().split(/\s+/).join(" ")).toBe(
      `<li>Add this to <code>MEMBER_SECRETS</code> ${place}. ${entryField} <p class="hint">${hint}</p> <p class="hint">${LIMIT_HINT}</p> </li> <li>${apply}</li>`,
    )
  })

  it("shows the entry, the address and the secret, each to copy on its own", () => {
    const copied = [...renderFor().matchAll(COPY_PATTERN)].map(([, value]) => value)

    expect(copied).toEqual(["maya:s3cret", "https://vault.example/mcp", "s3cret"])
  })

  it("names the entries the setting has to keep", () => {
    expect(renderFor({ memberNames: ["alex", "sam"] })).toContain(
      "Keep the entries already there (alex and sam, and any you haven't applied yet), so that it reads <code>alex:…,sam:…,maya:…</code>. Leaving one out signs that person out.",
    )
  })

  it("says to keep other entries when the server started with none", () => {
    expect(renderFor()).toContain(`<p class="hint">${OTHER_ENTRIES_HINT}</p>`)
  })

  it("says when the person can connect, and what to do with the address and the secret", () => {
    const words = toWords(renderFor())

    expect(words).toContain(
      "You see it only now, because the server doesn't save it. If you reload, go back or lose it, make another. maya can connect once steps 1 and 2 are done.",
    )
    expect(words).toContain(
      "Send the person this address and this secret privately, or use them on your own new device. In the app's settings, add the address as a connector or MCP server. Then paste the secret on the approval page that opens. The app then shows under “Approved by maya”. Address https://vault.example/mcp",
    )
  })

  it("names the limits that other people have, which a hidden setting does not show", () => {
    const html = renderFor({
      memberNames: ["sam", "importer"],
      memberAccessByName: new Map([
        ["sam", "read-only"],
        ["importer", "create-only"],
      ]),
    })

    expect(html).toContain(
      "Keep the entries already there (<code>sam:read-only</code>, <code>importer:create-only</code>, and any you haven't applied yet), because anyone left out gets the same access as your MCP token.",
    )
  })

  it("offers no limit while the server is read-only, because nobody can add then", () => {
    const html = renderFor({ serverIsReadOnly: true })

    expect(html).toContain(
      '<p class="hint">maya then has the same access as your MCP token. While the server is read-only, that is only reading and searching.</p>',
    )
    expect(html).not.toContain("maya:create-only")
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
      memberAccessByName: new Map(),
      serverIsReadOnly: false,
      installMethod: undefined,
    })

    expect(html.includes("This address works only on the server's own computer.")).toBe(
      showLocalAddressNote,
    )
  })

  it("shows markup in a listed name as text", () => {
    const html = renderFor({ memberNames: ["<i>sam</i>"] })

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
