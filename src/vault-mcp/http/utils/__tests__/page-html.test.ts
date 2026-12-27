import { createHash } from "node:crypto"
import { Script } from "node:vm"
import { describe, expect, it } from "vitest"
import { SHOW_TOKEN_SCRIPT } from "../form-scripts.js"
import { renderPageShell, renderTokenInput } from "../page-html.js"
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

/** The policy that allows every script and style the page holds. */
const policyFor = (html: string): string => {
  const [scriptSources, styleSources] = (["script", "style"] as const).map((kind) => {
    return readCodeBlocks(html, kind).map(toHashSource).join(" ") || "'none'"
  })
  return `default-src 'none'; script-src ${scriptSources}; style-src ${styleSources}; connect-src 'self'`
}

/** Matches a tag that carries code of its own in an attribute: a handler such as
 *  `onclick`, or a `style`. No policy with hashes allows either. */
const TAG_WITH_CODE_PATTERN = /<[^>]*\s(?:on[a-z]+|style)\s*=[^>]*>/gi

describe("every page", () => {
  it.each(EVERY_PAGE)("allows exactly the script and the style it holds: $label", ({ html }) => {
    expect(readPolicy(html)).toBe(policyFor(html))
  })

  it.each(EVERY_PAGE)("has no code in a tag's attributes: $label", ({ html }) => {
    const htmlOutsideCode = html.replace(CODE_BLOCK_PATTERN, "")

    expect(htmlOutsideCode.match(TAG_WITH_CODE_PATTERN)).toBeNull()
  })

  // All of a page's scripts are in one tag, so a syntax error in one would stop them all.
  it.each(EVERY_PAGE)("has a script without a syntax error: $label", ({ html }) => {
    const [script = ""] = readCodeBlocks(html, "script")

    // The constructor parses the script and throws on a syntax error.
    expect(new Script(script)).toBeInstanceOf(Script)
  })

  it.each(EVERY_PAGE)("brings the Show button's script when it has the button: $label", (page) => {
    const [script = ""] = readCodeBlocks(page.html, "script")

    expect(script.includes(SHOW_TOKEN_SCRIPT)).toBe(page.html.includes('class="reveal"'))
  })

  // The policy allows whatever a page's script and style hold, so a value written into
  // one of them would be allowed with it.
  it.each(PAGES_WITH_VALUES)("keeps its values out of its script and style: $label", (page) => {
    const [plainHtml, hostileHtml] = [
      page.render("a value"),
      page.render(`"'</style></script><script>run()</script>`),
    ]

    expect(hostileHtml).not.toBe(plainHtml)
    expect(readPolicy(hostileHtml)).toBe(readPolicy(plainHtml))
    expect(readPolicy(hostileHtml)).toBe(policyFor(hostileHtml))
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
      '<button type="button" class="reveal" aria-label="Show or hide token">Show</button>',
    )
  })
})
