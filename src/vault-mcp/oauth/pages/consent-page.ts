/** Minimal HTML consent page for OAuth authorization flow, and the page a
 *  denied sign-in ends on. */

import { hash } from "node:crypto"
import { escapeHtml } from "../../../utils/escape-html.js"
import { isLoopbackHostname } from "../../../utils/is-loopback-hostname.js"
import { renderPressedButtonScript, SHOW_TOKEN_SCRIPT } from "../../http/utils/form-scripts.js"
import { renderPageShell, renderTokenInput } from "../../http/utils/page-html.js"
import { appNameToDisplayName } from "../utils/app-display-name.js"
import { renderSignInProblemPage } from "./sign-in-problem-page.js"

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

/** These sizes keep the page usable on a phone:
 *  - The fields and the buttons are at least 44px high, so a finger hits them.
 *  - The fields' text is 1rem (16px), because Safari on an iPhone zooms in on a field
 *    with smaller text.
 *  - The status row reserves two lines, so its message does not move the buttons. */
const STYLE = `
  *{box-sizing:border-box;margin:0;padding:0}
  body{font-family:system-ui,-apple-system,sans-serif;background:#0f1117;color:#e4e4e7;display:flex;justify-content:center;align-items:center;min-height:100vh;padding:1rem}
  .card{background:#1c1c22;border:1px solid #2e2e38;border-radius:12px;padding:2rem;max-width:420px;width:100%}
  h1{font-size:1.25rem;margin-bottom:1.5rem;color:#fafafa}
  .field{margin-bottom:1rem}
  .label{font-size:.75rem;color:#a1a1aa;text-transform:uppercase;letter-spacing:.05em;margin-bottom:.25rem}
  .value{font-size:.9rem;color:#e4e4e7;word-break:break-all}
  .app-name .value{white-space:nowrap;overflow:hidden;text-overflow:ellipsis}
  .access .value{word-break:normal}
  .note,.hint{font-size:.85rem;color:#a1a1aa;line-height:1.4;margin-top:.25rem}
  code{font-family:ui-monospace,SFMono-Regular,Menlo,monospace;font-size:.8rem;color:#e4e4e7}
  .token-input{display:flex;gap:.5rem;margin-top:.25rem}
  .token-input input,.number-field input{flex:1;min-width:0;min-height:44px;padding:.6rem .75rem;background:#0f1117;border:1px solid #2e2e38;border-radius:6px;color:#fafafa;font-size:1rem;font-family:ui-monospace,SFMono-Regular,Menlo,monospace}
  input::placeholder{color:#a1a1aa;opacity:1;font-family:system-ui,-apple-system,sans-serif}
  .token-input input:focus,.number-field input:focus{outline:none;border-color:#6366f1}
  .number-field input{width:100%;margin-top:.25rem}
  .reveal{flex:0 0 auto;padding:0 .75rem;background:#27272a;border:1px solid #2e2e38;border-radius:6px;color:#a1a1aa;font-size:.8rem;cursor:pointer}
  .reveal:hover{background:#2e2e38;color:#e4e4e7}
  .actions{display:flex;flex-direction:row-reverse;gap:.75rem;margin-top:1.5rem}
  button{flex:1;min-height:44px;padding:.6rem 1rem;border:none;border-radius:6px;font-size:.9rem;cursor:pointer;font-weight:500}
  .approve{background:#6366f1;color:#fff}
  .approve:hover{background:#4f46e5}
  .deny{background:#27272a;color:#a1a1aa;border:1px solid #2e2e38}
  .deny:hover{background:#2e2e38}
  .sent .actions button,.waiting .actions button{opacity:.6;cursor:default}
  .decision-status{min-height:2.8em;margin-top:.5rem;font-size:.85rem;line-height:1.4;color:#a1a1aa}
  .error{background:#7f1d1d;border:1px solid #991b1b;color:#fca5a5;padding:.5rem .75rem;border-radius:6px;font-size:.85rem;margin-bottom:1rem}
`

// The caption and the hint are the same on every server, so the page never shows
// whether this one has member secrets.
const TOKEN_CAPTION = "Token or secret"
const TOKEN_HINT = `<div class="hint">Use the secret this server's owner gave you. If you're the owner, use its <code>MCP_AUTH_TOKEN</code>.</div>`

/** Approve comes before Deny, because Enter in the token field presses the form's
 *  first submit button. `row-reverse` on `.actions` then shows Deny on the left. */
const DECISION_BUTTONS = `<button type="submit" name="action" value="approve" class="approve" data-pressed="Approving…">Approve</button>
      <button type="submit" name="action" value="deny" class="deny" data-pressed="Denying…" formnovalidate>Deny</button>`

/** The number a request's approval page asks for, from 1000 to 9999. It comes from the
 *  request's ID, so the page shown again after a wrong token has the same number. */
const requestIdToShownNumber = (requestId: string): string => {
  const hashNumber = hash("sha256", requestId, "buffer").readUInt32BE()
  return String(1000 + (hashNumber % 9000))
}

/** The field for the number a person types before Approve where DECISION_READY_SCRIPT has not
 *  run. It takes the place of that script's wait.
 *  - The browser sends Approve only when the typed number matches `pattern`, which allows
 *    spaces around the number. The browser's message about a wrong number shows `title`.
 *  - The field has no name, so the browser does not send the number, and the server never
 *    checks it.
 *  - The script takes the field away. Where the browser does not run the script, the field
 *    stays. */
const renderNumberField = (shownNumber: string): string => {
  const caption = `Type ${shownNumber} to approve`
  return `<div class="field number-field">
      <div class="label">${caption}</div>
      <input type="text" aria-label="${caption}" title="${caption}" pattern="\\s*${shownNumber}\\s*" required inputmode="numeric" autocomplete="off">
      <div class="hint">Check the app's name and address above. Then type the number and press Approve.</div>
    </div>`
}

// A sub-second pause gives the person a moment to see the page.
const APPEARANCE_WAIT_MS = 600

/** Browser code for the short wait before Approve and Deny.
 *  - The page refuses Approve and Deny until it has been visible and focused for
 *    APPEARANCE_WAIT_MS. A press that comes too early starts that time again.
 *  - The last step takes the number field away. By then the page refuses early presses.
 *  - Only this page waits, so the code is not in renderPressedButtonScript, which other
 *    forms use too. */
const DECISION_READY_SCRIPT = `
(() => {
  const form = document.querySelector('form');
  const buttons = form.querySelectorAll('.actions button');
  const message = form.querySelector('[role="status"]');
  // The page can become inactive between user actions.
  let readiness = 'inactive';
  // Each activation and each early press replaces the pending wait.
  let timer;

  const isActive = () => document.visibilityState === 'visible' && document.hasFocus();
  const setReadiness = (nextReadiness) => {
    readiness = nextReadiness;
    const available = readiness === 'ready';
    form.classList.toggle('waiting', !available);
    for (const button of buttons) button.setAttribute('aria-disabled', String(!available));
    if (readiness === 'inactive') message.textContent = '';
  };
  const deactivate = () => {
    clearTimeout(timer);
    timer = undefined;
    setReadiness('inactive');
  };
  const restartWait = () => {
    deactivate();

    if (!isActive()) return;
    setReadiness('waiting');
    timer = setTimeout(() => {
      timer = undefined;

      if (!isActive()) {
        setReadiness('inactive');
        return;
      }
      setReadiness('ready');
    }, ${APPEARANCE_WAIT_MS});
  };
  window.addEventListener('blur', deactivate);
  window.addEventListener('pagehide', deactivate);
  window.addEventListener('focus', restartWait);
  window.addEventListener('pageshow', restartWait);
  document.addEventListener('visibilitychange', restartWait);
  // A press before the buttons are ready starts the wait again, so a button works only after
  // a whole wait with no press in it. The browser raises the click before it checks the
  // required fields, so a press with an empty token field starts the wait again too.
  for (const button of buttons) {
    button.addEventListener('click', () => {
      if (readiness !== 'ready') restartWait();
    });
  }
  // A held Enter repeats by itself, and its first repeat can come after the wait is over.
  // Only the first press counts.
  form.addEventListener('keydown', (event) => {
    if (event.repeat && event.key === 'Enter') event.preventDefault();
  });
  form.addEventListener('submit', (event) => {
    if (form.classList.contains('sent')) {
      event.preventDefault();
      return;
    }

    if (!isActive()) {
      deactivate();
      event.preventDefault();
      return;
    }
    if (readiness === 'ready') {
      message.textContent = '';
      return;
    }
    event.preventDefault();
    message.textContent = "Check the app's name and address, wait, then press again.";
  });
  restartWait();
  // This step is last, so the number field stays when a step above fails.
  form.querySelector('.number-field').remove();
})();
`

/** The page where a person approves or denies an app. A field's caption is not a
 *  `<label for>`, because that needs an `id`, and no field on this page may have one (see
 *  renderTokenInput). The page leaves FORGET_FORM_SCRIPT out, because a reload would
 *  then open /authorize without its parameters, or /oauth/decide, which answers only a
 *  POST. */
export const renderConsentPage = ({
  clientName,
  clientId,
  publishedBy,
  redirectUri,
  requestId,
  error,
}: ConsentPageParams): string => {
  const { publisherRow, loopbackNote } = renderDocumentAppParts({ publishedBy, redirectUri })
  const displayName = appNameToDisplayName(clientName ?? "") || clientId
  return renderPageShell({
    title: "Authorize",
    style: STYLE,
    bodyHtml: `<h1>Authorize access</h1>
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
  <div class="field access">
    <div class="label">Access</div>
    <div class="value">${escapeHtml(GRANT_DESCRIPTION)}</div>
  </div>
  <form method="POST" action="/oauth/decide" data-feedback-reset="departure">
    <input type="hidden" name="request_id" value="${escapeHtml(requestId)}">
    <div class="field">
      <div class="label">${TOKEN_CAPTION}</div>
      ${renderTokenInput({ placeholder: "Paste it here", ariaLabel: TOKEN_CAPTION })}
      ${TOKEN_HINT}
    </div>
    ${renderNumberField(requestIdToShownNumber(requestId))}
    <div class="actions">
      ${DECISION_BUTTONS}
    </div>
    <p class="decision-status" role="status"></p>
  </form>`,
    scripts: [DECISION_READY_SCRIPT, renderPressedButtonScript(), SHOW_TOKEN_SCRIPT],
  })
}

export const renderAccessDeniedPage = (): string => {
  return renderSignInProblemPage({
    title: "You denied access",
    bodyHtml: `<p>The app was not given access. You can close this window.</p>
  <p>To connect after all, start the sign-in again from the app.</p>`,
  })
}
