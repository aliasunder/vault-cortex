/** The HTML shared by the pages that MCP_AUTH_TOKEN opens. */

import { escapeHtml } from "../../../utils/escape-html.js"
import { FORGET_FORM_SCRIPT } from "../../http/utils/form-scripts.js"
import { renderPageShell } from "../../http/utils/page-html.js"

/** - The text fields, the buttons and the lines that open a fold are at least 44px high,
 *    so a finger hits them.
 *  - "Sign out selected" gets its colour, and stays in view, once an app is ticked. Until
 *    then there is nothing to press it for. A browser without :has() always shows the
 *    colour and keeps the button in view.
 *  - The part of the help that a link leads to stands out, because "Don't know an app?" is
 *    too near the page's end to be scrolled to the top. */
const STYLE = `
  *{box-sizing:border-box;margin:0;padding:0}
  :root{color-scheme:dark}
  body{font-family:system-ui,-apple-system,sans-serif;background:#0f1117;color:#e4e4e7;display:flex;justify-content:center;align-items:flex-start;min-height:100vh;padding:1rem}
  .card{background:#1c1c22;border:1px solid #2e2e38;border-radius:12px;padding:1.5rem 1.25rem;max-width:520px;width:100%;overflow-wrap:anywhere}
  h1{font-size:1.25rem;margin-bottom:.75rem;color:#fafafa}
  h2{font-size:1rem;margin:1.75rem 0 .75rem;color:#fafafa}
  p,li{font-size:.95rem;line-height:1.5;color:#d4d4d8}
  p{margin-bottom:1rem}
  .muted{color:#a1a1aa;font-size:.875rem}
  code{font-family:ui-monospace,SFMono-Regular,Menlo,monospace;font-size:.875rem;color:#fafafa;overflow-wrap:anywhere}
  ol,ul.plain{padding-left:1.25rem;margin-bottom:1rem}
  ol>li{margin-bottom:1.25rem}
  ol.short>li{margin-bottom:.6rem}
  ul.plain li{margin:.25rem 0}
  .label{display:block;font-size:.875rem;color:#d4d4d8;margin-bottom:.35rem}
  .field-label{margin:.75rem 0 -.15rem}
  .hint{font-size:.875rem;line-height:1.45;color:#a1a1aa;margin-top:.35rem}
  a{color:#a5b4fc}
  input[type=text],input[type=password]{width:100%;min-width:0;min-height:44px;padding:.6rem .75rem;background:#0f1117;border:1px solid #3f3f4a;border-radius:6px;color:#fafafa;font-size:1rem}
  input::placeholder{color:#a1a1aa;opacity:1}
  input:focus-visible,button:focus-visible,summary:focus-visible{outline:2px solid #818cf8;outline-offset:2px}
  .token-input{display:flex;gap:.5rem}
  .token-input input{font-family:ui-monospace,SFMono-Regular,Menlo,monospace}
  button{font:inherit;cursor:pointer;border-radius:6px}
  .primary{width:100%;min-height:44px;padding:.6rem 1rem;border:none;font-weight:500;background:#6366f1;color:#fff;margin-top:.75rem}
  .primary:hover{background:#4f46e5}
  .secondary,.reveal{flex:0 0 auto;min-height:44px;padding:0 .9rem;background:#27272a;border:1px solid #3f3f4a;color:#e4e4e7;font-size:.875rem}
  .secondary:hover,.reveal:hover{background:#2e2e38}
  .sign-out:not(:has(:checked)) .primary{background:#27272a;color:#a1a1aa;box-shadow:inset 0 0 0 1px #3f3f4a}
  .sent button{opacity:.6;cursor:default}
  .apps{list-style:none}
  .app{display:flex;gap:.85rem;padding:.8rem 0;border-top:1px solid #2e2e38;cursor:pointer}
  .app input{flex:0 0 auto;width:1.35rem;height:1.35rem;margin-top:.1rem;accent-color:#6366f1}
  .app-text{flex:1;min-width:0}
  .app-name{display:block;font-size:1rem;font-weight:500;color:#fafafa;white-space:nowrap;overflow:hidden;text-overflow:ellipsis}
  .app-detail{display:block;font-size:.875rem;line-height:1.45;color:#a1a1aa}
  .bar{position:sticky;bottom:0;background:#1c1c22;border-top:1px solid #2e2e38;padding-bottom:.75rem;margin-bottom:1rem}
  .sign-out:not(:has(:checked)) .bar{position:static}
  .notice,.error{padding:.6rem .75rem;border-radius:6px;font-size:.95rem;line-height:1.45;margin-bottom:1rem}
  .notice{background:#14352a;border:1px solid #1f6b4f;color:#a7f3d0}
  .error{background:#7f1d1d;border:1px solid #991b1b;color:#fecaca}
  .copy{display:flex;gap:.5rem;align-items:flex-start;margin-top:.5rem}
  .copy code{flex:1;min-width:0;padding:.6rem .75rem;background:#0f1117;border:1px solid #3f3f4a;border-radius:6px;user-select:all;-webkit-user-select:all}
  .copy code[data-typed-next]::after{content:attr(data-typed-next);color:#a1a1aa;font-style:italic}
  [hidden]{display:none}
  details{border-top:1px solid #2e2e38}
  summary{cursor:pointer;padding:.7rem 0;color:#a5b4fc;font-size:.95rem;line-height:1.5}
  details:target>summary{color:#fafafa;font-weight:600}
  details .copy+.hint{margin-bottom:1rem}
  details form{margin-bottom:1.25rem}
  .folds{border-bottom:1px solid #2e2e38}
  .button-fold{border-top:none;margin-bottom:1rem}
  .button-fold>summary{display:block;min-height:44px;padding:.6rem 1rem;text-align:center;font-weight:500;background:#27272a;border:1px solid #52525b;border-radius:6px;color:#fafafa}
  .button-fold>summary::-webkit-details-marker{display:none}
  .button-fold>summary::before{content:"+ "}
  .button-fold[open]>summary::before{content:"− "}
  .button-fold[open]>summary{margin-bottom:1rem}
`

/** Every page gets FORGET_FORM_SCRIPT, because a reload that sent the last form again
 *  would open the page with a token typed earlier, or carry out the last action twice. */
export const renderOwnerPageShell = ({
  title,
  bodyHtml,
  scripts,
}: {
  title: string
  bodyHtml: string
  /** Browser code, in the order it runs. */
  scripts: ReadonlyArray<string>
}): string => {
  return renderPageShell({
    title,
    style: STYLE,
    bodyHtml,
    scripts: [FORGET_FORM_SCRIPT, ...scripts],
  })
}

/** What the server tells the owner above the page. */
export type PageMessage = { tone: "notice" | "error"; html: string }

export const renderMessage = (message: PageMessage | undefined): string => {
  if (!message) return ""
  return `<div class="${message.tone}" role="status">${message.html}</div>`
}

/** What every form on the open page sends back beside its own fields. */
export const renderPageIdField = (pageId: string): string => {
  return `<input type="hidden" name="page_id" value="${escapeHtml(pageId)}">`
}
