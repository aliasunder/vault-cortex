import { createHash } from "node:crypto"
import { describe, expect, it } from "vitest"
import { SHOW_TOKEN_SCRIPT } from "../form-scripts.js"
import { renderMessage, renderPageShell, renderTokenInput } from "../page-html.js"
import { EVERY_PAGE, PAGES_WITH_VALUES } from "./helpers/every-page.js"

const toHashSource = (text: string): string => {
  return `'sha256-${createHash("sha256").update(text).digest("base64")}'`
}

describe("page document", () => {
  it("holds the title, the style, the body and the scripts, with the policy before them all", () => {
    const html = renderPageShell({
      title: "Page title",
      style: "p{margin:0}",
      bodyHtml: "<p>Page body</p>",
      scripts: ["first();", "second();"],
    })

    expect(html).toBe(`<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta http-equiv="Content-Security-Policy" content="default-src 'none'; script-src ${toHashSource("first();\nsecond();")}; style-src ${toHashSource("p{margin:0}")}; connect-src 'self'">
<meta name="viewport" content="width=device-width,initial-scale=1">
<title>Page title — Vault Cortex</title>
<style>p{margin:0}</style>
</head>
<body>
<main class="card">
<p>Page body</p>
</main>
<script>first();
second();</script>
</body>
</html>`)
  })

  it("puts a header above the card", () => {
    const html = renderPageShell({
      title: "Page title",
      style: "",
      headerHtml: "<header>Page header</header>",
      bodyHtml: "<p>Page body</p>",
      scripts: [],
    })

    expect(html).toContain(`<body>
<header>Page header</header>
<main class="card">
<p>Page body</p>
</main>
</body>`)
  })

  it("allows no script on a page that has none", () => {
    const html = renderPageShell({
      title: "Page title",
      style: "p{margin:0}",
      bodyHtml: "<p>Page body</p>",
      scripts: [],
    })

    expect(html).toBe(`<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta http-equiv="Content-Security-Policy" content="default-src 'none'; script-src 'none'; style-src ${toHashSource("p{margin:0}")}; connect-src 'self'">
<meta name="viewport" content="width=device-width,initial-scale=1">
<title>Page title — Vault Cortex</title>
<style>p{margin:0}</style>
</head>
<body>
<main class="card">
<p>Page body</p>
</main>
</body>
</html>`)
  })
})

/** Matches the page's content policy, capturing its text. */
const POLICY_PATTERN = /<meta http-equiv="Content-Security-Policy" content="([^"]*)">/

const readPolicy = (html: string): string | undefined => POLICY_PATTERN.exec(html)?.[1]

/** Matches a script or a style with its tags, capturing the kind and the text. */
const CODE_BLOCK_PATTERN = /<(script|style)\b[^>]*>(.*?)<\/\1>/gs

const readCodeBlocks = (html: string, kind: "script" | "style"): string[] => {
  return [...html.matchAll(CODE_BLOCK_PATTERN)]
    .filter(([, blockKind]) => blockKind === kind)
    .map(([, , text = ""]) => text)
}

const readHashSources = (html: string, kind: "script" | "style"): string => {
  return readCodeBlocks(html, kind).map(toHashSource).join(" ") || "'none'"
}

/** The policy that allows every script and style the page holds. */
const htmlToExpectedPolicy = (html: string): string => {
  return `default-src 'none'; script-src ${readHashSources(html, "script")}; style-src ${readHashSources(html, "style")}; connect-src 'self'`
}

/** Matches a tag that carries code of its own in an attribute: a handler such as
 *  `onclick`, or a `style`. The page's policy refuses both. */
const TAG_WITH_CODE_PATTERN = /<[^>]*\s(?:on[a-z]+|style)\s*=[^>]*>/gi

/** Matches what the policy's `default-src 'none'` refuses: a tag that loads a file, and a
 *  file named in a style. */
const LOADED_FILE_PATTERN =
  /<(?:audio|embed|iframe|img|link|object|source|track|video)\b[^>]*>|\burl\(|@import\b/g

/** Matches the tag of a button that sends a form. */
const SUBMIT_BUTTON_PATTERN = /<button type="submit"[^>]*>/g

const PAGES_WITH_A_FORM = EVERY_PAGE.filter(({ html }) => html.includes('<button type="submit"'))

const PAGES_WITH_A_PLACEHOLDER = EVERY_PAGE.filter(({ html }) => html.includes(' placeholder="'))

/** Matches the style rule for a field's placeholder, capturing its colour and opacity. */
const PLACEHOLDER_RULE_PATTERN = /input::placeholder\{color:([^;]+);opacity:([^;}]+)/

describe("every page", () => {
  it.each(EVERY_PAGE)("allows exactly the script and the style it holds: $label", ({ html }) => {
    expect(readPolicy(html)).toBe(htmlToExpectedPolicy(html))
  })

  it.each(EVERY_PAGE)("has no code in a tag's attributes: $label", ({ html }) => {
    // A line break in place of each block keeps the text around it apart.
    const htmlOutsideCode = html.replace(CODE_BLOCK_PATTERN, "\n")

    expect(htmlOutsideCode.match(TAG_WITH_CODE_PATTERN)).toBeNull()
  })

  it.each(EVERY_PAGE)("loads no image, frame, font or other file: $label", ({ html }) => {
    expect(html.match(LOADED_FILE_PATTERN)).toBeNull()
  })

  it.each(EVERY_PAGE.filter(({ html }) => html.includes('class="reveal"')))(
    "brings the Show button's script with the button: $label",
    ({ html }) => {
      const [script = ""] = readCodeBlocks(html, "script")

      expect(script).toContain(SHOW_TOKEN_SCRIPT)
    },
  )

  // renderPressedButtonScript puts that text on the button, and "undefined" without it.
  it.each(PAGES_WITH_A_FORM)("has a text for each pressed button: $label", ({ html }) => {
    const buttons = html.match(SUBMIT_BUTTON_PATTERN) ?? []

    expect(buttons.filter((button) => !/ data-pressed="[^"]+"/.test(button))).toEqual([])
  })

  // Chrome's own placeholder grey is hard to read on the dark field.
  it.each(PAGES_WITH_A_PLACEHOLDER)("shows a placeholder in a readable grey: $label", (page) => {
    const [, color, opacity] = PLACEHOLDER_RULE_PATTERN.exec(page.html) ?? []

    expect({ color, opacity }).toEqual({ color: "#a1a1aa", opacity: "1" })
  })

  // The policy allows whatever a page's script and style hold, so a value written into
  // one of them would be allowed with it.
  it.each(PAGES_WITH_VALUES)("lets no value add or change a script or a style: $label", (page) => {
    const [plainHtml, hostileHtml] = [
      page.render("a value"),
      page.render(`"'</style></script><script>run()</script>`),
    ]

    expect(hostileHtml).not.toBe(plainHtml)
    expect(readPolicy(hostileHtml)).toBe(readPolicy(plainHtml))
    expect(readPolicy(hostileHtml)).toBe(htmlToExpectedPolicy(hostileHtml))
  })
})

describe("token field", () => {
  /** Matches the field's whole tag. */
  const FIELD_PATTERN = /<input[^>]*>/

  /** Matches the whole button beside the field. */
  const BUTTON_PATTERN = /<button[^>]*>[^<]*<\/button>/

  it("is masked, and has either a name a screen reader reads or an id for the page's label", () => {
    const fields = [
      renderTokenInput({ placeholder: "Paste it here", ariaLabel: "Your token" }),
      renderTokenInput({ placeholder: "Your token", id: "token" }),
    ].map((html) => FIELD_PATTERN.exec(html)?.[0])

    expect(fields).toEqual([
      '<input type="password" aria-label="Your token" name="token" placeholder="Paste it here" required autocomplete="off">',
      '<input type="password" id="token" name="token" placeholder="Your token" required autocomplete="off">',
    ])
  })

  it("has a button beside it that reads Show and does not submit the form", () => {
    const html = renderTokenInput({ placeholder: "Your token", id: "token" })

    // A button with no type submits its form.
    expect(BUTTON_PATTERN.exec(html)?.[0]).toBe(
      '<button type="button" class="reveal" data-shows="token" aria-label="Show or hide token">Show</button>',
    )
  })

  it("is one that a password manager saves and fills in, when it is for a password", () => {
    const html = renderTokenInput({ name: "password", id: "password" })

    expect([FIELD_PATTERN.exec(html)?.[0], BUTTON_PATTERN.exec(html)?.[0]]).toEqual([
      '<input type="password" id="password" name="password" required autocomplete="current-password">',
      '<button type="button" class="reveal" data-shows="password" aria-label="Show or hide password">Show</button>',
    ])
  })
})

describe("message above a page", () => {
  it("has the class of its tone, and a role that a screen reader announces", () => {
    expect([
      renderMessage({ tone: "notice", html: "It is <b>done</b>." }),
      renderMessage({ tone: "error", html: "It failed." }),
      renderMessage(undefined),
    ]).toEqual([
      '<div class="notice" role="status">It is <b>done</b>.</div>',
      '<div class="error" role="status">It failed.</div>',
      "",
    ])
  })
})
