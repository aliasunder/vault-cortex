import { runInNewContext } from "node:vm"
import { createFormScriptHarness } from "../../../http/utils/__tests__/helpers/form-script-harness.js"
import { afterEach, beforeEach, describe, it, expect, vi } from "vitest"
import { renderAccessDeniedPage, renderConsentPage } from "../consent-page.js"
import { readDeclarations } from "./helpers/read-declarations.js"

const baseParams = {
  clientName: "Test Client",
  clientId: "client-123",
  publishedBy: undefined,
  redirectUri: "https://claude.ai/api/mcp/auth_callback",
  requestId: "req-abc",
}

const GRANT_TEXT = "Everything this server's tools can do in your vault"

/** Matches a field's label div followed by its value div, capturing both texts. */
const FIELD_ROW_PATTERN = /<div class="label">([^<]*)<\/div>\s*<div class="value">([^<]*)<\/div>/g

/** Every label and value row on the page, in page order. */
const readFieldRows = (html: string) => {
  return [...html.matchAll(FIELD_ROW_PATTERN)].map((match) => ({
    label: match[1],
    value: match[2],
  }))
}

const expectedRows = (destination: string): Array<{ label: string; value: string }> => [
  { label: "Application", value: "Test Client" },
  { label: "Client ID", value: "client-123" },
  { label: "Sends access to", value: destination },
  { label: "Access", value: GRANT_TEXT },
]

/** Matches the title in the browser tab. */
const TITLE_PATTERN = /<title>([^<]*)<\/title>/

it("titles the consent page's browser tab", () => {
  const html = renderConsentPage(baseParams)

  expect(TITLE_PATTERN.exec(html)?.[1]).toBe("Authorize — Vault Cortex")
})

describe("consent page rows", () => {
  it.each([
    {
      label: "a web address as its origin",
      redirectUri: "https://claude.ai/api/mcp/auth_callback",
      destination: "https://claude.ai",
    },
    {
      label: "a loopback address with its port",
      redirectUri: "http://127.0.0.1:19876/callback",
      destination: "http://127.0.0.1:19876",
    },
    {
      label: "an IPv6 loopback address with its port",
      redirectUri: "http://[::1]:9000/cb",
      destination: "http://[::1]:9000",
    },
    {
      label: "an app scheme with a host as scheme and host",
      redirectUri: "claude://claude.ai/cb",
      destination: "claude://claude.ai",
    },
    {
      label: "an app link with no host as written",
      redirectUri: "claude.ai:callback",
      destination: "claude.ai:callback",
    },
    {
      label: "a native app callback with no host as written",
      redirectUri: "com.example.app:/oauth/callback",
      destination: "com.example.app:/oauth/callback",
    },
    {
      label: "blank characters in an app link with no host as codes",
      redirectUri: `web+x:${String.fromCodePoint(0xa0, 0x2800)}https://claude.ai`,
      destination: "web+x:%C2%A0%E2%A0%80https://claude.ai",
    },
    {
      label: "the host after the userinfo, not the userinfo",
      redirectUri: "https://claude.ai@other.example/cb",
      destination: "https://other.example",
    },
    {
      label: "a host with a lookalike letter as punycode",
      redirectUri: "https://clаude.ai/cb",
      destination: "https://xn--clude-5ve.ai",
    },
    {
      label: "a lookalike subdomain in full",
      redirectUri: "https://claude.ai.other.example/cb",
      destination: "https://claude.ai.other.example",
    },
    {
      label: "a host holding & escaped",
      redirectUri: "https://a&b.example/cb",
      destination: "https://a&amp;b.example",
    },
    {
      label: "an unparseable address as written, escaped",
      redirectUri: "not a url <b>",
      destination: "not a url &lt;b&gt;",
    },
  ])("shows $label", ({ redirectUri, destination }) => {
    const html = renderConsentPage({ ...baseParams, redirectUri })

    expect(readFieldRows(html)).toEqual(expectedRows(destination))
  })

  it("shows a 300-character host whole", () => {
    const longHost = `${"a".repeat(292)}.example`

    const html = renderConsentPage({ ...baseParams, redirectUri: `https://${longHost}/cb` })

    expect(longHost).toHaveLength(300)
    expect(readFieldRows(html)).toEqual(expectedRows(`https://${longHost}`))
  })

  it.each([
    { label: "no name", clientName: undefined },
    { label: "an empty name", clientName: "" },
  ])("shows the client ID as the application when the client has $label", ({ clientName }) => {
    const html = renderConsentPage({ ...baseParams, clientName })

    expect(readFieldRows(html)).toEqual([
      { label: "Application", value: "client-123" },
      ...expectedRows("https://claude.ai").slice(1),
    ])
  })
})

describe("consent page for an app with a metadata document", () => {
  const documentAppParams = {
    ...baseParams,
    clientId: "https://app.example/oauth/client.json",
    publishedBy: "app.example",
  }

  /** The line below the address access is sent to. */
  const NOTE_PATTERN = /<div class="note">([^<]*)<\/div>/
  const LOOPBACK_NOTE =
    "An app on the computer you're using. Approve only if you started this sign-in there."

  it("names the document's host above the client ID", () => {
    const html = renderConsentPage(documentAppParams)

    expect(readFieldRows(html)).toEqual([
      { label: "Application", value: "Test Client" },
      { label: "Published by", value: "app.example" },
      { label: "Client ID", value: "https://app.example/oauth/client.json" },
      { label: "Sends access to", value: "https://claude.ai" },
      { label: "Access", value: GRANT_TEXT },
    ])
  })

  it("escapes the app's name and ID", () => {
    const html = renderConsentPage({
      ...documentAppParams,
      clientName: "<b>App</b>",
      clientId: "https://app.example/client.json?a=1&b=2",
    })

    expect(readFieldRows(html)).toEqual([
      { label: "Application", value: "&lt;b&gt;App&lt;/b&gt;" },
      { label: "Published by", value: "app.example" },
      { label: "Client ID", value: "https://app.example/client.json?a=1&amp;b=2" },
      { label: "Sends access to", value: "https://claude.ai" },
      { label: "Access", value: GRANT_TEXT },
    ])
  })

  it.each([
    {
      label: "text direction and zero-width characters",
      clientName: `Cla${String.fromCodePoint(0x202e)}u${String.fromCodePoint(0x200b)}de`,
      shownName: "Cla u de",
    },
    {
      label: "runs of no-break spaces and line breaks",
      clientName: `App${String.fromCodePoint(0xa0).repeat(70)}Published by\n\nclaude.ai`,
      shownName: "App Published by claude.ai",
    },
    {
      label: "blank Braille patterns",
      clientName: `App${String.fromCodePoint(0x2800).repeat(60)}Published by claude.ai`,
      shownName: "App Published by claude.ai",
    },
    { label: "another script", clientName: "دستیار 助手", shownName: "دستیار 助手" },
  ])("shows a name with $label as plain text", ({ clientName, shownName }) => {
    const pages = [baseParams, documentAppParams].map((params) => {
      return renderConsentPage({ ...params, clientName })
    })

    expect(pages.map((html) => readFieldRows(html)[0])).toEqual([
      { label: "Application", value: shownName },
      { label: "Application", value: shownName },
    ])
  })

  it.each([
    { label: "a zero-width space", codePoint: 0x200b },
    { label: "a blank Korean letter", codePoint: 0x3164 },
    { label: "a blank Braille pattern", codePoint: 0x2800 },
    { label: "the placeholder for an embedded object", codePoint: 0xfffc },
  ])("shows the client ID for a name that is only $label", ({ codePoint }) => {
    const clientName = String.fromCodePoint(codePoint)
    const pages = [baseParams, documentAppParams].map((params) => {
      return renderConsentPage({ ...params, clientName })
    })

    expect(pages.map((html) => readFieldRows(html)[0])).toEqual([
      { label: "Application", value: "client-123" },
      { label: "Application", value: "https://app.example/oauth/client.json" },
    ])
  })

  it("keeps a name of any length on one line, so it can't look like other rows", () => {
    const html = renderConsentPage({ ...baseParams, clientName: "a".repeat(4500) })

    expect(html).toContain(
      ".app-name .value{white-space:nowrap;overflow:hidden;text-overflow:ellipsis}",
    )
    expect(html).toContain(`<div class="field app-name">
    <div class="label">Application</div>
    <div class="value">${"a".repeat(4500)}</div>`)
  })

  // Wrapped between words, a host such as account-claude.ai could show
  // "claude.ai" alone on a line.
  it("wraps between words only in the row that holds a sentence", () => {
    const html = renderConsentPage(documentAppParams)

    expect(html).toContain(".value{font-size:.9rem;color:#e4e4e7;word-break:break-all}")
    expect(html).toContain(".access .value{word-break:normal}")
    expect(html).toContain(`<div class="field access">
    <div class="label">Access</div>`)
    expect(html.match(/class="field access"/g)).toHaveLength(1)
  })

  it("escapes the document's host", () => {
    const html = renderConsentPage({ ...documentAppParams, publishedBy: "a&b.example" })

    expect(readFieldRows(html)[1]).toEqual({
      label: "Published by",
      value: "a&amp;b.example",
    })
  })

  it.each([
    "http://localhost:4100/callback",
    "http://127.0.0.1:4100/callback",
    "http://[::1]:4100/callback",
  ])("warns that %s is an app on the person's own computer", (redirectUri) => {
    const html = renderConsentPage({ ...documentAppParams, redirectUri })

    expect(NOTE_PATTERN.exec(html)?.[1]).toBe(LOOPBACK_NOTE)
  })

  it.each([
    { label: "an app with a web address", params: documentAppParams },
    {
      label: "a registered app on the person's own computer",
      params: { ...baseParams, redirectUri: "http://localhost:4100/callback" },
    },
  ])("shows no such warning for $label", ({ params }) => {
    expect(NOTE_PATTERN.exec(renderConsentPage(params))).toBeNull()
  })
})

/** Matches a field or a button, capturing its kind and its attributes. */
const CONTROL_PATTERN = /<(input|button)([^>]*)>/g

/** Matches an attribute that lets the page's address or its loading move the focus to
 *  an element. */
const FOCUS_ATTRIBUTE_PATTERN = / (id|autofocus)\b/

/** Matches the token field's caption, the field with its Show button, and the line below,
 *  capturing the two texts. */
const TOKEN_FIELD_PATTERN =
  /<div class="label">([^<]*)<\/div>\s*<div class="token-input">.*?<\/div>\s*<div class="hint">(.*?)<\/div>/s

describe("consent page token field", () => {
  it("says which value each person uses: the one they were given, or the owner's token", () => {
    const [, caption, hint] = TOKEN_FIELD_PATTERN.exec(renderConsentPage(baseParams)) ?? []

    expect({ caption, hint }).toEqual({
      caption: "Token or secret",
      hint: "Use the secret this server's owner gave you. If you're the owner, use its <code>MCP_AUTH_TOKEN</code>.",
    })
  })

  // A finger needs 44 pixels, and Safari on a phone zooms the page in on a field whose
  // text is under 16. Every height on the page is listed, because a height on one button's
  // own rule would replace the 44 pixels.
  it("makes both fields and every button big enough for a phone", () => {
    const html = renderConsentPage(baseParams)

    expect({
      heights: readDeclarations(html, /^(min-|max-)?height:/),
      fieldTextSizes: readDeclarations(html, /^font-size:/).filter((textSize) => {
        return textSize.includes(" input")
      }),
    }).toEqual({
      heights: [
        "body min-height:100vh",
        ".token-input input,.number-field input min-height:44px",
        "button min-height:44px",
        ".decision-status min-height:2.8em",
      ],
      fieldTextSizes: [".token-input input,.number-field input font-size:1rem"],
    })
  })

  // The field has the code font for the token. The placeholder is a sentence.
  it("shows the placeholder in the page's font, not the field's code font", () => {
    const fonts = readDeclarations(renderConsentPage(baseParams), /^font-family:/)

    expect(fonts.filter((font) => font.includes("::placeholder"))).toEqual([
      "input::placeholder font-family:system-ui,-apple-system,sans-serif",
    ])
  })

  it("renders the token field masked by default", () => {
    const html = renderConsentPage(baseParams)
    // The token is a credential — it must start hidden, not in plaintext.
    expect(/ type="([^"]*)"[^>]* name="token"/.exec(html)?.[1]).toBe("password")
  })

  it("gives the token field its caption as the name a screen reader reads", () => {
    const html = renderConsentPage(baseParams)

    expect({
      caption: TOKEN_FIELD_PATTERN.exec(html)?.[1],
      ariaLabel: / aria-label="([^"]*)"[^>]* name="token"/.exec(html)?.[1],
    }).toEqual({ caption: "Token or secret", ariaLabel: "Token or secret" })
  })

  // Enter in the token field approves, so only the person may put the focus there.
  it("gives no field or button an id or autofocus, so that opening the page focuses none", () => {
    const html = renderConsentPage(baseParams)

    const controls = [...html.matchAll(CONTROL_PATTERN)].map(([, kind, attributes = ""]) => ({
      kind,
      focusAttribute: FOCUS_ATTRIBUTE_PATTERN.exec(attributes)?.[1] ?? "none",
    }))

    expect(controls).toEqual([
      { kind: "input", focusAttribute: "none" },
      { kind: "input", focusAttribute: "none" },
      { kind: "button", focusAttribute: "none" },
      { kind: "input", focusAttribute: "none" },
      { kind: "button", focusAttribute: "none" },
      { kind: "button", focusAttribute: "none" },
    ])
  })
})

/** Matches the number field in its place between the token field and the buttons, capturing
 *  its caption, its attributes and the line below. */
const NUMBER_FIELD_PATTERN =
  /<\/div>\s*<\/div>\s*<div class="field number-field">\s*<div class="label">([^<]*)<\/div>\s*<input ([^>]*)>\s*<div class="hint">([^<]*)<\/div>\s*<\/div>\s*<div class="actions">/

describe("consent page number field", () => {
  it("asks for the number it shows, and says what to do", () => {
    const [, caption, attributes, hint] =
      NUMBER_FIELD_PATTERN.exec(renderConsentPage(baseParams)) ?? []

    expect({ caption, attributes, hint }).toEqual({
      caption: "Type 8255 to approve",
      attributes:
        'type="text" aria-label="Type 8255 to approve" title="Type 8255 to approve" pattern="\\s*8255\\s*" required inputmode="numeric" autocomplete="off"',
      hint: "Check the app's name and address above. Then type the number and press Approve.",
    })
  })

  it("shows the same number on the page after a wrong token", () => {
    const [firstPage, pageAfterWrongToken] = [
      renderConsentPage(baseParams),
      renderConsentPage({ ...baseParams, error: "Invalid token or secret." }),
    ].map((html) => NUMBER_FIELD_PATTERN.exec(html)?.[1])

    expect(firstPage).toBe("Type 8255 to approve")
    expect(pageAfterWrongToken).toBe(firstPage)
  })

  it("shows a different number for a different request ID", () => {
    const html = renderConsentPage({ ...baseParams, requestId: "req-xyz" })

    expect(NUMBER_FIELD_PATTERN.exec(html)?.[1]).toBe("Type 3928 to approve")
  })

  it("always shows four digits, and never a zero first", () => {
    const captions = Array.from({ length: 200 }, (_, index) => {
      const html = renderConsentPage({ ...baseParams, requestId: `request ${index}` })
      return NUMBER_FIELD_PATTERN.exec(html)?.[1] ?? "no number field"
    })

    expect(captions.filter((caption) => !/^Type [1-9]\d{3} to approve$/.test(caption))).toEqual([])
  })
})

/** Matches the opening tag of the Deny submit button. */
const DENY_BUTTON_PATTERN = /<button[^>]*value="deny"[^>]*>/

/** Matches the opening tag of the Approve submit button. */
const APPROVE_BUTTON_PATTERN = /<button[^>]*value="approve"[^>]*>/

/** Matches the form's opening tag. */
const FORM_TAG_PATTERN = /<form[^>]*>/

/** Matches the form, capturing what is inside it. */
const FORM_PATTERN = /<form method="POST" action="\/oauth\/decide"[^>]*>(.*?)<\/form>/s

/** The type, name and value of each field and button in the form, in page order. */
const readFormControls = (html: string) => {
  const formBody = FORM_PATTERN.exec(html)?.[1] ?? ""
  return [...formBody.matchAll(CONTROL_PATTERN)].map(([, , attributes = ""]) => ({
    type: / type="([^"]+)"/.exec(attributes)?.[1],
    name: / name="([^"]+)"/.exec(attributes)?.[1],
    value: / value="([^"]+)"/.exec(attributes)?.[1],
  }))
}

describe("consent page actions", () => {
  // Enter in the token field presses the first submit button of the field's form. A
  // button with no type is a submit button too, so the Show button's type counts.
  it("makes Approve the first submit button in the token field's form, so that Enter approves", () => {
    expect(readFormControls(renderConsentPage(baseParams))).toEqual([
      { type: "hidden", name: "request_id", value: "req-abc" },
      { type: "password", name: "token" },
      { type: "button" },
      { type: "text" },
      { type: "submit", name: "action", value: "approve" },
      { type: "submit", name: "action", value: "deny" },
    ])
  })

  it("shows the buttons the other way round, with Deny on the left", () => {
    const html = renderConsentPage(baseParams)

    expect(html).toContain(".actions{display:flex;flex-direction:row-reverse;")
    expect(html).toContain(`<div class="actions">
      <button type="submit" name="action" value="approve"`)
  })

  it("lets Deny submit with empty fields while Approve requires both", () => {
    const html = renderConsentPage(baseParams)

    // Both fields are required, so the browser blocks a submit button that does not
    // skip validation. A person must be able to deny without typing anything.
    expect({
      formTag: FORM_TAG_PATTERN.exec(html)?.[0],
      numberRequired: / required /.test(NUMBER_FIELD_PATTERN.exec(html)?.[2] ?? ""),
      tokenRequired: html.includes('name="token" placeholder="Paste it here" required'),
      denyButton: DENY_BUTTON_PATTERN.exec(html)?.[0],
      approveButton: APPROVE_BUTTON_PATTERN.exec(html)?.[0],
    }).toEqual({
      formTag: '<form method="POST" action="/oauth/decide" data-feedback-reset="departure">',
      numberRequired: true,
      tokenRequired: true,
      denyButton:
        '<button type="submit" name="action" value="deny" class="deny" data-pressed="Denying…" formnovalidate>',
      approveButton:
        '<button type="submit" name="action" value="approve" class="approve" data-pressed="Approving…">',
    })
  })
})

/** Matches a button's pressed text. */
const PRESSED_TEXT_PATTERN = /data-pressed="([^"]+)"/

/** Matches the form's feedback restoration policy. */
const FEEDBACK_RESET_PATTERN = /data-feedback-reset="([^"]+)"/

const createDecisionButton = ({
  html,
  pattern,
  value,
  text,
}: {
  html: string
  pattern: RegExp
  value: string
  text: string
}) => {
  const buttonHtml = pattern.exec(html)?.[0]

  if (!buttonHtml) throw new Error("Decision button missing")
  const attributes = new Map<string, string>()
  return Object.assign(new EventTarget(), {
    value,
    textContent: text,
    disabled: buttonHtml.includes(" disabled"),
    dataset: { pressed: PRESSED_TEXT_PATTERN.exec(buttonHtml)?.[1] },
    setAttribute: (name: string, attributeValue: string) => attributes.set(name, attributeValue),
    getAttribute: (name: string) => attributes.get(name) ?? null,
  })
}

/** Runs the page's script against a stand-in for its form and buttons. */
const loadPageScript = ({
  focused = true,
  visibility = "visible",
}: {
  focused?: boolean
  visibility?: "visible" | "hidden"
} = {}) => {
  const html = renderConsentPage(baseParams)
  const approve = createDecisionButton({
    html,
    pattern: APPROVE_BUTTON_PATTERN,
    value: "approve",
    text: "Approve",
  })
  const deny = createDecisionButton({
    html,
    pattern: DENY_BUTTON_PATTERN,
    value: "deny",
    text: "Deny",
  })
  const activity = { focused, visibility }
  const message = { textContent: "" }
  const harness = createFormScriptHarness({
    feedbackReset: FEEDBACK_RESET_PATTERN.exec(html)?.[1],
  })
  const { form, formClasses, pageWindow } = harness
  const addFormListener = vi.spyOn(form, "addEventListener")
  // What the script had set up each time it took the number field away.
  const numberFieldRemovals: Array<{ formClasses: string[]; listensForSubmit: boolean }> = []
  const numberField = {
    remove: () => {
      numberFieldRemovals.push({
        formClasses: [...formClasses],
        listensForSubmit: addFormListener.mock.calls.some(([eventType]) => eventType === "submit"),
      })
    },
  }
  const formParts = new Map<string, object>([['[role="status"]', message]])

  if (NUMBER_FIELD_PATTERN.test(html)) formParts.set(".number-field", numberField)
  Object.assign(form, {
    querySelectorAll: (selector: string) => (selector === ".actions button" ? [approve, deny] : []),
    querySelector: (selector: string) => formParts.get(selector) ?? null,
  })
  const pageDocument = Object.defineProperties(harness.pageDocument, {
    visibilityState: { get: () => activity.visibility },
    hasFocus: { value: () => activity.focused },
    querySelector: { value: (selector: string) => (selector === "form" ? form : null) },
  })
  const script = html.split("<script>")[1]?.split("</script>")[0] ?? ""
  runInNewContext(script, {
    document: pageDocument,
    window: pageWindow,
    setTimeout,
    clearTimeout,
  })

  /** Clicks a button and then submits the form, in a browser's order. */
  const press = (button: EventTarget): boolean => {
    button.dispatchEvent(new Event("click"))
    return harness.press(button)
  }

  /** Presses a key in the form, and says whether the browser goes on to act on it. */
  const pressKey = (keyEvent: { key: string; repeat: boolean }): boolean => {
    return form.dispatchEvent(Object.assign(new Event("keydown", { cancelable: true }), keyEvent))
  }

  const readPage = () => ({
    approveText: approve.textContent,
    denyText: deny.textContent,
    formClasses: [...formClasses],
  })

  const readReadiness = () => ({
    waiting: formClasses.has("waiting"),
    approveUnavailable: approve.getAttribute("aria-disabled"),
    denyUnavailable: deny.getAttribute("aria-disabled"),
    message: message.textContent,
  })
  return {
    approve,
    deny,
    activity,
    numberFieldRemovals,
    pageWindow,
    pageDocument,
    press,
    pressKey,
    readPage,
    readReadiness,
  }
}

const loadReadyPageScript = () => {
  const page = loadPageScript()
  vi.advanceTimersByTime(600)
  return page
}

/** Whether the first press after `loadWaitingPage` is sent when it comes `delayMs` later. Every
 *  call needs a page of its own, because a press during the wait starts the wait again. */
const isFirstPressSent = ({
  loadWaitingPage,
  delayMs,
  button = "approve",
}: {
  loadWaitingPage: () => ReturnType<typeof loadPageScript>
  delayMs: number
  button?: "approve" | "deny"
}): boolean => {
  const page = loadWaitingPage()
  vi.advanceTimersByTime(delayMs)
  return page.press(page[button])
}

const EARLY_PRESS_MESSAGE = "Check the app's name and address, wait, then press again."

describe("consent page interactions", () => {
  beforeEach(() => {
    vi.useFakeTimers()
  })
  afterEach(() => {
    vi.useRealTimers()
  })

  it.each([
    { label: "in view", initial: { focused: true, visibility: "visible" } },
    { label: "unfocused", initial: { focused: false, visibility: "visible" } },
    { label: "hidden", initial: { focused: true, visibility: "hidden" } },
  ] as const)(
    "takes the number field away from a page that opens $label, once it refuses early presses",
    ({ initial }) => {
      const page = loadPageScript(initial)

      expect(page.numberFieldRemovals).toEqual([
        { formClasses: ["waiting"], listensForSubmit: true },
      ])
    },
  )

  it.each([
    { button: "approve", approveText: "Approving…", denyText: "Deny" },
    { button: "deny", approveText: "Approve", denyText: "Denying…" },
  ] as const)("sends a press of $button and shows it", ({ button, approveText, denyText }) => {
    const page = loadReadyPageScript()

    const isSent = page.press(page[button])

    expect(isSent).toBe(true)
    expect(page.readPage()).toEqual({ approveText, denyText, formClasses: ["sent"] })
  })

  // A browser leaves a disabled button's `action` out of the form, and the
  // server refuses a form without one.
  it("never disables the pressed button", () => {
    const page = loadReadyPageScript()

    expect(page.press(page.approve)).toBe(true)

    expect({
      value: page.approve.value,
      textContent: page.approve.textContent,
      disabled: page.approve.disabled,
      dataset: page.approve.dataset,
      ariaDisabled: page.approve.getAttribute("aria-disabled"),
    }).toEqual({
      value: "approve",
      textContent: "Approving…",
      disabled: false,
      dataset: { pressed: "Approving…" },
      ariaDisabled: "false",
    })
  })

  it("ignores every press in the ten seconds after the first", () => {
    const page = loadReadyPageScript()
    const isFirstSent = page.press(page.approve)
    const pressesAtOnce = [page.press(page.approve), page.press(page.deny)]

    vi.advanceTimersByTime(9_999)
    const pressesAtTheEnd = [page.press(page.approve), page.press(page.deny)]

    expect({ isFirstSent, pressesAtOnce, pressesAtTheEnd }).toEqual({
      isFirstSent: true,
      pressesAtOnce: [false, false],
      pressesAtTheEnd: [false, false],
    })
    expect(page.readPage()).toEqual({
      approveText: "Approving…",
      denyText: "Deny",
      formClasses: ["sent"],
    })
  })

  it("turns the buttons back on after ten seconds, for a page that is still in view", () => {
    const page = loadReadyPageScript()
    page.press(page.approve)

    vi.advanceTimersByTime(10_000)

    expect(page.readPage()).toEqual({ approveText: "Approve", denyText: "Deny", formClasses: [] })
    expect(page.press(page.deny)).toBe(true)
    expect(page.readPage()).toEqual({
      approveText: "Approve",
      denyText: "Denying…",
      formClasses: ["sent"],
    })
  })

  it.each([
    { button: "approve", approveText: "Approving…", denyText: "Deny" },
    { button: "deny", approveText: "Approve", denyText: "Denying…" },
  ] as const)(
    "accepts $button once 600 milliseconds are over",
    ({ button, approveText, denyText }) => {
      const page = loadPageScript()
      vi.advanceTimersByTime(600)

      expect(page.readReadiness()).toEqual({
        waiting: false,
        approveUnavailable: "false",
        denyUnavailable: "false",
        message: "",
      })
      expect(page.press(page[button])).toBe(true)
      expect(page.readPage()).toEqual({ approveText, denyText, formClasses: ["sent"] })
    },
  )

  it.each([{ button: "approve" }, { button: "deny" }] as const)(
    "refuses $button after 599 milliseconds and says what to do",
    ({ button }) => {
      const page = loadPageScript()
      vi.advanceTimersByTime(599)

      expect(page.press(page[button])).toBe(false)
      expect(page.readPage()).toEqual({
        approveText: "Approve",
        denyText: "Deny",
        formClasses: ["waiting"],
      })
      expect(page.readReadiness()).toEqual({
        waiting: true,
        approveUnavailable: "true",
        denyUnavailable: "true",
        message: EARLY_PRESS_MESSAGE,
      })
    },
  )

  it("keeps the message until the next press", () => {
    const page = loadPageScript()
    page.press(page.approve)
    vi.advanceTimersByTime(600)
    const afterTheWait = page.readReadiness()

    page.press(page.approve)
    const afterTheNextPress = page.readReadiness()

    expect(afterTheWait).toEqual({
      waiting: false,
      approveUnavailable: "false",
      denyUnavailable: "false",
      message: EARLY_PRESS_MESSAGE,
    })
    expect(afterTheNextPress).toEqual({ ...afterTheWait, message: "" })
  })

  it("takes the message away when the page is left", () => {
    const page = loadPageScript()
    page.press(page.approve)

    expect(page.readReadiness().message).toBe(EARLY_PRESS_MESSAGE)
    page.activity.focused = false
    page.pageWindow.dispatchEvent(new Event("blur"))

    expect(page.readReadiness().message).toBe("")
  })

  it("starts the wait again, and says what to do, at every press that comes too early", () => {
    const page = loadPageScript()

    const presses = [0, 150, 250, 599, 599, 600].map((delayMs) => {
      vi.advanceTimersByTime(delayMs)
      const isSent = page.press(page.approve)
      return { isSent, message: page.readReadiness().message }
    })

    expect(presses).toEqual([
      { isSent: false, message: EARLY_PRESS_MESSAGE },
      { isSent: false, message: EARLY_PRESS_MESSAGE },
      { isSent: false, message: EARLY_PRESS_MESSAGE },
      { isSent: false, message: EARLY_PRESS_MESSAGE },
      { isSent: false, message: EARLY_PRESS_MESSAGE },
      { isSent: true, message: "" },
    ])
  })

  // On Approve, the browser submits no form while a required field is empty. The click alone
  // has to start the wait again, on either button.
  it.each([{ button: "approve" }, { button: "deny" }] as const)(
    "starts the wait again when a press on $button submits no form",
    ({ button }) => {
      const loadWaitingPage = () => {
        const page = loadPageScript()
        vi.advanceTimersByTime(400)
        page[button].dispatchEvent(new Event("click"))
        return page
      }

      expect(isFirstPressSent({ loadWaitingPage, delayMs: 599 })).toBe(false)
      expect(isFirstPressSent({ loadWaitingPage, delayMs: 600 })).toBe(true)
    },
  )

  it("takes only the first press of a held Enter, and every press of another key", () => {
    const page = loadReadyPageScript()

    expect({
      enter: page.pressKey({ key: "Enter", repeat: false }),
      enterRepeated: page.pressKey({ key: "Enter", repeat: true }),
      letterRepeated: page.pressKey({ key: "a", repeat: true }),
    }).toEqual({ enter: true, enterRepeated: false, letterRepeated: true })
  })

  it.each([
    {
      label: "unfocused",
      initial: { focused: false, visibility: "visible" },
      target: "pageWindow",
      event: "focus",
    },
    {
      label: "hidden",
      initial: { focused: true, visibility: "hidden" },
      target: "pageDocument",
      event: "visibilitychange",
    },
  ] as const)("does not count time while initially $label", ({ initial, target, event }) => {
    const loadWaitingPage = () => {
      const page = loadPageScript(initial)
      vi.advanceTimersByTime(5_000)

      expect(page.press(page.approve)).toBe(false)
      expect(page.readReadiness()).toEqual({
        waiting: true,
        approveUnavailable: "true",
        denyUnavailable: "true",
        message: "",
      })
      page.activity.focused = true
      page.activity.visibility = "visible"
      page[target].dispatchEvent(new Event(event))
      return page
    }

    expect(isFirstPressSent({ loadWaitingPage, delayMs: 599 })).toBe(false)
    expect(isFirstPressSent({ loadWaitingPage, delayMs: 600 })).toBe(true)
  })

  it.each([
    {
      label: "focus returns",
      inactive: { focused: false, visibility: "visible" },
      target: "pageWindow",
      leaveEvent: "blur",
      returnEvent: "focus",
    },
    {
      label: "visibility returns",
      inactive: { focused: true, visibility: "hidden" },
      target: "pageDocument",
      leaveEvent: "visibilitychange",
      returnEvent: "visibilitychange",
    },
    {
      label: "history shows the page again",
      inactive: { focused: true, visibility: "visible" },
      target: "pageWindow",
      leaveEvent: "pagehide",
      returnEvent: "pageshow",
    },
  ] as const)("starts a new wait when $label", ({ inactive, target, leaveEvent, returnEvent }) => {
    const loadWaitingPage = () => {
      const page = loadReadyPageScript()
      Object.assign(page.activity, inactive)
      page[target].dispatchEvent(new Event(leaveEvent))
      vi.advanceTimersByTime(5_000)

      expect(page.readReadiness()).toEqual({
        waiting: true,
        approveUnavailable: "true",
        denyUnavailable: "true",
        message: "",
      })
      page.activity.focused = true
      page.activity.visibility = "visible"
      page[target].dispatchEvent(new Event(returnEvent))
      return page
    }

    expect(isFirstPressSent({ loadWaitingPage, delayMs: 599, button: "deny" })).toBe(false)
    expect(isFirstPressSent({ loadWaitingPage, delayMs: 600, button: "deny" })).toBe(true)
  })

  it.each([
    {
      label: "focus returns",
      inactive: { focused: false, visibility: "visible" },
      target: "pageWindow",
      leaveEvent: "blur",
      returnEvent: "focus",
    },
    {
      label: "visibility returns",
      inactive: { focused: true, visibility: "hidden" },
      target: "pageDocument",
      leaveEvent: "visibilitychange",
      returnEvent: "visibilitychange",
    },
    {
      label: "history shows the page again",
      inactive: { focused: true, visibility: "visible" },
      target: "pageWindow",
      leaveEvent: "pagehide",
      returnEvent: "pageshow",
    },
  ] as const)(
    "replaces a pending wait when $label",
    ({ inactive, target, leaveEvent, returnEvent }) => {
      const loadWaitingPage = () => {
        const page = loadPageScript()
        vi.advanceTimersByTime(400)
        Object.assign(page.activity, inactive)
        page[target].dispatchEvent(new Event(leaveEvent))
        vi.advanceTimersByTime(100)
        page.activity.focused = true
        page.activity.visibility = "visible"
        page[target].dispatchEvent(new Event(returnEvent))
        return page
      }

      // The first wait would end 100 milliseconds after the return.
      expect(isFirstPressSent({ loadWaitingPage, delayMs: 100 })).toBe(false)
      expect(isFirstPressSent({ loadWaitingPage, delayMs: 599 })).toBe(false)
      expect(isFirstPressSent({ loadWaitingPage, delayMs: 600 })).toBe(true)
    },
  )

  it("restarts the wait for a later pageshow even when already ready", () => {
    const page = loadReadyPageScript()
    page.pageWindow.dispatchEvent(new Event("pageshow"))

    expect(page.press(page.approve)).toBe(false)
    vi.advanceTimersByTime(600)

    expect(page.press(page.approve)).toBe(true)
  })

  it("recovers when the expiry recheck sees an inactive page", () => {
    const loadWaitingPage = () => {
      const page = loadPageScript()
      page.activity.focused = false
      vi.advanceTimersByTime(600)
      page.activity.focused = true

      expect(page.press(page.approve)).toBe(false)
      expect(page.readReadiness().message).toBe(EARLY_PRESS_MESSAGE)
      return page
    }

    expect(isFirstPressSent({ loadWaitingPage, delayMs: 599 })).toBe(false)
    expect(isFirstPressSent({ loadWaitingPage, delayMs: 600 })).toBe(true)
  })

  it("loses readiness when a submit recheck sees an inactive page", () => {
    const page = loadReadyPageScript()
    page.activity.focused = false

    expect(page.press(page.approve)).toBe(false)
    expect(page.readReadiness()).toEqual({
      waiting: true,
      approveUnavailable: "true",
      denyUnavailable: "true",
      message: "",
    })
    page.activity.focused = true

    expect(page.press(page.approve)).toBe(false)
    vi.advanceTimersByTime(600)

    expect(page.press(page.approve)).toBe(true)
  })

  it("keeps pending feedback ahead of the appearance wait", () => {
    const page = loadReadyPageScript()
    expect(page.press(page.approve)).toBe(true)
    page.activity.focused = false
    page.pageWindow.dispatchEvent(new Event("blur"))
    page.activity.focused = true
    page.pageWindow.dispatchEvent(new Event("focus"))
    vi.advanceTimersByTime(150)

    expect(page.press(page.deny)).toBe(false)
    expect(page.readReadiness()).toEqual({
      waiting: true,
      approveUnavailable: "true",
      denyUnavailable: "true",
      message: "",
    })
    expect(page.readPage()).toEqual({
      approveText: "Approving…",
      denyText: "Deny",
      formClasses: ["sent", "waiting"],
    })
    vi.advanceTimersByTime(450)
    expect(page.press(page.deny)).toBe(false)
    vi.advanceTimersByTime(9_400)

    expect(page.press(page.deny)).toBe(true)
  })

  it("restores feedback on departure and waits again on return", () => {
    const loadWaitingPage = () => {
      const page = loadReadyPageScript()

      expect(page.press(page.approve)).toBe(true)
      page.pageWindow.dispatchEvent(new Event("pagehide"))

      expect(page.readPage()).toEqual({
        approveText: "Approve",
        denyText: "Deny",
        formClasses: ["waiting"],
      })
      page.pageWindow.dispatchEvent(new Event("pageshow"))
      return page
    }

    expect(isFirstPressSent({ loadWaitingPage, delayMs: 599, button: "deny" })).toBe(false)
    expect(isFirstPressSent({ loadWaitingPage, delayMs: 600, button: "deny" })).toBe(true)
  })
})

describe("access-denied page", () => {
  const HEADING_PATTERN = /<h1>([^<]*)<\/h1>/
  const PARAGRAPH_PATTERN = /<p>([^<]*)<\/p>/g

  it("tells the person what they did, that the window can close, and how to connect after all", () => {
    const html = renderAccessDeniedPage()

    expect({
      title: TITLE_PATTERN.exec(html)?.[1],
      heading: HEADING_PATTERN.exec(html)?.[1],
      paragraphs: [...html.matchAll(PARAGRAPH_PATTERN)].map((match) => match[1]),
      hasForm: html.includes("<form"),
      hasLink: html.includes("<a "),
    }).toEqual({
      title: "You denied access — Vault Cortex",
      heading: "You denied access",
      paragraphs: [
        "The app was not given access. You can close this window.",
        "To connect after all, start the sign-in again from the app.",
      ],
      hasForm: false,
      hasLink: false,
    })
  })
})
