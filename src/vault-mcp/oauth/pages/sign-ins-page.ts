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
import type { MemberNameRefusal } from "../owner-page/new-member-secret.js"
import type { ListedSignIn } from "../sign-ins/active-sign-ins.js"
import { appNameToDisplayName } from "../utils/app-display-name.js"

/** Where the page is, and where every form on it posts to. */
export const SIGN_INS_PAGE_PATH = "/oauth/sign-ins"

const TITLE = "Signed-in apps"

/** The text fields, the buttons and the lines that open a fold are at least 44px high,
 *  so a finger hits them. */
const STYLE = `
  *{box-sizing:border-box;margin:0;padding:0}
  :root{color-scheme:dark}
  body{font-family:system-ui,-apple-system,sans-serif;background:#0f1117;color:#e4e4e7;display:flex;justify-content:center;align-items:flex-start;min-height:100vh;padding:1rem}
  .card{background:#1c1c22;border:1px solid #2e2e38;border-radius:12px;padding:1.5rem 1.25rem;max-width:520px;width:100%;overflow-wrap:anywhere}
  h1{font-size:1.25rem;margin-bottom:1rem;color:#fafafa}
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
  .copy code{flex:1;min-width:0;padding:.6rem .75rem;background:#0f1117;border:1px solid #3f3f4a;border-radius:6px;user-select:all;-webkit-user-select:all}
  [hidden]{display:none}
  details{border-top:1px solid #2e2e38}
  details+p{border-top:1px solid #2e2e38;padding-top:1rem}
  summary{cursor:pointer;padding:.7rem 0;color:#a5b4fc;font-size:.95rem;line-height:1.5}
  details .copy+.hint{margin-bottom:1rem}
  details form{margin-bottom:1.25rem}
`

/** Every page gets FORGET_FORM_SCRIPT, because a reload that sent the last form again
 *  would open the list with a token typed earlier, or make another secret. */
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

/** What the server tells the owner above the page. */
type PageMessage = { tone: "notice" | "error"; html: string }

const renderMessage = (message: PageMessage | undefined): string => {
  if (!message) return ""
  return `<div class="${message.tone}" role="status">${message.html}</div>`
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
 *  Its form sends no page ID (renderPageIdField), which is how the server tells it from
 *  an open page's forms. */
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
${renderMessage(error ? { tone: "error", html: escapeHtml(error) } : undefined)}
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

/** One app's row. A check-in is the page's word for a renewal of the sign-in, which an
 *  app in use makes when its access token runs out. */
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
  return `<p class="muted">An app in use checks in about every ${checkInHours} hours. A check-in doesn't show whether anyone read your notes. The server doesn't know which device an app is on. Claude's web, desktop and phone apps on one account sign out together.</p>
<form method="POST" action="${SIGN_INS_PAGE_PATH}">
  ${renderPageIdField(pageId)}
  <ul class="apps">
    ${signIns.map(renderSignInRow).join("\n    ")}
  </ul>
  <div class="bar"><button type="submit" name="action" value="sign_out" class="primary" data-pressed="Signing out…">Sign out selected</button></div>
</form>
<p class="muted">A signed-out app loses access at once, and comes back only when someone approves it again.</p>`
}

/** A part of the page that stays closed until the visitor opens it, or that the server
 *  sends open. It needs no script. */
const renderFold = ({
  id,
  summary,
  bodyHtml,
  isOpen = false,
}: {
  /** For a link to this part. */
  id?: string
  summary: string
  bodyHtml: string
  isOpen?: boolean
}): string => {
  return `<details${id ? ` id="${id}"` : ""}${isOpen ? " open" : ""}>
<summary>${summary}</summary>
${bodyHtml}
</details>`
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

/** How the owner changes a setting on their install. */
type SettingSteps = {
  /** Where the owner has to be to change a setting, to end a sentence. */
  whereToChange: string
  /** Where the setting is kept, to follow its name in a sentence. */
  placeHtml: string
  /** The step that puts a changed setting into effect, for inside an `<li>`. It can hold
   *  a list and a paragraph. */
  applyHtml: string
  /** For an install that can hide a saved value. The owner can't edit MEMBER_SECRETS
   *  there and has to enter the whole list again. */
  listNoteHtml?: string
  /** For an install where changing MCP_AUTH_TOKEN takes other steps than these. */
  tokenStepsHtml?: string
}

const ROTATE_TOKEN_GUIDE_URL =
  "https://github.com/aliasunder/vault-cortex/blob/main/DEPLOY.md#rotating-mcp_auth_token"

/** Without `--dir`, every CLI command changes the install in ./vault-cortex, which on
 *  a computer with several installs can be another server. */
const CLI_DIR_NOTE =
  "If you gave <code>init</code> another folder, add <code>--dir</code> with that folder."

const ON_THE_SERVER = "on the computer that runs the server"

/** What to do about a hidden list when the other secrets in it are lost. The page can't
 *  make a new one for a name the server still has. */
const LOST_SECRETS_NOTE =
  "If you no longer have someone's secret, leave them out and make them a new one afterwards."

const installMethodToSettingSteps = (installMethod: InstallMethod | undefined): SettingSteps => {
  switch (installMethod) {
    case "render":
      return {
        whereToChange: "on Render",
        placeHtml: "on your service's <strong>Environment</strong> tab on Render",
        applyHtml: "Save and deploy the change.",
      }
    case "railway":
      return {
        whereToChange: "on Railway",
        placeHtml: "on your service's <strong>Variables</strong> tab on Railway",
        applyHtml:
          "Apply the staged change: press <strong>Details</strong>, then <strong>Deploy</strong>.",
        listNoteHtml: `Railway doesn't show a sealed variable, so enter its whole list again. ${LOST_SECRETS_NOTE}`,
      }
    case "aws":
      return {
        whereToChange: "where you deploy the server from",
        placeHtml:
          "in your GitHub repository's Actions secrets, or in <code>~/.config/vault-cortex/.env</code> if you deploy from your computer",
        applyHtml: `Deploy the change:
    <ul class="plain">
      <li>From GitHub: run the <strong>Force Deploy</strong> workflow.</li>
      <li>From your computer: run <code>npm run lightsail:up</code>.</li>
    </ul>
    <p class="hint">If you deploy both ways, change it in both places. Otherwise the next deploy from the other one brings the old value back.</p>`,
        listNoteHtml: `GitHub doesn't show a saved secret, so enter its whole list again. ${LOST_SECRETS_NOTE}`,
        tokenStepsHtml: `<p>It is kept in several places. Follow <a href="${ROTATE_TOKEN_GUIDE_URL}">Rotating <code>MCP_AUTH_TOKEN</code></a>.</p>`,
      }
    case "cli":
      return {
        whereToChange: ON_THE_SERVER,
        placeHtml: `in the <code>.env</code> file in your <code>vault-cortex</code> folder, or in the folder you gave <code>init</code>, ${ON_THE_SERVER}`,
        applyHtml: `On that computer, in the folder where you ran <code>init</code>, run <code>npx vault-cortex@latest restart</code>. ${CLI_DIR_NOTE}`,
      }
    case "compose":
      return {
        whereToChange: ON_THE_SERVER,
        placeHtml: `in the <code>.env</code> file next to your <code>docker-compose.yml</code>, ${ON_THE_SERVER}`,
        applyHtml: "In that folder, run <code>docker compose up -d</code>.",
      }
    case undefined:
      return {
        whereToChange: ON_THE_SERVER,
        placeHtml: "where you keep your server's settings, on the computer that runs it",
        applyHtml: `Apply the change:
    <ul class="plain">
      <li>Docker Compose: run <code>docker compose up -d</code>.</li>
      <li>The CLI: run <code>npx vault-cortex@latest restart</code>. ${CLI_DIR_NOTE}</li>
      <li><code>docker run</code>: remove the container and run your command again.</li>
    </ul>`,
      }
  }
}

const formatNames = (names: ReadonlyArray<string>): string => {
  return new Intl.ListFormat("en").format(names)
}

/** What to do about a lost device. The first step is the one this page can do. */
const renderLostDeviceHelp = ({
  hasMembers,
  installMethod,
  isOpen,
}: {
  hasMembers: boolean
  installMethod: InstallMethod | undefined
  isOpen: boolean
}): string => {
  const { whereToChange } = installMethodToSettingSteps(installMethod)
  const memberStep = hasMembers
    ? `
  <li>If its apps were approved by a name, remove that name too, as “Remove a person or device” below says. Then add it again with a new secret.</li>`
    : ""
  return renderFold({
    summary: "Lost a device?",
    isOpen,
    bodyHtml: `<ol class="short">
  <li>Sign out its apps, below. If you can't tell which they are, sign out every app that could be on it.</li>
  <li>If it uses Claude, log it out in your Claude account's settings too. Otherwise it gets back in the next time you approve Claude.</li>
  <li>If someone could read your MCP token on it, in a config file or an unlocked password manager, change the token too, ${whereToChange}. “Change your MCP token” below says how.</li>${memberStep}
</ol>`,
  })
}

const renderUnknownAppHelp = (hasMembers: boolean): string => {
  const advice = hasMembers
    ? "If its line names a person, ask them. If nobody knows it, someone else may have what it was approved with. Change your MCP token or remove that person, below."
    : "If you never approved it, someone else may have your MCP token. Change the token, below."
  return renderFold({
    summary: "Don't know an app?",
    bodyHtml: `<p>Sign it out. ${advice}</p>`,
  })
}

/** The steps for changing a setting where the install keeps it. */
const renderSettingSteps = ({
  changeHtml,
  applyHtml,
}: {
  changeHtml: string
  applyHtml: string
}): string => {
  return `<ol class="short">
  <li>${changeHtml}</li>
  <li>${applyHtml}</li>
</ol>`
}

/** A CLI command about one person. It ends before the name, which the owner types after
 *  pasting it, so it ends with a space too. With an example name in it, a pasted command
 *  would add or remove someone the owner didn't mean. */
const renderMemberCommand = ({
  command,
  outcome,
}: {
  command: "add" | "remove"
  /** What the command does, in a sentence. */
  outcome: string
}): string => {
  return `<p>On the computer that runs the server, in the folder where you ran <code>init</code> (the one that holds the <code>vault-cortex</code> folder), run this with the name at the end:</p>
${renderCopyField({ value: `npx vault-cortex@latest member ${command} `, label: "the command" })}
<p class="hint">${outcome} Put a name with a space in quotes. ${CLI_DIR_NOTE}</p>`
}

/** The ID of the part renderRemoveMember makes. The message after a sign-out links to
 *  it. */
const REMOVE_MEMBER_ID = "remove-member"

const renderRemoveMember = ({
  memberNames,
  installMethod,
  isOpen,
}: {
  /** The names MEMBER_SECRETS had when the server started, at least one. */
  memberNames: ReadonlyArray<string>
  installMethod: InstallMethod | undefined
  isOpen: boolean
}): string => {
  const { placeHtml, applyHtml, listNoteHtml } = installMethodToSettingSteps(installMethod)
  const deleteEntry = `Delete their name and the secret after it from <code>MEMBER_SECRETS</code> ${placeHtml}.`
  const otherEntriesNote =
    memberNames.length > 1 ? listNoteHtml : "If it is the only entry, delete the whole setting."
  const steps =
    installMethod === "cli"
      ? renderMemberCommand({
          command: "remove",
          outcome: "It deletes the entry, restarts the server and signs out their apps.",
        })
      : `${renderSettingSteps({
          changeHtml: [deleteEntry, otherEntriesNote].filter(Boolean).join(" "),
          applyHtml,
        })}
<p>That signs out their apps.</p>`
  return renderFold({
    id: REMOVE_MEMBER_ID,
    summary: "Remove a person or device",
    isOpen,
    bodyHtml: `<p>Added: ${escapeHtml(formatNames(memberNames))}. Signing out their apps isn't enough, because their secret still works.</p>
${steps}`,
  })
}

const renderChangeToken = (installMethod: InstallMethod | undefined): string => {
  const { placeHtml, applyHtml, tokenStepsHtml } = installMethodToSettingSteps(installMethod)
  const steps =
    tokenStepsHtml ??
    renderSettingSteps({
      changeHtml: `Change <code>MCP_AUTH_TOKEN</code> ${placeHtml}. Use at least ${MIN_UNGUESSABLE_TOKEN_LENGTH} new random letters and digits, which a password manager can make.`,
      applyHtml,
    })
  return renderFold({
    summary: "Change your MCP token",
    bodyHtml: `<p>This signs everyone out, so sign in again with the new token on the devices you keep. It is also the only way to stop an app that sends the token itself, such as a script. Those aren't listed here.</p>
${steps}`,
  })
}

/** What the owner did last on the open page. */
export type LastAction =
  | { kind: "signed_out"; signedOut: ReadonlyArray<ListedSignIn> }
  | { kind: "nothing_ticked" }
  | { kind: "name_refused"; typedName: string; refusal: MemberNameRefusal }
  /** They came back from the page with a new secret, whose entry still has to be added. */
  | { kind: "secret_shown"; name: string }

const signedOutToHtml = (signedOut: ReadonlyArray<ListedSignIn>): string => {
  // Another copy of the page, or the app itself, may have signed it out before.
  if (signedOut.length === 0) return "Already signed out."
  const signInsByLabel = Map.groupBy(signedOut, (signIn) => {
    const appName = signInToAppName(signIn)
    return signIn.approvedBy ? `${appName} (approved by ${signIn.approvedBy})` : appName
  })
  const labelsWithCounts = [...signInsByLabel].map(([label, signInsOfLabel]) => {
    const endedCount = signInsOfLabel.reduce((sum, { signInCount }) => sum + signInCount, 0)
    return endedCount > 1 ? `${endedCount} sign-ins of ${label}` : label
  })
  const approverNames = signedOut
    .map(({ approvedBy }) => approvedBy)
    .filter((approvedBy) => approvedBy !== undefined)
  const uniqueApproverNames = [...new Set(approverNames)]
  const stillApprove =
    uniqueApproverNames.length > 0
      ? `${escapeHtml(formatNames(uniqueApproverNames))} can still approve apps, until you <a href="#${REMOVE_MEMBER_ID}">remove them</a>.`
      : ""
  return [
    `Signed out ${escapeHtml(formatNames(labelsWithCounts))}.`,
    stillApprove,
    "If you lost a device, “Lost a device?” says what else to do.",
  ]
    .filter(Boolean)
    .join(" ")
}

/** The message above the page. A refused name has its message beside the field. */
const lastActionToMessage = (lastAction: LastAction | undefined): PageMessage | undefined => {
  switch (lastAction?.kind) {
    case "signed_out":
      return { tone: "notice", html: signedOutToHtml(lastAction.signedOut) }
    case "nothing_ticked":
      return { tone: "error", html: "Tick the apps to sign out first." }
    case "secret_shown":
      return {
        tone: "notice",
        html: `${escapeHtml(lastAction.name)} can connect once you have added the entry and applied the change.`,
      }
    case "name_refused":
    case undefined:
      return undefined
  }
}

/** The page that shows a secret once, right after it was made. Beside the Copy
 *  buttons it has only the way back, because leaving the page loses the secret. The way
 *  back sends the name, for the list to say what is still to do. */
export const renderNewSecretPage = ({
  pageId,
  name,
  secret,
  mcpUrl,
  showLocalAddressNote,
  memberNames,
  installMethod,
}: {
  pageId: string
  name: string
  secret: string
  /** The address the new person's app connects to. */
  mcpUrl: URL
  /** Whether to say that only the server's own computer can open its address. */
  showLocalAddressNote: boolean
  /** The names MEMBER_SECRETS had when the server started. */
  memberNames: ReadonlyArray<string>
  installMethod: InstallMethod | undefined
}): string => {
  const { placeHtml, applyHtml, listNoteHtml } = installMethodToSettingSteps(installMethod)
  const safeName = escapeHtml(name)
  const settingExample = [...memberNames, name].map((entryName) => `${entryName}:…`).join(",")
  const otherEntries =
    memberNames.length > 0
      ? `Keep the entries already there (${escapeHtml(formatNames(memberNames))}, and any you haven't applied yet), so that it reads <code>${escapeHtml(settingExample)}</code>. Leaving one out signs that person out.`
      : `If the setting already has entries, keep them, with a comma between entries.`
  // Two entries with one name stop the server from starting.
  const earlierEntry = `If there is one for ${safeName} from an earlier try, replace it.`
  const localAddressNote = showLocalAddressNote
    ? `
    <p class="hint">This address works only on the server's own computer.</p>`
    : ""
  return renderShell({
    bodyHtml: `<h1>Secret for ${safeName}</h1>
<p>You see it only now, because the server doesn't save it. If you reload, go back or lose it, make another. ${safeName} can connect once steps 1 and 2 are done.</p>
<ol>
  <li>Add this to <code>MEMBER_SECRETS</code> ${placeHtml}.
    ${renderCopyField({ value: `${name}:${secret}`, label: "the entry" })}
    <p class="hint">${[otherEntries, earlierEntry, listNoteHtml].filter(Boolean).join(" ")}</p>
  </li>
  <li>${applyHtml}</li>
  <li>Send the person this address and this secret, or use them on your own new device. In the app's settings, add the address as a connector or MCP server. Then paste the secret on the approval page that opens. The app shows in the list as “Approved by ${safeName}”.
    <span class="label field-label">Address</span>
    ${renderCopyField({ value: mcpUrl.href, label: "the address" })}${localAddressNote}
    <span class="label field-label">Secret</span>
    ${renderCopyField({ value: secret, label: "the secret" })}
  </li>
</ol>
<form method="POST" action="${SIGN_INS_PAGE_PATH}">
  ${renderPageIdField(pageId)}
  <input type="hidden" name="name" value="${safeName}">
  <button type="submit" name="action" value="show_list" class="primary">Back to the apps</button>
</form>`,
    scripts: [COPY_SCRIPT],
  })
}

type RefusedName = Extract<LastAction, { kind: "name_refused" }>

const refusalToText = (refusal: MemberNameRefusal): string => {
  switch (refusal.status) {
    case "name_missing":
      return "Type a name first."
    case "name_not_allowed":
      return "A name can hold letters, digits, spaces, dots, hyphens and underscores."
    case "name_listed":
      return `${refusal.name} is added already. For a new secret, remove ${refusal.name} first, as “Remove a person or device” below says. Once the server has restarted, add them again.`
  }
}

/** The form that makes a secret. After a refused name it holds what was typed and puts
 *  the cursor there, which also brings the reason into view. */
const renderNameForm = ({
  pageId,
  refusedName,
}: {
  pageId: string
  refusedName: RefusedName | undefined
}): string => {
  const problem = refusedName
    ? `
  <div class="error" id="name-problem">${escapeHtml(refusalToText(refusedName.refusal))}</div>`
    : ""
  const refusedAttributes = refusedName
    ? ` value="${escapeHtml(refusedName.typedName)}" autofocus aria-invalid="true" aria-describedby="name-problem"`
    : ""
  return `<form method="POST" action="${SIGN_INS_PAGE_PATH}">
  ${renderPageIdField(pageId)}
  <label class="label" for="name">Name</label>${problem}
  <input type="text" id="name" name="name"${refusedAttributes} placeholder="alex" required autocomplete="off" autocapitalize="off" spellcheck="false">
  <button type="submit" name="action" value="create_secret" class="primary" data-pressed="Creating…">Create secret</button>
</form>`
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
  refusedName,
}: AddMemberParams & { refusedName: RefusedName | undefined }): string => {
  const summary = "Add a person or device"

  if (!canAddMembers) {
    return renderFold({
      summary,
      bodyHtml: `<p>First set an <code>MCP_AUTH_TOKEN</code> of at least ${MIN_UNGUESSABLE_TOKEN_LENGTH} characters. The server doesn't start with a shorter one once other people have secrets.</p>`,
    })
  }
  const needsOpenForm = Boolean(refusedName)
  const nameForm = renderNameForm({ pageId, refusedName })
  const { placeHtml } = installMethodToSettingSteps(installMethod)
  const formSteps = `<p>You then add the new entry to <code>MEMBER_SECRETS</code> yourself, ${placeHtml}, and apply the change.</p>
${nameForm}`
  const commandThenForm = [
    renderMemberCommand({
      command: "add",
      outcome: "It saves the entry, restarts the server and shows what to send.",
    }),
    renderFold({
      summary: "Make the secret here instead (more steps)",
      isOpen: needsOpenForm,
      bodyHtml: `<p>You then add the new entry to the <code>.env</code> file and restart the server yourself, ${ON_THE_SERVER}.</p>
${nameForm}`,
    }),
  ].join("\n")
  const bodyParts = [
    `<p>Each gets a secret of their own to approve apps with, so your MCP token stays with you and you can remove one without the others. A secret gives full access to the vault. Make one for all of a person's devices, or one for a single device, such as <code>alex-laptop</code>.</p>`,
    showLocalAddressNote
      ? `<p>This server's address works only on its own computer. To connect another device, give the server an <code>https</code> address first.</p>`
      : "",
    memberNames.length > 0 ? `<p>Added already: ${escapeHtml(formatNames(memberNames))}.</p>` : "",
    installMethod === "cli" ? commandThenForm : formSteps,
  ]
  return renderFold({
    summary,
    bodyHtml: bodyParts.filter(Boolean).join("\n"),
    isOpen: needsOpenForm,
  })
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
  lastAction?: LastAction | undefined
}

/** The open page: the list, with every other job closed until the owner opens it.
 *  “Lost a device?” and “Add a person or device” are above the list, because people come
 *  for those and a long list would hide them. */
export const renderSignInsPage = ({
  signIns,
  lastAction,
  pageId,
  memberNames,
  canAddMembers,
  showLocalAddressNote,
  installMethod,
}: SignInsPageParams): string => {
  const hasMembers = memberNames.length > 0
  const refusedName = lastAction?.kind === "name_refused" ? lastAction : undefined
  const signedOut = lastAction?.kind === "signed_out" ? lastAction.signedOut : []
  // Signing an app out leaves the token or secret that approved it working, so the page
  // opens the part about that one.
  const signedOutOwnApp = signedOut.some(({ approvedBy }) => !approvedBy)
  const signedOutMemberApp = signedOut.some(({ approvedBy }) => Boolean(approvedBy))
  const removeMember = hasMembers
    ? renderRemoveMember({ memberNames, installMethod, isOpen: signedOutMemberApp })
    : ""
  const parts = [
    renderMessage(lastActionToMessage(lastAction)),
    renderLostDeviceHelp({ hasMembers, installMethod, isOpen: signedOutOwnApp }),
    renderAddMember({
      pageId,
      memberNames,
      canAddMembers,
      showLocalAddressNote,
      installMethod,
      refusedName,
    }),
    renderSignIns(signIns, pageId),
    renderUnknownAppHelp(hasMembers),
    removeMember,
    renderChangeToken(installMethod),
  ]
  return renderShell({
    bodyHtml: `<h1>${TITLE}</h1>
${parts.filter(Boolean).join("\n")}`,
    scripts: [LOCAL_TIMES_SCRIPT, COPY_SCRIPT, renderPressedButtonScript()],
  })
}
