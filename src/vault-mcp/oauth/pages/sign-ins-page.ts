/** HTML for /oauth/sign-ins, where the owner sees which apps are signed in, signs
 *  them out and makes a secret for a new person or device. It is written for an
 *  Obsidian user on a phone, in the same visual style as the consent page. */

import { DateTime, Duration } from "luxon"
import { escapeHtml } from "../../../utils/escape-html.js"
import { MIN_UNGUESSABLE_TOKEN_LENGTH } from "../../config.js"
import type { InstallMethod } from "../../config.js"
import {
  FORGET_FORM_SCRIPT,
  renderPressedButtonScript,
  SHOW_TOKEN_SCRIPT,
} from "../../http/utils/form-scripts.js"
import { renderPageShell, renderTokenInput } from "../../http/utils/page-html.js"
import type { SignInDate } from "../db/sign-ins-store.js"
import { ACCESS_TOKEN_TTL_S } from "../sign-ins/access-tokens.js"
import type { ListedSignIn } from "../sign-ins/active-sign-ins.js"
import { appNameToDisplayName } from "../utils/app-display-name.js"

/** Where the page is, and where every form on it posts to. */
export const SIGN_INS_PAGE_PATH = "/oauth/sign-ins"

const TITLE = "Signed-in apps"

/** The text fields and the buttons are at least 44px high, so a finger hits them. */
const STYLE = `
  *{box-sizing:border-box;margin:0;padding:0}
  :root{color-scheme:dark}
  body{font-family:system-ui,-apple-system,sans-serif;background:#0f1117;color:#e4e4e7;display:flex;justify-content:center;align-items:flex-start;min-height:100vh;padding:1rem}
  .card{background:#1c1c22;border:1px solid #2e2e38;border-radius:12px;padding:1.5rem 1.25rem;max-width:520px;width:100%;overflow-wrap:anywhere}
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
  details ul,details ol{margin-top:.5rem}
`

/** A reload must not send the form that opened the page. It would open the list with a
 *  token typed earlier, or make another secret. */
const renderShell = ({
  bodyHtml,
  scripts,
}: {
  bodyHtml: string
  /** Browser code, in the order it runs. */
  scripts: ReadonlyArray<string>
}): string => {
  return renderPageShell({
    title: TITLE,
    style: STYLE,
    bodyHtml,
    scripts: [FORGET_FORM_SCRIPT, ...scripts],
  })
}

/** What the server tells the owner about their last action. */
export type PageMessage = { tone: "done" | "problem"; text: string }

const renderMessage = (message: PageMessage | undefined): string => {
  if (!message) return ""
  const className = message.tone === "done" ? "notice" : "error"
  return `<div class="${className}" role="status">${escapeHtml(message.text)}</div>`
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

/** The page before MCP_AUTH_TOKEN opens it. It says nothing about who is signed in.
 *  The server knows its form by the missing page ID. */
export const renderSignInsTokenPage = ({
  pageAddress,
  error,
}: {
  /** This page at PUBLIC_URL. */
  pageAddress: string
  error?: string
}): string => {
  return renderShell({
    bodyHtml: `<h1>${TITLE}</h1>
${renderMessage(error ? { tone: "problem", text: error } : undefined)}
<p>See which apps are signed in to this server, sign them out, and add a person or device.</p>
<form method="POST" action="${SIGN_INS_PAGE_PATH}" data-page-address="${escapeHtml(pageAddress)}">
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
export const renderWrongAddressPage = (pageAddress: string): string => {
  const safeAddress = escapeHtml(pageAddress)
  return renderShell({
    bodyHtml: `<h1>Open this page at its own address</h1>
<p>This server answers this page only at <a href="${safeAddress}">${safeAddress}</a>, on the computer it runs on.</p>`,
    scripts: [],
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
const renderPageIdField = (pageId: string): string => {
  return `<input type="hidden" name="page_id" value="${escapeHtml(pageId)}">`
}

const renderSignIns = (signIns: ReadonlyArray<ListedSignIn>, pageId: string): string => {
  if (signIns.length === 0) return `<p>No app is signed in.</p>`
  const checkInHours = Duration.fromObject({ seconds: ACCESS_TOKEN_TTL_S }).as("hours")
  return `<p class="muted">An app in use checks in about every ${checkInHours} hours. The server doesn't know which device an app is on.</p>
<form method="POST" action="${SIGN_INS_PAGE_PATH}">
  ${renderPageIdField(pageId)}
  <ul class="apps">
    ${signIns.map(renderSignInRow).join("\n    ")}
  </ul>
  <div class="bar"><button type="submit" name="action" value="sign_out" class="primary" data-pressed="Signing out…">Sign out selected</button></div>
</form>
<p class="muted">A signed-out app loses access at once, and comes back only when someone approves it again.</p>`
}

/** How the owner changes a setting on their install. */
type SettingSteps = {
  /** Where the setting is kept, to follow its name in a sentence. */
  placeHtml: string
  applyHtml: string
  /** For an install that can hide a saved value, so that the owner can't add to
   *  MEMBER_SECRETS there and has to enter the whole list again. */
  listNoteHtml?: string
  /** Where MCP_AUTH_TOKEN has steps of its own. */
  tokenNoteHtml?: string
}

const ROTATE_TOKEN_GUIDE_URL =
  "https://github.com/aliasunder/vault-cortex/blob/main/DEPLOY.md#rotating-mcp_auth_token"

/** Without `--dir`, every CLI command changes the install in ./vault-cortex, which on
 *  a computer with several installs can be another server. */
const CLI_DIR_NOTE =
  "If <code>init</code> put its files in a folder other than <code>./vault-cortex</code>, add <code>--dir</code> with that folder."

const installMethodToSettingSteps = (installMethod: InstallMethod | undefined): SettingSteps => {
  switch (installMethod) {
    case "render":
      return {
        placeHtml: "on your service's <strong>Environment</strong> tab on Render",
        applyHtml: "Save and deploy the change.",
      }
    case "railway":
      return {
        placeHtml: "on your service's <strong>Variables</strong> tab on Railway",
        applyHtml: "Apply the staged change.",
        listNoteHtml: "Railway doesn't show a sealed variable, so enter its whole list again.",
      }
    case "aws":
      return {
        placeHtml:
          "in your GitHub repository's Actions secrets, or in <code>~/.config/vault-cortex/.env</code> if you deploy from your computer",
        applyHtml: `Deploy the change:
    <ul class="plain">
      <li>From GitHub: run the <strong>Force Deploy</strong> workflow.</li>
      <li>From your computer: run <code>npm run lightsail:up</code>.</li>
    </ul>
    <p class="hint">If you deploy both ways, change it in both places. Otherwise the next deploy from the other one brings the old value back.</p>`,
        listNoteHtml: "GitHub doesn't show a saved secret, so enter its whole list again.",
        tokenNoteHtml: `<code>MCP_AUTH_TOKEN</code> is kept in more places than that. Follow <a href="${ROTATE_TOKEN_GUIDE_URL}">Rotating <code>MCP_AUTH_TOKEN</code></a> to change it.`,
      }
    case "cli":
      return {
        placeHtml: "in the <code>.env</code> file that <code>init</code> made",
        applyHtml: `In the folder where you ran <code>init</code>, run <code>npx vault-cortex@latest restart</code>. ${CLI_DIR_NOTE}`,
      }
    case "compose":
      return {
        placeHtml: "in the <code>.env</code> file next to your <code>docker-compose.yml</code>",
        applyHtml: "In that folder, run <code>docker compose up -d</code>.",
      }
    case undefined:
      return {
        placeHtml: "in the place where you keep <code>MCP_AUTH_TOKEN</code>",
        applyHtml: `Apply the change:
    <ul class="plain">
      <li>Docker Compose: run <code>docker compose up -d</code>.</li>
      <li>The CLI: run <code>npx vault-cortex@latest restart</code>. ${CLI_DIR_NOTE}</li>
      <li><code>docker run</code>: remove the container and run your command again.</li>
    </ul>`,
      }
  }
}

/** What to do about a lost device or an unknown app, with the cases where signing
 *  apps out is not enough. */
const renderLostDeviceHelp = ({
  placeHtml,
  applyHtml,
  listNoteHtml,
  tokenNoteHtml,
}: SettingSteps): string => {
  return `<details>
  <summary>Lost a device? Unknown app?</summary>
  <ul class="plain">
    <li>Sign out its apps here. If you can't tell which they are, sign out every app that could be on it.</li>
    <li>If the device may have your MCP token, in a saved password or a config file, change <code>MCP_AUTH_TOKEN</code> to a new random value of at least ${MIN_UNGUESSABLE_TOKEN_LENGTH} characters. That signs everyone out.</li>
    <li>If it may have a secret from <code>MEMBER_SECRETS</code>, its own or another person's, replace that entry. Until then, an app can sign in with that secret again.${listNoteHtml ? ` ${listNoteHtml}` : ""}</li>
    <li>Then sign in again on the devices you keep.</li>
    <li>Apps that send <code>MCP_AUTH_TOKEN</code> themselves, such as scripts, aren't listed here. Only changing the token stops them.</li>
    <li>If you don't know an app, sign it out, and change the token or secret it was approved with.</li>
  </ul>
  <details>
    <summary>How to change a setting</summary>
    <ol>
      <li>Change it ${placeHtml}.</li>
      <li>${applyHtml}</li>
    </ol>
    ${tokenNoteHtml ? `<p>${tokenNoteHtml}</p>` : ""}
  </details>
</details>`
}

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
const renderCopyField = ({ value, label }: { value: string; label: string }): string => {
  return `<div class="copy"><code>${escapeHtml(value)}</code><button type="button" class="secondary" data-copy hidden aria-label="Copy ${escapeHtml(label)}">Copy</button></div>`
}

/** The page that shows a secret once, right after it was made. Beside the Copy
 *  buttons it has only the way back, because leaving the page loses the secret. */
export const renderNewSecretPage = ({
  pageId,
  name,
  secret,
  mcpUrl,
  memberNames,
  installMethod,
}: {
  pageId: string
  name: string
  secret: string
  /** The address the new person's app connects to. */
  mcpUrl: URL
  /** The names MEMBER_SECRETS had when the server started. */
  memberNames: ReadonlyArray<string>
  installMethod: InstallMethod | undefined
}): string => {
  const { placeHtml, applyHtml, listNoteHtml } = installMethodToSettingSteps(installMethod)
  const otherEntries =
    memberNames.length > 0
      ? `Keep the entries already there (${escapeHtml(formatNames(memberNames))}, and any you haven't applied yet), with a comma between entries. Leaving one out signs that person out.`
      : `If the setting already has entries, keep them, with a comma between entries.`
  return renderShell({
    bodyHtml: `<h1>Secret for ${escapeHtml(name)}</h1>
<p>You see it only now, because the server doesn't save it. If you lose it, make another.</p>
<ol>
  <li>Add this to <code>MEMBER_SECRETS</code> ${placeHtml}.
    ${renderCopyField({ value: `${name}:${secret}`, label: "the entry" })}
    <p class="hint">${[otherEntries, listNoteHtml].filter(Boolean).join(" ")}</p>
  </li>
  <li>${applyHtml}</li>
  <li>Connect the new app: add this address, and paste this secret when the app asks for approval. For another person, send them the address and the secret.
    <span class="label field-label">Address</span>
    ${renderCopyField({ value: mcpUrl.href, label: "the address" })}
    <span class="label field-label">Secret</span>
    ${renderCopyField({ value: secret, label: "the secret" })}
  </li>
</ol>
<form method="POST" action="${SIGN_INS_PAGE_PATH}">
  ${renderPageIdField(pageId)}
  <button type="submit" name="action" value="show_list" class="primary">Done, back to the apps</button>
</form>`,
    scripts: [COPY_SCRIPT],
  })
}

type AddMemberParams = {
  pageId: string
  /** The names MEMBER_SECRETS had when the server started. */
  memberNames: ReadonlyArray<string>
  canAddMembers: boolean
  /** Whether to say that only the server's own computer can open its address. */
  showLocalAddressNote: boolean
  installMethod: InstallMethod | undefined
}

const renderAddMember = ({
  pageId,
  memberNames,
  canAddMembers,
  showLocalAddressNote,
  installMethod,
}: AddMemberParams): string => {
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
  const cliNote =
    installMethod === "cli"
      ? `<p class="muted">You can also use the CLI: in the folder where you ran <code>init</code>, run <code>npx vault-cortex@latest member add alex-laptop</code>. ${CLI_DIR_NOTE} The command saves the entry, restarts the server and gives you the secret.</p>`
      : ""
  return `${heading}
<p>Each gets a secret to approve their own apps with, in place of your MCP token. They get full access to the vault.</p>
${localAddressNote}
${listedNames}
${cliNote}
<form method="POST" action="${SIGN_INS_PAGE_PATH}">
  ${renderPageIdField(pageId)}
  <label class="label" for="name">Name</label>
  <input type="text" id="name" name="name" placeholder="alex-laptop" required autocomplete="off" autocapitalize="off" spellcheck="false">
  <button type="submit" name="action" value="create_secret" class="primary" data-pressed="Creating…">Create secret</button>
</form>`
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

type SignInsPageParams = AddMemberParams & {
  signIns: ReadonlyArray<ListedSignIn>
  message?: PageMessage | undefined
}

export const renderSignInsPage = ({
  signIns,
  message,
  pageId,
  installMethod,
  ...addMemberParams
}: SignInsPageParams): string => {
  return renderShell({
    bodyHtml: `<h1>${TITLE}</h1>
${renderMessage(message)}
<p><a href="#add">Add a person or device</a></p>
${renderLostDeviceHelp(installMethodToSettingSteps(installMethod))}
${renderSignIns(signIns, pageId)}
${renderAddMember({ pageId, installMethod, ...addMemberParams })}`,
    scripts: [LOCAL_TIMES_SCRIPT, renderPressedButtonScript()],
  })
}
