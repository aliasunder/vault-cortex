import { runInNewContext } from "node:vm"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import type { PreflightProblem } from "../../vault-preflight.js"
import { renderSetupPage } from "../setup-page.js"
import type { HostingPlatform } from "../setup-page.js"

const SIGN_IN = {
  kind: "sign-in" as const,
  savedLoginFailed: false,
  insecureTransport: false,
}

// Both hold a character that HTML escapes, so a page that shows one as it is fails.
const ACCOUNT_EMAIL = "r&d@example.com"
const VAULT_NAME = "R&D"

const RESTARTING = {
  kind: "restarting" as const,
  accountEmail: ACCOUNT_EMAIL,
  publicUrl: new URL("https://vault.example.com"),
}

/** Matches an element that holds text a person reads, capturing what is inside it. */
const TEXT_BLOCK_PATTERN =
  /<(h1|p|li|label|button|a)\b[^>]*>(.*?)<\/\1>|<div class="(?:error|notice|hint)">(.*?)<\/div>/gs

/** The text of each block, in the order of the page. */
const readTextBlocks = (html: string): string[] => {
  return [...html.matchAll(TEXT_BLOCK_PATTERN)].map(([, , blockHtml = "", boxHtml = ""]) => {
    return `${blockHtml}${boxHtml}`.split(/<[^>]+>/).join("")
  })
}

/** The address behind each link. */
const readLinks = (html: string): Array<string | undefined> => {
  return [...html.matchAll(/<a [^>]*href="([^"]*)"/g)].map(([, address]) => address)
}

const readTitle = (html: string): string | undefined => /<title>([^<]*)<\/title>/.exec(html)?.[1]

/** Matches a form with its fields. */
const FORM_PATTERN = /<form method="POST" action="([^"]*)">(.*?)<\/form>/s

/** Matches a field, capturing its type, its name and the value it starts with. */
const FIELD_PATTERN = /<input type="([^"]+)"[^>]*? name="([^"]+)"(?: value="([^"]*)")?/g

/** The page's form: where it goes, and each field's name with its type or fixed value. */
const readForm = (html: string) => {
  const [, action, formHtml = ""] = FORM_PATTERN.exec(html) ?? []
  const fields = [...formHtml.matchAll(FIELD_PATTERN)].map(([, type, name, value]) => {
    return `${name}: ${value ?? type}`
  })
  return { action, fields }
}

/** Runs the page's script with the given browser globals. */
const runPageScript = (html: string, browserGlobals: object): void => {
  const [, htmlFromScript = ""] = html.split("<script>")
  const [script = ""] = htmlFromScript.split("</script>")
  runInNewContext(script, {
    document: Object.assign(new EventTarget(), {
      querySelectorAll: () => [],
      getElementById: () => ({ textContent: "" }),
    }),
    history: { replaceState: () => undefined },
    location: { origin: "https://vault.example.com", pathname: "/setup" },
    window: new EventTarget(),
    setTimeout,
    clearTimeout,
    ...browserGlobals,
  })
}

describe("the sign-in page", () => {
  it("asks for the token, the email and the password, and sends all three", () => {
    const html = renderSetupPage(SIGN_IN)

    expect(readTextBlocks(html)).toEqual([
      "Connect Obsidian Sync",
      "Sign in with your Obsidian account so this server can sync your vault. Your email and password are sent to Obsidian once and not kept; only the Sync token they return is stored.",
      "MCP token",
      "Show",
      "The MCP_AUTH_TOKEN value from your deployment's settings — it proves this is your server.",
      "Obsidian account email",
      "Obsidian account password",
      "Sign in",
    ])
    // The Show button finds the token field through its form.
    expect(readForm(html)).toEqual({
      action: "/setup",
      fields: ["token: password", "email: email", "password: password"],
    })
  })

  it.each([
    {
      label: "a saved login that stopped working",
      view: { ...SIGN_IN, savedLoginFailed: true },
      notice:
        "The server could not log in to Obsidian with your saved login. Sign in again to replace it. If that fails too, Obsidian may not be answering, so wait a few minutes.",
    },
    {
      label: "a page served without HTTPS",
      view: { ...SIGN_IN, insecureTransport: true },
      notice:
        "This page is not using HTTPS, so your password would travel unencrypted. Set up HTTPS before signing in.",
    },
    {
      label: "an error, with its text escaped",
      view: { ...SIGN_IN, error: `<script>"x"</script>` },
      notice: "&lt;script&gt;&quot;x&quot;&lt;/script&gt;",
    },
  ])("names $label above the form", ({ view, notice }) => {
    const [heading, firstNotice] = readTextBlocks(renderSetupPage(view))

    expect([heading, firstNotice]).toEqual(["Connect Obsidian Sync", notice])
  })

  it.each([
    { hostingPlatform: "railway", place: "the service's Variables tab on Railway" },
    { hostingPlatform: "render", place: "the service's Environment tab on Render" },
  ] as const)(
    "says where the token is on $hostingPlatform",
    ({ hostingPlatform, place }: { hostingPlatform: HostingPlatform; place: string }) => {
      const html = renderSetupPage({ ...SIGN_IN, hostingPlatform })

      expect(readTextBlocks(html)[4]).toBe(
        `The MCP_AUTH_TOKEN value from ${place} — it proves this is your server.`,
      )
    },
  )
})

describe("the two-factor page", () => {
  it("asks for the code only, and sends it with the ID of the sign-in", () => {
    const html = renderSetupPage({ kind: "mfa", pendingSignInId: 'id"1' })

    expect(readTextBlocks(html)).toEqual([
      "Two-factor code",
      "Your Obsidian account uses two-factor authentication. Enter the code from your authenticator app.",
      "Code",
      "Verify",
    ])
    expect(readForm(html)).toEqual({
      action: "/setup",
      fields: ["request_id: id&quot;1", "mfa: text"],
    })
  })

  it("shows what was wrong with the last code", () => {
    const html = renderSetupPage({
      kind: "mfa",
      pendingSignInId: "id-1",
      error: "2FA code is incorrect",
    })

    expect(readTextBlocks(html).slice(0, 2)).toEqual(["Two-factor code", "2FA code is incorrect"])
  })
})

describe("the page about a setting that has to change", () => {
  const RENDER_SETTINGS = "the service's Environment tab on Render"
  const RAILWAY_SETTINGS = "the service's Variables tab on Railway"

  it.each<{
    label: string
    problem: PreflightProblem
    hostingPlatform?: HostingPlatform
    explanation: string[]
  }>([
    {
      label: "a VAULT_NAME that no vault has",
      problem: {
        kind: "vault-not-found",
        vaultName: VAULT_NAME,
        vaultNames: ["Work <2026>", "Personal"],
      },
      hostingPlatform: "railway",
      explanation: [
        "There is no vault named R&amp;D in this Obsidian account (names are case-sensitive).",
        "Your account's vaults:",
        "Work &lt;2026&gt;",
        "Personal",
        `Fix VAULT_NAME in ${RAILWAY_SETTINGS}, redeploy, then sign in here again.`,
      ],
    },
    {
      label: "a VAULT_NAME when there are no vaults",
      problem: { kind: "vault-not-found", vaultName: VAULT_NAME, vaultNames: [] },
      explanation: [
        "There is no vault named R&amp;D in this Obsidian account (names are case-sensitive).",
        "Your account has no vaults in Obsidian Sync yet.",
        "Fix VAULT_NAME in your deployment's settings, redeploy, then sign in here again.",
      ],
    },
    {
      label: "an unset VAULT_NAME",
      problem: { kind: "vault-name-unset" },
      explanation: [
        "VAULT_NAME is not set, so the server does not know which vault to sync.",
        "Add VAULT_NAME to your deployment's settings — your vault's name, the same as it is in Obsidian — then redeploy and sign in here again.",
      ],
    },
    {
      label: "a VAULT_NAME that two vaults share",
      problem: { kind: "vault-name-ambiguous", vaultName: VAULT_NAME },
      explanation: [
        "This Obsidian account has more than one vault named R&amp;D, so the server cannot tell which one to sync.",
        "Rename one of them in Obsidian, then sign in here again.",
      ],
    },
    {
      label: "a missing VAULT_PASSWORD",
      problem: { kind: "password-missing", vaultName: VAULT_NAME },
      hostingPlatform: "render",
      explanation: [
        "The vault R&amp;D is end-to-end encrypted, and VAULT_PASSWORD is not set.",
        `Add VAULT_PASSWORD — the vault's encryption password — to ${RENDER_SETTINGS}, redeploy, then sign in here again.`,
      ],
    },
    {
      label: "a VAULT_PASSWORD that Obsidian refuses",
      problem: {
        kind: "vault-access-rejected",
        vaultName: VAULT_NAME,
        apiMessage: "Wrong vault key, <try> again.",
      },
      explanation: [
        "Obsidian did not accept VAULT_PASSWORD for the vault R&amp;D: Wrong vault key, &lt;try&gt; again.",
        "Fix VAULT_PASSWORD — the vault's encryption password — in your deployment's settings, redeploy, then sign in here again.",
      ],
    },
    {
      label: "an encryption version that is too new",
      problem: { kind: "vault-key-underivable", vaultName: VAULT_NAME, encryptionVersion: 4 },
      explanation: [
        "The vault R&amp;D uses encryption version 4, which the Obsidian Sync client this server ships does not support, so syncing it would fail on the next start.",
        "Update the server to a newer release, redeploy, then sign in here again.",
      ],
    },
    {
      // A newer server doesn't help here, so the page must not advise an update.
      label: "an encryption version that is too old",
      problem: { kind: "vault-key-underivable", vaultName: VAULT_NAME, encryptionVersion: 1 },
      explanation: [
        "The vault R&amp;D uses encryption version 1, which the Obsidian Sync client this server ships does not support, so syncing it would fail on the next start.",
        "Report it with the vault's Obsidian Sync settings.",
      ],
    },
    {
      label: "a vault listing that lacks key details",
      problem: {
        kind: "vault-key-underivable",
        vaultName: VAULT_NAME,
        encryptionVersion: undefined,
      },
      explanation: [
        "Obsidian's vault listing did not include what this server needs to check the password for R&amp;D, so syncing it would fail on the next start.",
        "Try again in a few minutes. If it keeps happening, report it with the vault's Obsidian Sync settings.",
      ],
    },
  ])(
    "explains $label and leads back to the sign-in",
    ({ problem, hostingPlatform, explanation }) => {
      const html = renderSetupPage({
        kind: "blocked",
        accountEmail: ACCOUNT_EMAIL,
        problem,
        hostingPlatform,
      })

      expect(readTextBlocks(html)).toEqual([
        "One more setting",
        "Signed in as r&amp;d@example.com.",
        ...explanation,
        "Nothing was saved this time; the sign-in only takes a moment to repeat.",
        "Back to the sign-in",
      ])
      expect(readLinks(html)).toEqual(["/setup"])
    },
  )
})

describe("the page after too many tries", () => {
  it("says to wait and leads back to the sign-in", () => {
    const html = renderSetupPage({ kind: "rate-limited" })

    expect({ title: readTitle(html), text: readTextBlocks(html) }).toEqual({
      title: "Wait a minute — Vault Cortex",
      text: [
        "Wait a minute",
        "There were too many tries in the last minute. Wait a minute, then sign in again.",
        "Back to the sign-in",
      ],
    })
    expect(readLinks(html)).toEqual(["/setup"])
  })
})

const readHeading = (html: string): string | undefined => /<h1>([^<]*)<\/h1>/.exec(html)?.[1]

/** Matches one part of the last page, capturing its state, whether it starts hidden, and
 *  what is inside it. */
const PART_PATTERN = /<section data-state="([^"]+)"( hidden)?>(.*?)<\/section>/gs

const readParts = (html: string) => {
  return [...html.matchAll(PART_PATTERN)].map(([, state = "", hidden, partHtml = ""]) => ({
    dataset: { state },
    hidden: Boolean(hidden),
    heading: readHeading(partHtml),
    text: readTextBlocks(partHtml),
  }))
}

describe("the last page", () => {
  it("opens on the part that waits for the server, under that part's title", () => {
    const html = renderSetupPage(RESTARTING)

    const visibleParts = readParts(html).filter((part) => !part.hidden)

    expect({ title: readTitle(html), visibleParts }).toEqual({
      title: "Starting your server — Vault Cortex",
      visibleParts: [
        {
          dataset: { state: "starting" },
          hidden: false,
          heading: "Starting your server",
          text: [
            "Starting your server",
            "Signed in as r&amp;d@example.com. The server is restarting to download your vault and build its search index. That takes a few minutes, or about 15 for a large vault.",
            "This page updates by itself when the server is ready.",
            "Keep this page open. Until the server is ready, a reload or Back shows an error, but the setup goes on. If you close it, open this address later:",
            "https://vault.example.com/setup",
            "Still waiting after 15 minutes? The server's log says why. Run docker logs vault-cortex. If the container has stopped, start it with docker start vault-cortex.",
          ],
        },
      ],
    })
  })

  it("holds the parts for a server that is ready and for one that could not log in", () => {
    const hiddenParts = readParts(renderSetupPage(RESTARTING)).filter((part) => part.hidden)

    expect(hiddenParts).toEqual([
      {
        dataset: { state: "ready" },
        hidden: true,
        heading: "Setup complete",
        text: [
          "Setup complete",
          "Signed in as r&amp;d@example.com. Your vault is ready.",
          "To connect your AI app, add this address in the app:",
          "https://vault.example.com/mcp",
          "How to add it in your app",
          "When the app asks for approval, paste the MCP_AUTH_TOKEN value from your deployment's settings.",
        ],
      },
      {
        dataset: { state: "signed-out" },
        hidden: true,
        heading: "Sign in again",
        text: [
          "Sign in again",
          "The server has restarted, but it could not log in to Obsidian. That happens when Obsidian's servers don't answer. Wait a few minutes, then sign in again.",
          "Back to the sign-in",
        ],
      },
    ])
  })

  it("has every part in the region whose changes a screen reader announces", () => {
    const [, liveRegionHtml = ""] =
      /<div aria-live="polite">(.*)<\/div>/s.exec(renderSetupPage(RESTARTING)) ?? []

    const announcedStates = readParts(liveRegionHtml).map((part) => part.dataset.state)

    expect(announcedStates).toEqual(["starting", "ready", "signed-out"])
  })

  it.each([
    {
      hostingPlatform: "render",
      logPlace: "the service's Logs tab on Render",
      tokenPlace: "the service's Environment tab on Render",
    },
    {
      hostingPlatform: "railway",
      logPlace: "the service's Deployments → View logs on Railway",
      tokenPlace: "the service's Variables tab on Railway",
    },
  ] as const)(
    "says where the log and the token are on $hostingPlatform",
    ({ hostingPlatform, logPlace, tokenPlace }) => {
      const [startingPart, readyPart] = readParts(
        renderSetupPage({ ...RESTARTING, hostingPlatform }),
      )

      expect([startingPart?.text.at(-1), readyPart?.text.at(-1)]).toEqual([
        `Still waiting after 15 minutes? The server's log says why. Open ${logPlace}.`,
        `When the app asks for approval, paste the MCP_AUTH_TOKEN value from ${tokenPlace}.`,
      ])
    },
  )

  it("links the README's steps for each app, in a tab of its own", () => {
    expect(renderSetupPage(RESTARTING)).toContain(
      '<a class="guide" href="https://github.com/aliasunder/vault-cortex#connect-your-mcp-client" target="_blank" rel="noopener">How to add it in your app</a>',
    )
  })

  it("describes both addresses in words when PUBLIC_URL is not set", () => {
    const [startingPart, readyPart] = readParts(
      renderSetupPage({ ...RESTARTING, publicUrl: undefined }),
    )

    expect([startingPart?.text[4], readyPart?.text[3]]).toEqual([
      "The address of this page.",
      "This server's address, with /mcp at the end.",
    ])
  })
})

describe("the last page while the server restarts", () => {
  beforeEach(() => {
    vi.useFakeTimers()
  })
  afterEach(() => {
    vi.useRealTimers()
  })

  /** What a browser gets when it asks /healthz. */
  const ANSWERS = {
    noServer: () => Promise.reject(new TypeError("Failed to fetch")),
    // Some hosts answer with JSON, which would read as a server that is ready.
    hostError: () => Promise.resolve(Response.json({ code: 502 }, { status: 502 })),
    hostPage: () => Promise.resolve(new Response("<h1>Starting</h1>")),
    setupMode: () => Promise.resolve(Response.json({ ok: true, mode: "setup" })),
    fullServer: () => Promise.resolve(Response.json({ ok: true })),
  }

  /** Loads the page, answers one check after the other, and returns what is on screen
   *  after each, with the number of checks made in all. */
  const watchPage = async (answers: ReadonlyArray<keyof typeof ANSWERS>) => {
    const html = renderSetupPage(RESTARTING)
    const parts = readParts(html).map((part) => ({
      ...part,
      querySelector: (selector: string) =>
        selector === "h1" && part.heading ? { textContent: part.heading } : null,
    }))
    const pageDocument = {
      title: readTitle(html),
      querySelectorAll: (selector: string) => (selector === "[data-state]" ? parts : []),
    }
    const readScreen = () => ({
      title: pageDocument.title,
      headings: parts.filter((part) => !part.hidden).map((part) => part.heading),
    })
    const fetchHealth = vi.fn()
    for (const answer of answers) fetchHealth.mockImplementationOnce(ANSWERS[answer])
    runPageScript(html, { document: pageDocument, fetch: fetchHealth })

    const screens: Array<ReturnType<typeof readScreen>> = []
    for (const _answer of answers) {
      await vi.advanceTimersByTimeAsync(5_000)
      screens.push(readScreen())
    }
    // A page that has stopped checking makes no more requests, however long it stays open.
    if (answers.at(-1) === "fullServer") await vi.advanceTimersByTimeAsync(60_000)
    return { screens, checks: fetchHealth.mock.calls }
  }

  const STARTING = {
    title: "Starting your server — Vault Cortex",
    headings: ["Starting your server"],
  }
  const SIGNED_OUT = { title: "Sign in again — Vault Cortex", headings: ["Sign in again"] }
  const READY = { title: "Setup complete — Vault Cortex", headings: ["Setup complete"] }

  it("waits through the host's errors and then shows the ready part", async () => {
    const { screens, checks } = await watchPage(["noServer", "hostError", "hostPage", "fullServer"])

    expect(screens).toEqual([STARTING, STARTING, STARTING, READY])
    expect(checks).toEqual(Array(4).fill(["/healthz", { cache: "no-store" }]))
  })

  it("asks for the sign-in again when the server comes back in setup mode", async () => {
    const { screens } = await watchPage(["noServer", "setupMode"])

    expect(screens).toEqual([STARTING, SIGNED_OUT])
  })

  it("goes on checking after that, because another restart can work", async () => {
    const { screens } = await watchPage(["setupMode", "noServer", "fullServer"])

    expect(screens).toEqual([SIGNED_OUT, STARTING, READY])
  })
})

describe("the page of a server that is set up", () => {
  it("says how to connect an app, with no word about Obsidian Sync", () => {
    const html = renderSetupPage({ kind: "configured" })

    // The local image serves this page too, and it runs without Obsidian Sync.
    expect({ title: readTitle(html), text: readTextBlocks(html) }).toEqual({
      title: "Already set up — Vault Cortex",
      text: [
        "Already set up",
        "This server is set up and running.",
        "To connect your AI app, add this address in the app:",
        "this page's address, with /mcp in place of /setup",
        "How to add it in your app",
        "When the app asks for approval, paste the MCP_AUTH_TOKEN value from your deployment's settings.",
      ],
    })
  })

  it("takes the address from the visitor's own browser", () => {
    const address = { textContent: "" }

    runPageScript(renderSetupPage({ kind: "configured" }), {
      document: { getElementById: (id: string) => (id === "app-address" ? address : null) },
      location: { origin: "http://localhost:8000", pathname: "/setup" },
    })

    expect(address.textContent).toBe("http://localhost:8000/mcp")
  })
})

describe("a pressed button", () => {
  beforeEach(() => {
    vi.useFakeTimers()
  })
  afterEach(() => {
    vi.useRealTimers()
  })

  /** Matches the submit button, capturing its pressed text and its own. */
  const SUBMIT_BUTTON_PATTERN = /<button type="submit"[^>]* data-pressed="([^"]+)">([^<]*)</

  /** Matches a form's feedback restoration policy. */
  const FEEDBACK_RESET_PATTERN = /data-feedback-reset="([^"]+)"/

  /** Loads the page's script. `press` submits the form as the button does, and returns
   *  whether the browser would send it. */
  const loadForm = (html: string) => {
    const pageDocument = new EventTarget()
    const pageWindow = new EventTarget()
    runPageScript(html, { document: pageDocument, window: pageWindow })
    const [, pressed, textContent = ""] = SUBMIT_BUTTON_PATTERN.exec(html) ?? []
    const button = { dataset: { pressed }, textContent }
    const formClasses = new Set<string>()
    const form = {
      dataset: { feedbackReset: FEEDBACK_RESET_PATTERN.exec(html)?.[1] },
      classList: {
        add: (name: string) => formClasses.add(name),
        remove: (name: string) => formClasses.delete(name),
        contains: (name: string) => formClasses.has(name),
      },
    }
    const press = (): boolean => {
      // The event reaches the document, and its target stays the form.
      const submitEvent = Object.defineProperties(new Event("submit", { cancelable: true }), {
        target: { value: form },
        submitter: { value: button },
      })
      return pageDocument.dispatchEvent(submitEvent)
    }
    return { button, press, pageWindow }
  }

  // A sign-in can take three calls to Obsidian of 30 seconds each.
  it.each([
    {
      label: "the sign-in page",
      html: renderSetupPage(SIGN_IN),
      text: "Sign in",
      pressedText: "Signing in… don't reload",
    },
    {
      label: "the two-factor page",
      html: renderSetupPage({ kind: "mfa", pendingSignInId: "id-1" }),
      text: "Verify",
      pressedText: "Verifying… don't reload",
    },
  ])("on $label sends one form in two minutes", ({ html, text, pressedText }) => {
    const { button, press } = loadForm(html)
    const isFirstSent = press()
    vi.advanceTimersByTime(119_999)
    const isSecondSent = press()
    const textBefore = button.textContent

    vi.advanceTimersByTime(1)

    expect({ isFirstSent, isSecondSent, textBefore, textAfter: button.textContent }).toEqual({
      isFirstSent: true,
      isSecondSent: false,
      textBefore: pressedText,
      textAfter: text,
    })
    expect(press()).toBe(true)
  })

  it.each([
    {
      label: "the sign-in page",
      html: renderSetupPage(SIGN_IN),
      text: "Sign in",
      pressedText: "Signing in… don't reload",
    },
    {
      label: "the two-factor page",
      html: renderSetupPage({ kind: "mfa", pendingSignInId: "id-1" }),
      text: "Verify",
      pressedText: "Verifying… don't reload",
    },
  ])("on $label keeps a pending submission through departure", ({ html, text, pressedText }) => {
    const { button, press, pageWindow } = loadForm(html)

    expect(press()).toBe(true)
    pageWindow.dispatchEvent(new Event("pagehide"))
    vi.advanceTimersByTime(119_999)

    expect(press()).toBe(false)
    expect(button.textContent).toBe(pressedText)
    vi.advanceTimersByTime(1)

    expect(button.textContent).toBe(text)
    expect(press()).toBe(true)
  })
})

describe("a reload", () => {
  /** The addresses the page puts in place of the entry a form opened. */
  const readReplacedEntries = (html: string): unknown[][] => {
    const replaceState = vi.fn()
    runPageScript(html, { history: { replaceState }, setTimeout: vi.fn() })
    return replaceState.mock.calls
  }

  it.each([
    { label: "the sign-in page", html: renderSetupPage({ ...SIGN_IN, error: "Login failed" }) },
    {
      label: "the two-factor page after a wrong code",
      html: renderSetupPage({ kind: "mfa", pendingSignInId: "id-2", error: "wrong code" }),
    },
    {
      label: "the page about a setting",
      html: renderSetupPage({
        kind: "blocked",
        accountEmail: ACCOUNT_EMAIL,
        problem: { kind: "vault-name-unset" },
      }),
    },
    { label: "the page after too many tries", html: renderSetupPage({ kind: "rate-limited" }) },
    { label: "the last page", html: renderSetupPage(RESTARTING) },
  ])("of $label opens /setup anew instead of sending the form again", ({ html }) => {
    // A browser forgets the form of an entry that is replaced, address unchanged.
    expect(readReplacedEntries(html)).toEqual([[null, "", "/setup"]])
  })

  it("of the first two-factor page sends the sign-in form again, which brings the code field back", () => {
    const html = renderSetupPage({ kind: "mfa", pendingSignInId: "id-1" })

    expect(readReplacedEntries(html)).toEqual([])
  })
})
