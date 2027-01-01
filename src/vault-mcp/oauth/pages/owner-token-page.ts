/** HTML for an owner page's address before MCP_AUTH_TOKEN opens the page: the token
 *  field, and what stands in its place when the server could not take the token. */

import { escapeHtml } from "../../../utils/escape-html.js"
import { renderPressedButtonScript, SHOW_TOKEN_SCRIPT } from "../../http/utils/form-scripts.js"
import { renderTokenInput } from "../../http/utils/page-html.js"
import { renderMessage, renderOwnerPageShell } from "../utils/owner-page-html.js"

/** Where an owner page is and what it is called. All of it is fixed text. */
export type OwnerPageIdentity = {
  /** Where the page is, and where every form on it posts to. */
  path: string
  /** The page's heading, and the name on the browser tab. */
  title: string
  /** What a person can do on the page, in a sentence above the token field. */
  purpose: string
}

/** Browser code that moves the visitor to the server's own address when they came to
 *  another one over plain http. The server refuses the form there, but only after the
 *  token has crossed the network unencrypted. Browsers treat this computer's own
 *  address as secure, so an SSH tunnel to localhost still works. */
const OWN_ADDRESS_SCRIPT = `
  const { pageAddress } = document.querySelector('form').dataset;
  if (!isSecureContext && location.origin !== new URL(pageAddress).origin) {
    location.replace(pageAddress);
  }
`

/** The page before MCP_AUTH_TOKEN opens it. It says nothing about the installation.
 *  Its form sends no page ID (renderPageIdField), which is how the server tells it from
 *  an open page's forms. */
export const renderOwnerTokenPage = ({
  path,
  title,
  purpose,
  pageAddress,
  error,
}: OwnerPageIdentity & {
  /** This page at PUBLIC_URL. */
  pageAddress: string
  error?: string | undefined
}): string => {
  return renderOwnerPageShell({
    title,
    bodyHtml: `<h1>${title}</h1>
${renderMessage(error ? { tone: "error", html: escapeHtml(error) } : undefined)}
<p>${purpose}</p>
<form method="POST" action="${path}" data-page-address="${escapeHtml(pageAddress)}">
  <label class="label" for="token">MCP token</label>
  ${renderTokenInput({ placeholder: "MCP_AUTH_TOKEN", id: "token" })}
  <div class="hint">The <code>MCP_AUTH_TOKEN</code> value from your <code>.env</code> file or your host's settings.</div>
  <button type="submit" class="primary" data-pressed="Opening…">Open</button>
</form>`,
    scripts: [OWN_ADDRESS_SCRIPT, renderPressedButtonScript(), SHOW_TOKEN_SCRIPT],
  })
}

/** Shown in place of the token field when a local server is opened under another
 *  host name. The server would refuse a form sent from there. */
export const renderWrongAddressPage = ({
  title,
  pageAddress,
}: {
  title: string
  pageAddress: string
}): string => {
  const safeAddress = escapeHtml(pageAddress)
  return renderOwnerPageShell({
    title,
    bodyHtml: `<h1>Open this page at its own address</h1>
<p>This server answers this page only at <a href="${safeAddress}">${safeAddress}</a>, on the computer it runs on.</p>`,
    scripts: [],
  })
}
