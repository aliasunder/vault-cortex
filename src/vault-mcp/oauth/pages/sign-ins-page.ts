/** HTML for /oauth/sign-ins, where the owner sees which apps are signed in, signs
 *  them out and makes a secret for a new person or device. It is written for an
 *  Obsidian user on a phone, in the same visual style as the consent page. */

import { DateTime, Duration } from "luxon"
import { escapeHtml } from "../../../utils/escape-html.js"
import { MIN_UNGUESSABLE_TOKEN_LENGTH } from "../../config.js"
import type { SignInDate } from "../db/sign-ins-store.js"
import { ACCESS_TOKEN_TTL_S } from "../sign-ins/access-tokens.js"
import type { ListedSignIn } from "../sign-ins/active-sign-ins.js"
import { appNameToDisplayName } from "../utils/app-display-name.js"
import { pressedButtonScript } from "../utils/pressed-button-script.js"
import { renderSignInProblemPage } from "./sign-in-problem-page.js"

const TITLE = "Signed-in apps"

const STYLE = `
  *{box-sizing:border-box;margin:0;padding:0}
  :root{color-scheme:dark}
  body{font-family:system-ui,-apple-system,sans-serif;background:#0f1117;color:#e4e4e7;display:flex;justify-content:center;align-items:flex-start;min-height:100vh;padding:1rem}
  .card{background:#1c1c22;border:1px solid #2e2e38;border-radius:12px;padding:1.5rem 1.25rem;max-width:520px;width:100%}
  h1{font-size:1.25rem;margin-bottom:1rem;color:#fafafa}
  h2{font-size:1.05rem;margin:2rem 0 .75rem;color:#fafafa}
  p,li{font-size:.95rem;line-height:1.5;color:#d4d4d8}
  p{margin-bottom:1rem}
  .muted{color:#a1a1aa;font-size:.875rem}
  code{font-family:ui-monospace,SFMono-Regular,Menlo,monospace;font-size:.875rem;color:#fafafa;overflow-wrap:anywhere}
  ol,ul.plain{padding-left:1.25rem;margin-bottom:1rem}
  ol>li{margin-bottom:1.25rem}
  ul.plain li{margin:.25rem 0}
  .label{display:block;font-size:.875rem;color:#d4d4d8;margin-bottom:.35rem}
  .field-label{margin:.75rem 0 -.15rem}
  .hint{font-size:.875rem;line-height:1.45;color:#a1a1aa;margin-top:.35rem}
  a{color:#a5b4fc}
  input[type=text],input[type=password]{width:100%;min-width:0;padding:.6rem .75rem;background:#0f1117;border:1px solid #3f3f4a;border-radius:6px;color:#fafafa;font-size:1rem}
  input:focus-visible,button:focus-visible,summary:focus-visible{outline:2px solid #818cf8;outline-offset:2px}
  .token-input{display:flex;gap:.5rem}
  .token-input input{font-family:ui-monospace,SFMono-Regular,Menlo,monospace}
  button{font:inherit;cursor:pointer;border-radius:6px}
  .primary{width:100%;min-height:44px;padding:.6rem 1rem;border:none;font-weight:500;background:#6366f1;color:#fff;margin-top:.75rem}
  .primary:hover{background:#4f46e5}
  .secondary{flex:0 0 auto;min-height:44px;padding:0 .9rem;background:#27272a;border:1px solid #3f3f4a;color:#e4e4e7;font-size:.875rem}
  .secondary:hover{background:#2e2e38}
  .sent button{opacity:.6;cursor:default}
  .apps{list-style:none}
  .app{display:flex;gap:.85rem;padding:.8rem 0;border-top:1px solid #2e2e38;cursor:pointer}
  .app input{flex:0 0 auto;width:1.35rem;height:1.35rem;margin-top:.1rem;accent-color:#6366f1}
  .app-text{flex:1;min-width:0}
  .app-name{display:block;font-size:1rem;font-weight:500;color:#fafafa;white-space:nowrap;overflow:hidden;text-overflow:ellipsis}
  .app-detail{display:block;font-size:.875rem;line-height:1.45;color:#a1a1aa}
  .bar{position:sticky;bottom:0;background:#1c1c22;border-top:1px solid #2e2e38;padding-bottom:.75rem;margin-bottom:1rem}
  .notice,.error{padding:.6rem .75rem;border-radius:6px;font-size:.95rem;line-height:1.45;margin-bottom:1rem}
  .notice{background:#14352a;border:1px solid #1f6b4f;color:#a7f3d0}
  .error{background:#7f1d1d;border:1px solid #991b1b;color:#fecaca}
  .copy{display:flex;gap:.5rem;align-items:flex-start;margin-top:.5rem}
  .copy code{flex:1;min-width:0;padding:.6rem .75rem;background:#0f1117;border:1px solid #3f3f4a;border-radius:6px;word-break:break-all;user-select:all;-webkit-user-select:all}
  [hidden]{display:none}
  details{margin-bottom:1rem}
  summary{cursor:pointer;color:#a5b4fc;font-size:.95rem;line-height:1.5}
  details ul{margin-top:.5rem}
`

const renderShell = (body: string): string => `<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<title>${TITLE} — Vault Cortex</title>
<style>${STYLE}</style>
</head>
<body>
<main class="card">
${body}
</main>
</body>
</html>`

/** What the server tells the owner about their last action. */
export type PageMessage = { tone: "done" | "problem"; text: string }

const renderMessage = (message: PageMessage | undefined): string => {
  if (!message) return ""
  const className = message.tone === "done" ? "notice" : "error"
  return `<div class="${className}" role="status">${escapeHtml(message.text)}</div>`
}

/** The page before MCP_AUTH_TOKEN opens it. It says nothing about this deployment.
 *  The button's `open` value only picks its pressed text, because the server knows
 *  this form by its missing page ID. */
export const renderSignInsTokenPage = ({
  formAction,
  error,
}: {
  formAction: string
  error?: string
}): string => {
  return renderShell(`<h1>${TITLE}</h1>
${renderMessage(error ? { tone: "problem", text: error } : undefined)}
<p>See which apps are signed in to this server, sign them out, and add a person or device.</p>
<form method="POST" action="${escapeHtml(formAction)}">
  <label class="label" for="token">MCP token</label>
  <div class="token-input">
    <input type="password" id="token" name="token" placeholder="MCP_AUTH_TOKEN" required autocomplete="off">
    <button type="button" class="secondary" aria-label="Show or hide token" onclick="var tokenInput=document.getElementById('token');var hidden=tokenInput.type==='password';tokenInput.type=hidden?'text':'password';this.textContent=hidden?'Hide':'Show'">Show</button>
  </div>
  <div class="hint">The <code>MCP_AUTH_TOKEN</code> value from your <code>.env</code> file or your host's settings.</div>
  <button type="submit" name="action" value="open" class="primary">Open</button>
</form>
<script>${pressedButtonScript({ formSelector: "form", pressedLabels: { open: "Opening…" } })}</script>`)
}

/** Shown in place of the token field when a local server is opened under another
 *  host name. The server would refuse a form sent from there. */
export const renderWrongAddressPage = (pageAddress: string): string => {
  const safeAddress = escapeHtml(pageAddress)
  return renderSignInProblemPage({
    title: "Open this page at its own address",
    bodyHtml: `<p>This server answers this page only at <a href="${safeAddress}" style="color:#a5b4fc">${safeAddress}</a>, on the computer it runs on.</p>`,
  })
}

/** The name to show for an app whose own name is missing or has no visible
 *  character: the host of its metadata document's address, or its ID. */
const appIdToDisplayName = (appId: string): string => URL.parse(appId)?.host || appId

/** The app's name as the page shows it. */
const signInToAppName = ({ appId, appName }: ListedSignIn): string => {
  return appNameToDisplayName(appName ?? "") || appIdToDisplayName(appId)
}

/** A time the browser rewrites in the visitor's own time zone (LOCAL_TIMES_SCRIPT).
 *  Without scripts it stays in the server's. */
const renderTime = (time: DateTime, show: "day" | "minute"): string => {
  const serverText =
    show === "day"
      ? time.toLocaleString(DateTime.DATE_MED, { locale: "en" })
      : `${time.toLocaleString(DateTime.DATETIME_MED, { locale: "en" })} ${time.offsetNameShort}`
  return `<time datetime="${time.toUTC().toISO()}" data-show="${show}">${escapeHtml(serverText)}</time>`
}

const signInDateToText = ({ event, unixSeconds }: SignInDate): string => {
  const day = renderTime(DateTime.fromSeconds(unixSeconds), "day")

  switch (event) {
    case "signed_in":
      return `Signed in ${day}`
    case "app_registered":
      return `App first connected ${day}`
  }
}

const renderSignInRow = (signIn: ListedSignIn): string => {
  const detailsHtml = [
    `Last check-in ${renderTime(signIn.lastRenewedAt, "minute")}`,
    signIn.date ? signInDateToText(signIn.date) : "",
    signIn.approvedBy
      ? `Approved by ${escapeHtml(signIn.approvedBy)}`
      : "Approved with your MCP token",
  ].filter(Boolean)
  const signInCountHtml =
    signIn.signInCount > 1
      ? `<span class="app-detail">${signIn.signInCount} sign-ins, signed out together</span>`
      : ""
  return `<li><label class="app">
      <input type="checkbox" name="sign_in_id" value="${escapeHtml(signIn.id)}">
      <span class="app-text">
        <span class="app-name">${escapeHtml(signInToAppName(signIn))}</span>
        ${detailsHtml.map((detailHtml) => `<span class="app-detail">${detailHtml}</span>`).join("\n        ")}
        ${signInCountHtml}
      </span>
    </label></li>`
}

/** What every form on the open page sends back beside its own fields. */
type FormContext = { formAction: string; pageId: string }

const renderPageIdField = (pageId: string): string => {
  return `<input type="hidden" name="page_id" value="${escapeHtml(pageId)}">`
}

const renderSignIns = (
  signIns: ReadonlyArray<ListedSignIn>,
  { formAction, pageId }: FormContext,
): string => {
  if (signIns.length === 0) return `<p>No app is signed in.</p>`
  const checkInHours = Duration.fromObject({ seconds: ACCESS_TOKEN_TTL_S }).as("hours")
  const signOutButtonScript = pressedButtonScript({
    formSelector: "#sign-out",
    pressedLabels: { sign_out: "Signing out…" },
  })
  return `<p class="muted">An app in use checks in about every ${checkInHours} hours. The server doesn't know which device an app is on.</p>
<form method="POST" action="${escapeHtml(formAction)}" id="sign-out">
  ${renderPageIdField(pageId)}
  <ul class="apps">
    ${signIns.map(renderSignInRow).join("\n    ")}
  </ul>
  <div class="bar"><button type="submit" name="action" value="sign_out" class="primary">Sign out selected</button></div>
</form>
<script>${signOutButtonScript}</script>
<p class="muted">A signed-out app loses access at once, and comes back only when someone approves it again.</p>`
}

/** How a changed setting reaches the server, for each way to run it. */
const APPLY_CHANGE_STEPS = `<ul class="plain">
      <li>Render: save it.</li>
      <li>Railway: apply the staged change.</li>
      <li>Docker Compose: run <code>docker compose up -d</code>.</li>
      <li>The CLI: run <code>npx vault-cortex@latest restart</code>.</li>
      <li><code>docker run</code>: remove the container and run your command again.</li>
    </ul>`

/** What to do about a lost device or an unknown app, with the cases where signing
 *  apps out is not enough. */
const LOST_DEVICE_HELP = `<details>
  <summary>Lost a device? Unknown app?</summary>
  <ul class="plain">
    <li>Sign out its apps here. If you can't tell which they are, sign out every app that could be on it.</li>
    <li>If the device may have your MCP token, in a saved password or a config file, change <code>MCP_AUTH_TOKEN</code> to a new random value of at least ${MIN_UNGUESSABLE_TOKEN_LENGTH} characters. That signs everyone out.</li>
    <li>If it may have a secret from <code>MEMBER_SECRETS</code>, its own or another person's, replace that entry. Until then, an app can sign in with that secret again.</li>
    <li>Then sign in again on the devices you keep.</li>
    <li>Apps that send <code>MCP_AUTH_TOKEN</code> themselves, such as scripts, aren't listed here. Only changing the token stops them.</li>
    <li>If you don't know an app, sign it out, and change the token or secret it was approved with.</li>
  </ul>
  <details>
    <summary>How to apply a changed setting</summary>
    ${APPLY_CHANGE_STEPS}
  </details>
</details>`

const formatNames = (names: ReadonlyArray<string>): string => {
  return new Intl.ListFormat("en").format(names)
}

export const signedOutMessage = (signedOut: ReadonlyArray<ListedSignIn>): PageMessage => {
  // Another copy of the page, or the app itself, may have signed it out before.
  if (signedOut.length === 0) return { tone: "done", text: "Already signed out." }
  const signInsByName = Map.groupBy(signedOut, signInToAppName)
  const namesWithCounts = [...signInsByName].map(([appName, signInsOfName]) => {
    return signInsOfName.length > 1 ? `${appName} (${signInsOfName.length})` : appName
  })
  return {
    tone: "done",
    text: `Signed out ${formatNames(namesWithCounts)}. If you lost a device, the help below says what else to do.`,
  }
}

/** Browsers offer the clipboard only on https and on the server's own computer. */
const COPY_SCRIPT = `
  document.querySelectorAll('[data-copy]').forEach((button) => {
    if (!navigator.clipboard) return;
    button.hidden = false;
    button.addEventListener('click', async () => {
      await navigator.clipboard.writeText(button.previousElementSibling.textContent);
      button.textContent = 'Copied';
      setTimeout(() => { button.textContent = 'Copy'; }, 2000);
    });
  });
`

/** A value to copy. Tapping it selects all of it, and COPY_SCRIPT shows the button
 *  where the browser lets a page copy. */
const renderCopyField = (value: string, label: string): string => {
  return `<div class="copy"><code>${escapeHtml(value)}</code><button type="button" class="secondary" data-copy hidden aria-label="Copy ${escapeHtml(label)}">Copy</button></div>`
}

/** The page that shows a secret once, right after it was made. Beside the Copy
 *  buttons it has only the way back, because leaving the page loses the secret. */
export const renderNewSecretPage = ({
  formAction,
  pageId,
  name,
  secret,
  mcpUrl,
  memberNames,
}: FormContext & {
  name: string
  secret: string
  /** The address the new person's app connects to. */
  mcpUrl: URL
  /** The names MEMBER_SECRETS had when the server started. */
  memberNames: ReadonlyArray<string>
}): string => {
  const otherEntries =
    memberNames.length > 0
      ? `Keep the entries already there (${escapeHtml(formatNames(memberNames))}, and any you haven't applied yet), with a comma between entries. Leaving one out signs that person out.`
      : `If the setting already has entries, keep them, with a comma between entries.`
  return renderShell(`<h1>Secret for ${escapeHtml(name)}</h1>
<p>You see it only now, because the server doesn't save it. If you lose it, make another.</p>
<ol>
  <li>Add this to <code>MEMBER_SECRETS</code>, in the place where you keep <code>MCP_AUTH_TOKEN</code>.
    ${renderCopyField(`${name}:${secret}`, "the entry")}
    <p class="hint">${otherEntries}</p>
  </li>
  <li>Apply the change:
    ${APPLY_CHANGE_STEPS}
  </li>
  <li>Connect the new app: add this address, and paste this secret when the app asks for approval. For another person, send them the address and the secret.
    <span class="label field-label">Address</span>
    ${renderCopyField(mcpUrl.href, "the address")}
    <span class="label field-label">Secret</span>
    ${renderCopyField(secret, "the secret")}
  </li>
</ol>
<form method="POST" action="${escapeHtml(formAction)}">
  ${renderPageIdField(pageId)}
  <button type="submit" name="action" value="show_list" class="primary">Done, back to the apps</button>
</form>
<script>${COPY_SCRIPT}</script>`)
}

type AddMemberParams = {
  /** The names MEMBER_SECRETS had when the server started. */
  memberNames: ReadonlyArray<string>
  canAddMembers: boolean
  /** Whether to say that only the server's own computer can open its address. */
  showLocalAddressNote: boolean
}

const renderAddMember = (
  { memberNames, canAddMembers, showLocalAddressNote }: AddMemberParams,
  { formAction, pageId }: FormContext,
): string => {
  const heading = `<h2 id="add">Add a person or device</h2>`

  if (!canAddMembers) {
    return `${heading}
<p>First set an <code>MCP_AUTH_TOKEN</code> of at least ${MIN_UNGUESSABLE_TOKEN_LENGTH} characters. The server doesn't start with a shorter one once other people have secrets.</p>`
  }
  const listedNames =
    memberNames.length > 0
      ? `<p class="muted">Added already: ${escapeHtml(formatNames(memberNames))}. An entry you haven't applied yet isn't shown.</p>`
      : ""
  const localAddressNote = showLocalAddressNote
    ? `<p>This server's address works only on its own computer. To connect another device, give the server an <code>https</code> address first.</p>`
    : ""
  const createSecretButtonScript = pressedButtonScript({
    formSelector: "#add-member",
    pressedLabels: { create_secret: "Creating…" },
  })
  return `${heading}
<p>Each gets a secret to approve their own apps with, in place of your MCP token. They get full access to the vault.</p>
${localAddressNote}
${listedNames}
<form method="POST" action="${escapeHtml(formAction)}" id="add-member">
  ${renderPageIdField(pageId)}
  <label class="label" for="name">Name</label>
  <input type="text" id="name" name="name" placeholder="alex-laptop" required maxlength="60" autocomplete="off" autocapitalize="off" spellcheck="false">
  <button type="submit" name="action" value="create_secret" class="primary">Create secret</button>
</form>
<script>${createSecretButtonScript}</script>`
}

const LOCAL_TIMES_SCRIPT = `
  document.querySelectorAll('time').forEach((time) => {
    const date = new Date(time.dateTime);
    const isThisYear = date.getFullYear() === new Date().getFullYear();
    time.textContent = date.toLocaleString(undefined, {
      month: 'short',
      day: 'numeric',
      year: isThisYear ? undefined : 'numeric',
      ...(time.dataset.show === 'minute' ? { hour: 'numeric', minute: '2-digit' } : {}),
    });
  });
`

type SignInsPageParams = FormContext &
  AddMemberParams & {
    signIns: ReadonlyArray<ListedSignIn>
    message?: PageMessage | undefined
  }

export const renderSignInsPage = ({
  signIns,
  memberNames,
  canAddMembers,
  showLocalAddressNote,
  message,
  ...formContext
}: SignInsPageParams): string => {
  return renderShell(`<h1>${TITLE}</h1>
${renderMessage(message)}
<p><a href="#add">Add a person or device</a></p>
${LOST_DEVICE_HELP}
${renderSignIns(signIns, formContext)}
${renderAddMember({ memberNames, canAddMembers, showLocalAddressNote }, formContext)}
<script>${LOCAL_TIMES_SCRIPT}</script>`)
}
