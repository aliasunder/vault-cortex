/** The document around every page of the dashboard: its style, its scripts and the header. */

import { escapeHtml } from "../../../utils/escape-html.js"
import {
  FORGET_FORM_SCRIPT,
  renderPressedButtonScript,
  SHOW_TOKEN_SCRIPT,
} from "../../http/utils/form-scripts.js"
import { renderPageShell } from "../../http/utils/page-html.js"
import type { DashboardSection } from "../dashboard-section.js"

/** - The look of the frame and of what any section can show: text, forms, values to copy,
 *    folds. What only one section shows is in that section's own style.
 *  - The text fields, the buttons, the links of the header and the lines that open a fold
 *    are at least 44px high, so a finger hits them.
 *  - A fold that a link leads to stands out, because one near the page's end can't be
 *    scrolled to the top. */
const STYLE = `
  *{box-sizing:border-box;margin:0;padding:0}
  :root{color-scheme:dark}
  body{font-family:system-ui,-apple-system,sans-serif;background:#0f1117;color:#e4e4e7;display:flex;flex-direction:column;align-items:center;gap:1rem;min-height:100vh;padding:1rem}
  .frame,.card{max-width:520px;width:100%;overflow-wrap:anywhere}
  .frame-top{display:flex;justify-content:space-between;align-items:center;gap:1rem}
  .frame-title{font-weight:600;color:#fafafa}
  .frame nav{display:flex;flex-wrap:wrap;gap:0 1.25rem;border-bottom:1px solid #2e2e38}
  .frame-top a,.frame nav a{display:flex;align-items:center;min-height:44px;flex:0 0 auto}
  .frame nav a[aria-current]{color:#fafafa;font-weight:600;text-decoration:none;box-shadow:inset 0 -2px #818cf8}
  .card{background:#1c1c22;border:1px solid #2e2e38;border-radius:12px;padding:1.5rem 1.25rem}
  h1{font-size:1.25rem;margin-bottom:.75rem;color:#fafafa}
  h2{font-size:1rem;margin:1.75rem 0 .75rem;color:#fafafa}
  p,li{font-size:.95rem;line-height:1.5;color:#d4d4d8}
  p{margin-bottom:1rem}
  .frame .hint{margin-bottom:0}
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
  input[type=checkbox]{flex:0 0 auto;width:1.35rem;height:1.35rem;accent-color:#6366f1}
  a:focus-visible,input:focus-visible,button:focus-visible,summary:focus-visible{outline:2px solid #818cf8;outline-offset:2px}
  .token-input{display:flex;gap:.5rem}
  .token-input input{font-family:ui-monospace,SFMono-Regular,Menlo,monospace}
  .check{display:flex;align-items:center;gap:.6rem;min-height:44px;margin-top:.75rem;cursor:pointer}
  button{font:inherit;cursor:pointer;border-radius:6px}
  .primary{width:100%;min-height:44px;padding:.6rem 1rem;border:none;font-weight:500;background:#6366f1;color:#fff;margin-top:.75rem}
  .primary:hover{background:#4f46e5}
  .secondary,.reveal{flex:0 0 auto;min-height:44px;padding:0 .9rem;background:#27272a;border:1px solid #3f3f4a;color:#e4e4e7;font-size:.875rem}
  .secondary:hover,.reveal:hover{background:#2e2e38}
  .wide{width:100%;margin-top:.75rem}
  a.big-link{display:flex;align-items:center;min-height:44px}
  .sent button{opacity:.6;cursor:default}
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

/** Browser code that asks the server again for a page the browser brings back from its
 *  memory, so that Back after signing out shows nothing. */
const ASK_AGAIN_SCRIPT = `
  window.addEventListener('pageshow', (event) => {
    if (event.persisted) location.reload();
  });
`

/** Browser code that moves a visitor to the server's own address when they came to another
 *  one over plain http. The server refuses the sign-in there, but only after the password
 *  has crossed the network unencrypted. Browsers treat this computer's own address as
 *  secure, so a page opened there through an SSH tunnel stays there. Chromium and Firefox
 *  can sign in on it. Safari refuses the Secure cookie (cookie-session-script.ts). */
const OWN_ADDRESS_SCRIPT = `
  const signInForm = document.querySelector('form[data-server-origin]');
  if (signInForm && !isSecureContext && location.origin !== signInForm.dataset.serverOrigin) {
    location.replace(signInForm.dataset.serverOrigin + location.pathname + location.search);
  }
`

/** The one style and the one list of scripts that every page of a dashboard carries. */
export type PageCode = { style: string; scripts: ReadonlyArray<string> }

/** - Every page carries the code of all sections. On http://localhost each answer is written
 *    into the tab (storage-session-script.ts), where the content policy of every page before
 *    it still holds, so a page with other code than they have would run none of it.
 *  - A section that is off is in there too. The sign-in page would otherwise tell a visitor
 *    which ones are on.
 *  - Each script is in a block of its own, because a second declaration of a name in one
 *    tab stops the script. */
export const collectPageCode = ({
  sections,
  sessionScripts,
}: {
  sections: ReadonlyArray<DashboardSection>
  /** Browser code that sends the session (session-transport.ts). It goes last, because it
   *  has to hear of a press after the script that stops a second one. The order of the
   *  other scripts doesn't matter. */
  sessionScripts: ReadonlyArray<string>
}): PageCode => {
  const scripts = [
    FORGET_FORM_SCRIPT,
    ASK_AGAIN_SCRIPT,
    OWN_ADDRESS_SCRIPT,
    SHOW_TOKEN_SCRIPT,
    ...sections.flatMap((section) => section.scripts),
    renderPressedButtonScript(),
    ...sessionScripts,
  ]
  return {
    style: [STYLE, ...sections.map((section) => section.style)].join(""),
    scripts: scripts.map((script) => `{${script}}`),
  }
}

/** What the header of a signed-in owner's page shows. The paths are the server's own fixed
 *  text, so they go in as they are. */
export type DashboardHeader = {
  signOutPath: string
  links: ReadonlyArray<{ name: string; path: string; isOpen: boolean }>
  /** Where the page is now, when it was opened at an address from before the dashboard. */
  movedTo?: string | undefined
}

const renderHeader = ({ signOutPath, links, movedTo }: DashboardHeader): string => {
  const linksHtml = links.map(({ name, path, isOpen }) => {
    return `<a href="${path}"${isOpen ? ` aria-current="page"` : ""}>${escapeHtml(name)}</a>`
  })
  // One section needs no way to another.
  const navigation = links.length > 1 ? `\n<nav>${linksHtml.join("")}</nav>` : ""
  const movedNote = movedTo
    ? `\n<p class="hint">This page is part of the dashboard now. This address works until the next major release.</p>
<a href="${movedTo}" class="big-link">Open it at ${movedTo}</a>`
    : ""
  return `<header class="frame">
<div class="frame-top"><span class="frame-title">Vault Cortex dashboard</span><a href="${signOutPath}">Sign out</a></div>${navigation}${movedNote}
</header>`
}

/** A whole page of the dashboard. It has a header only for somebody who is signed in. */
export const renderDashboardShell = ({
  title,
  header,
  bodyHtml,
  pageCode,
}: {
  title: string
  header?: DashboardHeader
  bodyHtml: string
  pageCode: PageCode
}): string => {
  return renderPageShell({
    title,
    ...(header ? { headerHtml: renderHeader(header) } : {}),
    bodyHtml,
    ...pageCode,
  })
}
