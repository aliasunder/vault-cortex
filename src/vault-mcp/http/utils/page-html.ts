/** The HTML shared by the pages a person sees. Each page brings its own style and
 *  scripts. */

import { hash } from "node:crypto"

/** What a content policy lists to allow one inline script or style: the hash of its
 *  exact text (https://www.w3.org/TR/CSP3/#grammardef-hash-source). */
const inlineTextToHashSource = (text: string): string => {
  return `'sha256-${hash("sha256", text, "base64")}'`
}

/** The page's own content policy, a second layer behind the escaping. The browser runs
 *  the page's one script, applies its one style, and refuses every other script and style
 *  and every frame and image, so injected code can't read a typed token.
 *  - The policy is in the page, not in a response header, because its hashes come from
 *    the page's own text. With a header, every handler that sends a page would have to
 *    set it from that page's hashes. The browser also applies the header's policy
 *    (security-headers.ts).
 *  - The policy covers only what stands after it in the document, so its tag goes above
 *    the title and the style. */
const renderContentPolicy = ({ style, script }: { style: string; script: string }): string => {
  const directives = [
    "default-src 'none'",
    `script-src ${script ? inlineTextToHashSource(script) : "'none'"}`,
    `style-src ${inlineTextToHashSource(style)}`,
    // The setup page needs this to ask /healthz whether the server is ready, and the
    // dashboard at http://localhost to fetch its pages (storage-session-script.ts). Every
    // page can carry it, because the browser runs no script but the page's own.
    "connect-src 'self'",
  ]
  return `<meta http-equiv="Content-Security-Policy" content="${directives.join("; ")}">`
}

/** The document around a page.
 *  - `title`, `headerHtml` and `bodyHtml` go in as they are, so the caller escapes whatever
 *    came from a request.
 *  - `style` and `scripts` must be fixed text. The page's content policy allows whatever
 *    they hold, so a request's value in one of them would be allowed too.
 *  - `scripts` is browser code in the order it runs. All of it goes into one `<script>`,
 *    so each script must end with a semicolon or be a `{…}` block, and no two may declare
 *    the same top-level name.
 *  - The browser refuses a `<script>`, a `<style>`, a `style` attribute and a handler such
 *    as `onclick` in `headerHtml` and in `bodyHtml`. */
export const renderPageShell = ({
  title,
  style,
  headerHtml,
  bodyHtml,
  scripts,
}: {
  title: string
  style: string
  /** What stands above the page's card. */
  headerHtml?: string
  bodyHtml: string
  scripts: ReadonlyArray<string>
}): string => {
  const script = scripts.join("\n")
  const scriptTag = script ? `\n<script>${script}</script>` : ""
  return `<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="utf-8">
${renderContentPolicy({ style, script })}
<meta name="viewport" content="width=device-width,initial-scale=1">
<title>${title} — Vault Cortex</title>
<style>${style}</style>
</head>
<body>
${headerHtml ? `${headerHtml}\n` : ""}<main class="card">
${bodyHtml}
</main>${scriptTag}
</body>
</html>`
}

/** What the server tells a person above the rest of a page. */
export type PageMessage = { tone: "notice" | "error"; html: string }

/** Each page styles the two tones as classes of their names. */
export const renderMessage = (message: PageMessage | undefined): string => {
  if (!message) return ""
  return `<div class="${message.tone}" role="status">${message.html}</div>`
}

/** A masked field for a token or a password, with a button that shows what was typed.
 *  - The button works only on a page that passes SHOW_TOKEN_SCRIPT (form-scripts.ts) to
 *    renderPageShell. That script finds the field by its form name, so the field has to be
 *    in a form.
 *  - A screen reader needs a label for the field. Pass `id` when a `<label for>` points
 *    to the field, and `ariaLabel` when the page has no such label.
 *  - The consent page passes no `id`, so that no link can put the focus in its field.
 *  - The parameters go in as they are, so each page passes fixed text.
 *  - Each page styles its classes, `token-input` and `reveal`.
 *  - Each page also sets the placeholder's colour, because Chrome's own grey is hard to
 *    read on the dark field. The `opacity:1` beside it is for older Firefox versions, which
 *    fade every placeholder. */
export const renderTokenInput = ({
  name = "token",
  placeholder,
  ...labelSource
}: {
  /** A password is one that the browser offers to save and fill in. */
  name?: "token" | "password"
  placeholder?: string
} & ({ id: string } | { ariaLabel: string })): string => {
  const labelAttribute =
    "id" in labelSource ? `id="${labelSource.id}"` : `aria-label="${labelSource.ariaLabel}"`
  const placeholderAttribute = placeholder ? ` placeholder="${placeholder}"` : ""
  const autocomplete = name === "password" ? "current-password" : "off"
  return `<div class="token-input">
    <input type="password" ${labelAttribute} name="${name}"${placeholderAttribute} required autocomplete="${autocomplete}">
    <button type="button" class="reveal" data-shows="${name}" aria-label="Show or hide ${name}">Show</button>
  </div>`
}
