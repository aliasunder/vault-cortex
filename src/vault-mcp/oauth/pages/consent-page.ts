/** Minimal HTML consent page for OAuth authorization flow, and the page a
 *  denied sign-in ends on. */

import { escapeHtml } from "../../../utils/escape-html.js"
import { isLoopbackHostname } from "../../../utils/is-loopback-hostname.js"

type ConsentPageParams = {
  /** The app's name as the app gave it. The page shows the ID instead when the
   *  name is missing or has no visible character. */
  clientName: string | undefined
  clientId: string
  /** The host of the app's metadata document, or undefined for an app that
   *  registered, whose publisher the server does not know. */
  publishedBy: string | undefined
  redirectUri: string
  requestId: string
  error?: string
}

// A new sign-in always gets the vault scope, and no tool checks a scope, so
// approval grants whatever the tools allow.
const GRANT_DESCRIPTION = "Everything this server's tools can do in your vault"

/** Matches a run of spaces, line breaks and characters that show nothing
 *  (zero-width, text direction, blank letters, the blank Braille pattern, the
 *  placeholder for an embedded object). */
const SPACE_OR_INVISIBLE_RUN = /[\p{Z}\p{Cc}\p{Cf}\p{Default_Ignorable_Code_Point}\u2800\uFFFC]+/gu

/** An app's name with single spaces and no invisible character, which could make
 *  it read as another app's name. The page's `app-name` style then keeps it on
 *  one line, because a name that wraps could look like other rows of the page. */
const clientNameToDisplayName = (clientName: string): string => {
  return clientName.replace(SPACE_OR_INVISIBLE_RUN, " ").trim()
}

/** Where Approve sends access, as the page shows it:
 *  - an address with a host: its scheme and host, port included. The scheme
 *    always shows, so an app link never reads as a website.
 *  - an address with no host, such as the app link `claude.ai:callback`: the
 *    whole address as the browser gets it. Blank and invisible characters in
 *    it are then codes such as `%C2%A0`, so no long gap can part the scheme
 *    from text that reads as a website.
 *  /authorize accepts only addresses URL.parse can read; one it cannot would
 *  also show as written. */
const redirectUriToDestination = (redirectUri: string): string => {
  const redirectUrl = URL.parse(redirectUri)

  if (!redirectUrl) return redirectUri
  if (!redirectUrl.host) return redirectUrl.href
  // Not URL.origin, which is "null" for an app scheme such as claude://.
  return `${redirectUrl.protocol}//${redirectUrl.host}`
}

/** The extra row and line for an app with a metadata document.
 *  - The host is where the document was downloaded from, so an app cannot claim
 *    another one's, as it can with its name.
 *  - Any program on a computer can receive access sent to that same computer, so
 *    for such an address the host does not prove which program asked.
 *  - An app that registered gets neither part, because its page names no
 *    publisher. */
const renderDocumentAppParts = ({
  publishedBy,
  redirectUri,
}: {
  publishedBy: string | undefined
  redirectUri: string
}): { publisherRow: string; loopbackNote: string } => {
  if (!publishedBy) return { publisherRow: "", loopbackNote: "" }
  const sendsToThisComputer = isLoopbackHostname(URL.parse(redirectUri)?.hostname ?? "")
  return {
    publisherRow: `
  <div class="field">
    <div class="label">Published by</div>
    <div class="value">${escapeHtml(publishedBy)}</div>
  </div>`,
    loopbackNote: sendsToThisComputer
      ? `
    <div class="note">An app on the computer you're using. Approve only if you started this sign-in there.</div>`
      : "",
  }
}

/** How long a press keeps the buttons off. The app's own page normally replaces
 *  this one sooner. When it doesn't, because the person stopped the loading or an
 *  app link opened the app outside the browser, the buttons work again. */
const PRESSED_STATE_MS = 10_000

/** Shows that a press registered, and stops a second press from sending a request
 *  the server has already answered.
 *  - The buttons are dimmed, not disabled, because a browser leaves a disabled
 *    button's `action` value out of the form.
 *  - The browser raises `submit` for Approve only once the token field is filled
 *    in, so pressing it with an empty field changes nothing.
 *  - Without this script the form still works. */
const PRESSED_BUTTON_SCRIPT = `
  (function () {
    var form = document.querySelector('form');
    var isSent = false;
    form.addEventListener('submit', function (event) {
      if (isSent) {
        event.preventDefault();
        return;
      }
      var button = event.submitter;
      var label = button.textContent;
      button.textContent = button.value === 'approve' ? 'Approving…' : 'Denying…';
      form.classList.add('sent');
      isSent = true;
      setTimeout(function () {
        button.textContent = label;
        form.classList.remove('sent');
        isSent = false;
      }, ${PRESSED_STATE_MS});
    });
  })();
`

export const renderConsentPage = ({
  clientName,
  clientId,
  publishedBy,
  redirectUri,
  requestId,
  error,
}: ConsentPageParams): string => {
  const { publisherRow, loopbackNote } = renderDocumentAppParts({ publishedBy, redirectUri })
  const displayName = clientNameToDisplayName(clientName ?? "") || clientId
  return `<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<title>Authorize — Vault Cortex</title>
<style>
  *{box-sizing:border-box;margin:0;padding:0}
  body{font-family:system-ui,-apple-system,sans-serif;background:#0f1117;color:#e4e4e7;display:flex;justify-content:center;align-items:center;min-height:100vh;padding:1rem}
  .card{background:#1c1c22;border:1px solid #2e2e38;border-radius:12px;padding:2rem;max-width:420px;width:100%}
  h1{font-size:1.25rem;margin-bottom:1.5rem;color:#fafafa}
  .field{margin-bottom:1rem}
  .label{font-size:.75rem;color:#a1a1aa;text-transform:uppercase;letter-spacing:.05em;margin-bottom:.25rem}
  .value{font-size:.9rem;color:#e4e4e7;overflow-wrap:anywhere}
  .app-name .value{white-space:nowrap;overflow:hidden;text-overflow:ellipsis}
  .note{font-size:.85rem;color:#a1a1aa;line-height:1.4;margin-top:.25rem}
  .token-input{display:flex;gap:.5rem;margin-top:.25rem}
  .token-input input{flex:1;min-width:0;padding:.6rem .75rem;background:#0f1117;border:1px solid #2e2e38;border-radius:6px;color:#fafafa;font-size:.9rem;font-family:ui-monospace,SFMono-Regular,Menlo,monospace}
  .token-input input:focus{outline:none;border-color:#6366f1}
  .reveal{flex:0 0 auto;padding:0 .75rem;background:#27272a;border:1px solid #2e2e38;border-radius:6px;color:#a1a1aa;font-size:.8rem;cursor:pointer}
  .reveal:hover{background:#2e2e38;color:#e4e4e7}
  .actions{display:flex;gap:.75rem;margin-top:1.5rem}
  button{flex:1;padding:.6rem 1rem;border:none;border-radius:6px;font-size:.9rem;cursor:pointer;font-weight:500}
  .approve{background:#6366f1;color:#fff}
  .approve:hover{background:#4f46e5}
  .deny{background:#27272a;color:#a1a1aa;border:1px solid #2e2e38}
  .deny:hover{background:#2e2e38}
  .sent .actions button{opacity:.6;cursor:default}
  .error{background:#7f1d1d;border:1px solid #991b1b;color:#fca5a5;padding:.5rem .75rem;border-radius:6px;font-size:.85rem;margin-bottom:1rem}
</style>
</head>
<body>
<div class="card">
  <h1>Authorize access</h1>
  ${error ? `<div class="error">${escapeHtml(error)}</div>` : ""}
  <div class="field app-name">
    <div class="label">Application</div>
    <div class="value">${escapeHtml(displayName)}</div>
  </div>${publisherRow}
  <div class="field">
    <div class="label">Client ID</div>
    <div class="value">${escapeHtml(clientId)}</div>
  </div>
  <div class="field">
    <div class="label">Sends access to</div>
    <div class="value">${escapeHtml(redirectUriToDestination(redirectUri))}</div>${loopbackNote}
  </div>
  <div class="field">
    <div class="label">Access</div>
    <div class="value">${escapeHtml(GRANT_DESCRIPTION)}</div>
  </div>
  <form method="POST" action="/oauth/decide">
    <input type="hidden" name="request_id" value="${escapeHtml(requestId)}">
    <div class="field">
      <div class="label">Server token or member secret</div>
      <div class="token-input">
        <input type="password" id="token" name="token" placeholder="Your token or secret" required autocomplete="off">
        <button type="button" class="reveal" aria-label="Show or hide token" onclick="var tokenInput=document.getElementById('token');var hidden=tokenInput.type==='password';tokenInput.type=hidden?'text':'password';this.textContent=hidden?'Hide':'Show'">Show</button>
      </div>
    </div>
    <div class="actions">
      <button type="submit" name="action" value="deny" class="deny" formnovalidate>Deny</button>
      <button type="submit" name="action" value="approve" class="approve">Approve</button>
    </div>
  </form>
</div>
<script>${PRESSED_BUTTON_SCRIPT}</script>
</body>
</html>`
}

/** Shown after Deny. The denial is answered here, never by a redirect to
 *  the client's registered address, for the same reason /authorize answers
 *  its errors here: anyone can register an address. */
export const renderAccessDeniedPage = (): string => {
  return `<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<title>Access denied — Vault Cortex</title>
<style>
  *{box-sizing:border-box;margin:0;padding:0}
  body{font-family:system-ui,-apple-system,sans-serif;background:#0f1117;color:#e4e4e7;display:flex;justify-content:center;align-items:center;min-height:100vh;padding:1rem}
  .card{background:#1c1c22;border:1px solid #2e2e38;border-radius:12px;padding:2rem;max-width:420px;width:100%}
  h1{font-size:1.25rem;margin-bottom:1rem;color:#fafafa}
  p{font-size:.9rem;line-height:1.5}
</style>
</head>
<body>
<div class="card">
  <h1>Access denied</h1>
  <p>This sign-in was denied and the application was not given access. You can close this window.</p>
</div>
</body>
</html>`
}
