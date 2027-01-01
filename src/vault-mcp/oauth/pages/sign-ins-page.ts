/** HTML for the dashboard's section where the owner sees which apps are signed in, signs
 *  them out and makes a secret for a new person or device. It is written for an
 *  Obsidian user on a phone. The dashboard draws the frame around it. */

import { DateTime, Duration } from "luxon"
import { escapeHtml } from "../../../utils/escape-html.js"
import { MIN_UNGUESSABLE_TOKEN_LENGTH } from "../../config.js"
import type { InstallMethod } from "../../config.js"
import { renderMessage, type PageMessage } from "../../http/utils/page-html.js"
import type { SignInDate } from "../db/sign-ins-store.js"
import { ACCESS_TOKEN_TTL_S } from "../sign-ins/access-tokens.js"
import { isAllowedMemberName } from "../owner-page/new-member-secret.js"
import type { MemberNameRefusal } from "../owner-page/new-member-secret.js"
import type { ListedSignIn } from "../sign-ins/active-sign-ins.js"
import { appNameToDisplayName } from "../utils/app-display-name.js"

export const SIGN_INS_TITLE = "Signed-in apps"

/** "Sign out selected" gets its colour, and stays in view, once an app is ticked. Until
 *  then there is nothing to press it for. A browser without :has() always shows the colour
 *  and keeps the button in view. */
export const SIGN_INS_STYLE = `
  .apps{list-style:none}
  .app{display:flex;gap:.85rem;padding:.8rem 0;border-top:1px solid #2e2e38;cursor:pointer}
  .app input{margin-top:.1rem}
  .app-text{flex:1;min-width:0}
  .app-name{display:block;font-size:1rem;font-weight:500;color:#fafafa;white-space:nowrap;overflow:hidden;text-overflow:ellipsis}
  .app-detail{display:block;font-size:.875rem;line-height:1.45;color:#a1a1aa}
  .sign-out:not(:has(:checked)) .primary{background:#27272a;color:#a1a1aa;box-shadow:inset 0 0 0 1px #3f3f4a}
  .bar{position:sticky;bottom:0;background:#1c1c22;border-top:1px solid #2e2e38;padding-bottom:.75rem;margin-bottom:1rem}
  .sign-out:not(:has(:checked)) .bar{position:static}
`

/** The name to show for an app whose own name is missing or has no visible
 *  character: the host of its metadata document's address, or its ID. */
const appIdToDisplayName = (appId: string): string => URL.parse(appId)?.host || appId

/** The app's name as the page shows it. */
const signInToAppName = ({ appId, appName }: ListedSignIn): string => {
  return appNameToDisplayName(appName ?? "") || appIdToDisplayName(appId)
}

/** A day in the server's time zone, which a script on the page changes to the visitor's. */
const renderDay = (time: DateTime): string => {
  const serverText = time.toLocaleString(DateTime.DATE_MED, { locale: "en" })
  return `<time datetime="${time.toUTC().toISO()}">${escapeHtml(serverText)}</time>`
}

const signInDateToText = ({ event, unixSeconds }: SignInDate): string => {
  const day = renderDay(DateTime.fromSeconds(unixSeconds))

  switch (event) {
    case "signed_in":
      return `Signed in ${day}`
    case "app_registered":
      return `App first connected ${day}`
  }
}

/** One app's row. An app in use renews its sign-in whenever its access token runs out.
 *  The row calls that "renewed", because a word like "active" makes an owner think that
 *  someone read their notes. */
const renderSignInRow = (signIn: ListedSignIn): string => {
  const renewedDay = renderDay(signIn.lastRenewedAt)
  const datesHtml = signIn.date
    ? `${signInDateToText(signIn.date)}, renewed ${renewedDay}`
    : `Renewed ${renewedDay}`
  const signInCountHtml =
    signIn.signInCount > 1
      ? `<span class="app-detail">${signIn.signInCount} sign-ins, signed out together</span>`
      : ""
  return `<li><label class="app">
      <input type="checkbox" name="sign_in_id" value="${escapeHtml(signIn.id)}">
      <span class="app-text">
        <span class="app-name">${escapeHtml(signInToAppName(signIn))}</span>
        <span class="app-detail">${datesHtml}</span>
        ${signInCountHtml}
      </span>
    </label></li>`
}

/** A part of the page that stays closed until the visitor opens it, or that the server
 *  sends open. It needs no script. */
const renderFold = ({
  id,
  className,
  summary,
  bodyHtml,
  isOpen = false,
}: {
  /** For a link to this part. */
  id?: string
  /** "button-fold" makes the line look like a button, for a job people come to do. */
  className?: "button-fold"
  summary: string
  bodyHtml: string
  isOpen?: boolean
}): string => {
  const attributes = [
    id ? ` id="${id}"` : "",
    className ? ` class="${className}"` : "",
    isOpen ? " open" : "",
  ].join("")
  return `<details${attributes}>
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
const renderCopyField = ({
  value,
  label,
  typedNext,
}: {
  value: string
  label: string
  /** A word for what the owner types after pasting. The style shows it, so neither Copy nor
   *  a selection takes it along. */
  typedNext?: string | undefined
}): string => {
  const typedNextAttribute = typedNext ? ` data-typed-next="${escapeHtml(typedNext)}"` : ""
  return `<div class="copy"><code${typedNextAttribute}>${escapeHtml(value)}</code><button type="button" class="secondary" data-copy hidden aria-label="Copy ${escapeHtml(label)}">Copy</button></div>`
}

/** How the owner changes a setting on their install. */
type SettingSteps = {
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
  /** What the owner types:
   *  - `line`: the setting's name and value, as in an `.env` file;
   *  - `value`: the value alone, where the host has a field of its own for the name;
   *  - `value_or_line`: the one or the other, on an install with both kinds of place. */
  typedAs: "line" | "value" | "value_or_line"
}

const ROTATE_TOKEN_GUIDE_URL =
  "https://github.com/aliasunder/vault-cortex/blob/main/DEPLOY.md#rotating-mcp_auth_token"

/** The local guide's steps for an `https` address and the setting that holds it. */
const SHARING_GUIDE_URL =
  "https://github.com/aliasunder/vault-cortex/blob/main/deploy/local/README.md#sharing-a-vault-with-several-people"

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
        placeHtml: "on your service's <strong>Environment</strong> tab on Render",
        applyHtml: "Save and deploy the change.",
        typedAs: "value",
      }
    case "railway":
      return {
        placeHtml: "on your service's <strong>Variables</strong> tab on Railway",
        applyHtml:
          "Apply the staged change: press <strong>Details</strong>, then <strong>Deploy</strong>.",
        listNoteHtml: `Railway doesn't show a sealed variable, so enter its whole list again. ${LOST_SECRETS_NOTE}`,
        typedAs: "value",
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
        listNoteHtml: `GitHub doesn't show a saved secret, so enter its whole list again. ${LOST_SECRETS_NOTE}`,
        tokenStepsHtml: `<p>It is kept in several places. Follow <a href="${ROTATE_TOKEN_GUIDE_URL}">Rotating <code>MCP_AUTH_TOKEN</code></a>.</p>`,
        typedAs: "value_or_line",
      }
    case "cli":
      return {
        placeHtml: `in the <code>.env</code> file in your <code>vault-cortex</code> folder, or in the folder you gave <code>init</code>, ${ON_THE_SERVER}`,
        applyHtml: `On that computer, in the folder where you ran <code>init</code>, run <code>npx vault-cortex@latest restart</code>. ${CLI_DIR_NOTE}`,
        typedAs: "line",
      }
    case "compose":
      return {
        placeHtml: `in the <code>.env</code> file next to your <code>docker-compose.yml</code>, ${ON_THE_SERVER}`,
        applyHtml: "In that folder, run <code>docker compose up -d</code>.",
        typedAs: "line",
      }
    case undefined:
      return {
        placeHtml: "where you keep your server's settings, on the computer that runs it",
        applyHtml: `Apply the change:
    <ul class="plain">
      <li>Docker Compose: run <code>docker compose up -d</code>.</li>
      <li>The CLI: run <code>npx vault-cortex@latest restart</code>. ${CLI_DIR_NOTE}</li>
      <li><code>docker run</code>: remove the container and run your command again.</li>
    </ul>`,
        typedAs: "line",
      }
  }
}

/** Shows how MEMBER_SECRETS reads with these entries. Docker Compose takes a
 *  line that holds only an entry as a setting of that name, and reports no error. */
const renderMembersSetting = (entries: string, typedAs: SettingSteps["typedAs"]): string => {
  const valueHtml = `<code>${escapeHtml(entries)}</code>`
  const lineHtml = `<code>${escapeHtml(`MEMBER_SECRETS=${entries}`)}</code>`

  switch (typedAs) {
    case "value":
      return valueHtml
    case "line":
      return lineHtml
    case "value_or_line":
      return `${valueHtml}, and in the <code>.env</code> file ${lineHtml}`
  }
}

const formatList = (items: ReadonlyArray<string>): string => {
  return new Intl.ListFormat("en").format(items)
}

/** The line that opens the steps for removing a person. Other text quotes it. */
const memberNameToRemovalSummary = (memberName: string): string => `How to remove ${memberName}`

/** The ID of a person's group on the list, for a link. The name is encoded, because an ID
 *  can't hold the space that a name can. */
const memberNameToGroupId = (memberName: string): string => {
  return `person-${encodeURIComponent(memberName)}`
}

const LOST_DEVICE_ID = "lost-device"
const UNKNOWN_APP_ID = "unknown-app"

/** The line that opens the steps for a new MCP token. Other text quotes it. */
const CHANGE_TOKEN_SUMMARY = "Change your MCP token"

/** What to do about a lost device. Signing out every browser comes last, because it also
 *  signs out the browser that shows these steps. */
const renderLostDeviceHelp = ({
  signOutPath,
  hasMembers,
  isOpen,
}: {
  signOutPath: string
  hasMembers: boolean
  isOpen: boolean
}): string => {
  const memberStep = hasMembers
    ? `
  <li>If its apps are listed under a person's or a device's name, remove that name too, above. Then add it again with a new secret.</li>`
    : ""
  return renderFold({
    id: LOST_DEVICE_ID,
    summary: "Lost a device?",
    isOpen,
    bodyHtml: `<ol class="short">
  <li>Sign out its apps, above. If you can't tell which they are, sign out every app that could be on it.</li>
  <li>If it uses Claude, log it out in your Claude account's settings too. Otherwise it gets back in the next time you approve Claude.</li>
  <li>If your MCP token could be on it, in a config file, in a password manager or saved as this dashboard's password, change the token too. That signs out every app and browser. “${CHANGE_TOKEN_SUMMARY}” below says how.</li>
  <li>If you set a <code>DASHBOARD_PASSWORD</code> and it could be saved on the device, change it too, in the same place as the token.</li>${memberStep}
  <li>Last, if you signed in to this dashboard on it and changed neither the token nor the password, sign out every browser, this one included.
    <form method="POST" action="${signOutPath}"><button type="submit" name="action" value="sign_out_everywhere" class="secondary wide" data-pressed="Signing out…">Sign out on every browser</button></form>
  </li>
</ol>`,
  })
}

const renderUnknownAppHelp = ({
  hasMembers,
  isOpen,
}: {
  hasMembers: boolean
  isOpen: boolean
}): string => {
  const advice = hasMembers
    ? `<p>Sign it out. Then:</p>
<ul class="plain">
  <li>If it was approved with your MCP token, someone else may have the token. Change it, below.</li>
  <li>If it was approved by a person, ask them. If they don't know it either, remove them, above.</li>
</ul>`
    : `<p>Sign it out. If you never approved it, someone else may have your MCP token. Change the token, below.</p>`
  return renderFold({ id: UNKNOWN_APP_ID, summary: "Don't know an app?", isOpen, bodyHtml: advice })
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

/** One of the CLI's `member` commands, with where to run it. */
const renderMemberCommand = ({
  command,
  typedNext,
  note,
}: {
  /** What follows `member`, such as `remove sam`. */
  command: string
  /** Shown after the command for what the owner types at its end (renderCopyField). */
  typedNext?: string
  /** What the command does, in a sentence. */
  note: string
}): string => {
  const runThis = typedNext ? "run this with the name in double quotes at the end" : "run this"
  const commandField = renderCopyField({
    value: `npx vault-cortex@latest member ${command}`,
    label: "the command",
    typedNext,
  })
  return `<p>On the computer that runs the server, in the folder where you ran <code>init</code> (the one that holds the <code>vault-cortex</code> folder), ${runThis}:</p>
${commandField}
<p class="hint">${note} ${CLI_DIR_NOTE}</p>`
}

/** How to remove one person, for the end of the list of their apps. */
const renderRemoveMember = ({
  memberName,
  memberNames,
  installMethod,
  isOpen,
}: {
  memberName: string
  /** The names MEMBER_SECRETS had when the server started. */
  memberNames: ReadonlyArray<string>
  installMethod: InstallMethod | undefined
  isOpen: boolean
}): string => {
  const { placeHtml, applyHtml, listNoteHtml } = installMethodToSettingSteps(installMethod)
  const deleteEntry = `Delete ${escapeHtml(memberName)} and the secret after it from <code>MEMBER_SECRETS</code> ${placeHtml}.`
  const otherEntriesNote =
    memberNames.length > 1 ? listNoteHtml : "If it is the only entry, delete the whole setting."
  const settingSteps = renderSettingSteps({
    changeHtml: [deleteEntry, otherEntriesNote].filter(Boolean).join(" "),
    applyHtml,
  })
  const editSteps = `${settingSteps}
<p>That signs out their apps.</p>`

  // A name typed into .env or given to `member add` can hold characters that a terminal reads
  // its own way, quotes or not. The CLI reads a name that starts with a hyphen as an option.
  const isSafeInCommand = isAllowedMemberName(memberName) && !memberName.startsWith("-")
  const quotedName = memberName.includes(" ") ? `"${memberName}"` : memberName
  const steps =
    installMethod === "cli" && isSafeInCommand
      ? renderMemberCommand({
          command: `remove ${quotedName}`,
          note: "It deletes the entry, restarts the server and signs out their apps.",
        })
      : editSteps

  return renderFold({
    summary: escapeHtml(memberNameToRemovalSummary(memberName)),
    isOpen,
    bodyHtml: `<p>Signing out their apps isn't enough, because their secret still works.</p>
${steps}`,
  })
}

/** The people whose secrets approved these apps, each once. */
const listApprovers = (signIns: ReadonlyArray<ListedSignIn>): string[] => {
  const approverNames = signIns
    .map(({ approvedBy }) => approvedBy)
    .filter((approvedBy) => approvedBy !== undefined)
  return [...new Set(approverNames)]
}

const renderAppRows = (signIns: ReadonlyArray<ListedSignIn>): string => {
  return `<ul class="apps">
    ${signIns.map(renderSignInRow).join("\n    ")}
  </ul>`
}

/** Whether any group of the list has two apps with the same name. */
const hasRepeatedApp = (signIns: ReadonlyArray<ListedSignIn>): boolean => {
  const approverAndAppKeys = signIns.map((signIn) => {
    return JSON.stringify([signIn.approvedBy, signInToAppName(signIn)])
  })
  return new Set(approverAndAppKeys).size < signIns.length
}

/** The page shows this beside an empty list too, because the owner could otherwise take that
 *  list to mean that nobody has access. */
const UNLISTED_APPS_NOTE =
  "An app that sends your MCP token itself, such as a script, isn't listed here."

/** The list, in groups by who approved the apps. An added person has a group even when no
 *  app of theirs is signed in, because their secret still gives access. While nobody is
 *  added, there is one list with no heading. */
const renderSignIns = ({
  signIns,
  sectionPath,
  memberNames,
  installMethod,
  memberNamesWithOpenSteps,
}: {
  signIns: ReadonlyArray<ListedSignIn>
  sectionPath: string
  memberNames: ReadonlyArray<string>
  installMethod: InstallMethod | undefined
  memberNamesWithOpenSteps: ReadonlyArray<string>
}): string => {
  const signInsByApprover = Map.groupBy(signIns, ({ approvedBy }) => approvedBy)

  // When the server starts, it ends the sign-ins of every name that MEMBER_SECRETS no longer
  // has, so each approver is in memberNames. If one isn't, its app must still show, or the
  // owner couldn't sign it out.
  const groupNames = [...new Set([...memberNames, ...listApprovers(signIns)])]
  const ownSignIns = signInsByApprover.get(undefined) ?? []
  const ownHeading = groupNames.length > 0 ? "<h2>Approved with your MCP token</h2>\n" : ""
  const ownGroup = ownSignIns.length > 0 ? `${ownHeading}${renderAppRows(ownSignIns)}` : ""

  /** One person's apps, then the steps for removing that person. */
  const renderMemberGroup = (memberName: string): string => {
    const memberSignIns = signInsByApprover.get(memberName) ?? []
    const appsHtml =
      memberSignIns.length > 0
        ? renderAppRows(memberSignIns)
        : `<p class="muted">No app signed in.</p>`
    const isOpen = memberNamesWithOpenSteps.includes(memberName)
    return `<h2 id="${memberNameToGroupId(memberName)}">Approved by ${escapeHtml(memberName)}</h2>
${appsHtml}
${renderRemoveMember({ memberName, memberNames, installMethod, isOpen })}`
  }

  const groupsHtml = [ownGroup, ...groupNames.map(renderMemberGroup)].filter(Boolean).join("\n")

  // With no app to tick there is nothing to send, so no form stands around the groups.
  if (signIns.length === 0) {
    return `${groupsHtml || "<p>No app is signed in.</p>"}
<p class="muted">${UNLISTED_APPS_NOTE}</p>`
  }

  const repeatedAppNote = hasRepeatedApp(signIns)
    ? " An app listed twice was approved twice, such as on two computers."
    : ""
  const renewalHours = Duration.fromObject({ seconds: ACCESS_TOKEN_TTL_S }).as("hours")
  return `<form method="POST" action="${sectionPath}" class="sign-out">
  ${groupsHtml}
  <div class="bar"><button type="submit" name="action" value="sign_out" class="primary" data-pressed="Signing out…">Sign out selected</button></div>
</form>
<p class="muted">A signed-out app loses access at once, and comes back only when someone approves it again. Claude's web, desktop and phone apps on one account sign out together.${repeatedAppNote}</p>
<p class="muted">“Renewed” means the app extended its sign-in, as an app in use does about every ${renewalHours} hours. It doesn't show whether anyone read your notes. ${UNLISTED_APPS_NOTE}</p>`
}

const renderChangeToken = ({
  hasMembers,
  installMethod,
}: {
  hasMembers: boolean
  installMethod: InstallMethod | undefined
}): string => {
  const { placeHtml, applyHtml, tokenStepsHtml } = installMethodToSettingSteps(installMethod)
  const steps =
    tokenStepsHtml ??
    renderSettingSteps({
      // Docker Compose reads a `$` or a leading quote in a .env value as syntax, so the new
      // token is only letters and digits.
      changeHtml: `Change <code>MCP_AUTH_TOKEN</code> ${placeHtml}. Use at least ${MIN_UNGUESSABLE_TOKEN_LENGTH} new random letters and digits, which a password manager can make.`,
      applyHtml,
    })
  const memberNote = hasMembers
    ? " Other people sign in again with their own secrets, which stay the same."
    : ""
  return renderFold({
    summary: CHANGE_TOKEN_SUMMARY,
    bodyHtml: `<p>This signs out every app and browser, so sign your apps in again with the new token on the devices you keep. It is also the only way to stop an app that sends the token itself, such as a script.${memberNote}</p>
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
  const approverNames = listApprovers(signedOut)
  const removeLinks = approverNames.map((approverName) => {
    return `<a href="#${memberNameToGroupId(approverName)}">remove ${escapeHtml(approverName)}</a>`
  })
  const stillApprove =
    approverNames.length > 0
      ? `${escapeHtml(formatList(approverNames))} can still approve apps, until you ${formatList(removeLinks)}.`
      : ""
  return [
    `Signed out ${escapeHtml(formatList(labelsWithCounts))}.`,
    stillApprove,
    `There is more to do if you <a href="#${LOST_DEVICE_ID}">lost a device</a> or <a href="#${UNKNOWN_APP_ID}">didn't know an app</a>.`,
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

/** The page that shows a secret once, right after it was made. Its card has the Copy buttons
 *  and the way back, and no other link, because leaving the page loses the secret. The way
 *  back sends the name, for the list to say what is still to do. */
export const renderNewSecretPage = ({
  sectionPath,
  name,
  secret,
  mcpUrl,
  showLocalAddressNote,
  memberNames,
  installMethod,
}: {
  sectionPath: string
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
  const { placeHtml, applyHtml, listNoteHtml, typedAs } = installMethodToSettingSteps(installMethod)
  const safeName = escapeHtml(name)
  const entriesExample = [...memberNames, name].map((entryName) => `${entryName}:…`).join(",")
  const settingHtml = renderMembersSetting(entriesExample, typedAs)
  const otherEntries =
    memberNames.length > 0
      ? `Keep the entries already there (${escapeHtml(formatList(memberNames))}, and any you haven't applied yet), so that it reads ${settingHtml}. Leaving one out signs that person out.`
      : `A first entry reads ${settingHtml}. If the setting already has entries, keep them, with a comma between entries.`

  // Two entries with one name stop the server from starting.
  const earlierEntry = `If there is one for ${safeName} from an earlier try, replace it.`
  const whereItConnects = showLocalAddressNote ? ", but only on the server's own computer" : ""
  const localAddressNote = showLocalAddressNote
    ? `
    <p class="hint">This address works only on the server's own computer.</p>`
    : ""
  return `<h1>Secret for ${safeName}</h1>
<p>You see it only now, because the server doesn't save it. If you reload, go back or lose it, make another. ${safeName} can connect once steps 1 and 2 are done${whereItConnects}.</p>
<ol>
  <li>Add this to <code>MEMBER_SECRETS</code> ${placeHtml}.
    ${renderCopyField({ value: `${name}:${secret}`, label: "the entry" })}
    <p class="hint">${[otherEntries, earlierEntry, listNoteHtml].filter(Boolean).join(" ")}</p>
  </li>
  <li>${applyHtml}</li>
  <li>Send the person this address and this secret privately, or use them on your own new device. In the app's settings, add the address as a connector or MCP server. Then paste the secret on the approval page that opens. The app then shows under “Approved by ${safeName}”, with the steps for removing ${safeName}.
    <span class="label field-label">Address</span>
    ${renderCopyField({ value: mcpUrl.href, label: "the address" })}${localAddressNote}
    <span class="label field-label">Secret</span>
    ${renderCopyField({ value: secret, label: "the secret" })}
  </li>
</ol>
<form method="POST" action="${sectionPath}">
  <input type="hidden" name="name" value="${safeName}">
  <button type="submit" name="action" value="show_list" class="primary" data-pressed="Opening…">Back to the apps</button>
</form>`
}

type RefusedName = Extract<LastAction, { kind: "name_refused" }>

const refusalToText = (refusal: MemberNameRefusal): string => {
  switch (refusal.status) {
    case "name_missing":
      return "Type a name first."
    case "name_not_allowed":
      return "A name can hold letters, digits, spaces, dots, hyphens and underscores."
    case "name_listed":
      return `${refusal.name} is added already. For a new secret, remove ${refusal.name} first, as “${memberNameToRemovalSummary(refusal.name)}” below says. Once the server has restarted, add them again.`
  }
}

/** The form that makes a secret. After a refused name it holds what was typed and puts
 *  the cursor there, which also brings the reason into view. */
const renderNameForm = ({
  sectionPath,
  refusedName,
}: {
  sectionPath: string
  refusedName: RefusedName | undefined
}): string => {
  const problem = refusedName
    ? `
  <div class="error" id="name-problem">${escapeHtml(refusalToText(refusedName.refusal))}</div>`
    : ""
  const refusedAttributes = refusedName
    ? ` value="${escapeHtml(refusedName.typedName)}" autofocus aria-invalid="true" aria-describedby="name-problem"`
    : ""
  return `<form method="POST" action="${sectionPath}">
  <label class="label" for="name">Name</label>${problem}
  <input type="text" id="name" name="name"${refusedAttributes} placeholder="alex" required autocomplete="off" autocapitalize="off" spellcheck="false">
  <button type="submit" name="action" value="create_secret" class="primary" data-pressed="Creating…">Create secret</button>
</form>`
}

type AddMemberParams = {
  /** Where the forms for the apps and for a new secret post to. */
  sectionPath: string
  canAddMembers: boolean
  /** Whether to say that only the server's own computer can open its address. */
  showLocalAddressNote: boolean
  installMethod: InstallMethod | undefined
}

const renderAddMember = ({
  sectionPath,
  canAddMembers,
  showLocalAddressNote,
  installMethod,
  refusedName,
}: AddMemberParams & { refusedName: RefusedName | undefined }): string => {
  const summary = "Add a person or device"

  if (!canAddMembers) {
    return renderFold({
      className: "button-fold",
      summary,
      bodyHtml: `<p>First set an <code>MCP_AUTH_TOKEN</code> of at least ${MIN_UNGUESSABLE_TOKEN_LENGTH} characters. The server doesn't start with a shorter one once other people have secrets.</p>`,
    })
  }

  const needsOpenForm = Boolean(refusedName)
  const nameForm = renderNameForm({ sectionPath, refusedName })
  const { placeHtml } = installMethodToSettingSteps(installMethod)
  const formSteps = `<p>You then add the new entry to <code>MEMBER_SECRETS</code> yourself, ${placeHtml}, and apply the change.</p>
${nameForm}`
  const commandThenForm = [
    renderMemberCommand({
      // The command ends before the name. With an example name in it, a pasted command would
      // add someone the owner didn't mean.
      command: "add ",
      typedNext: '"name"',
      note: "It makes the secret, restarts the server and shows the address and the secret to send.",
    }),
    renderFold({
      summary: "Make the secret here instead (more steps)",
      isOpen: needsOpenForm,
      bodyHtml: `<p>You then add the new entry to the <code>.env</code> file and restart the server yourself, ${ON_THE_SERVER}.</p>
${nameForm}`,
    }),
  ].join("\n")
  const bodyParts = [
    `<p>Each gets a secret, which is a password of their own for approving apps. Your MCP token stays with you, and you can remove one without the others. A secret gives full access to the vault. Make one for all of a person's devices, or one for a single device, such as <code>alex-laptop</code>.</p>`,
    showLocalAddressNote
      ? `<p>This server's address works only on its own computer. To connect another device, <a href="${SHARING_GUIDE_URL}">give the server an <code>https</code> address</a> first.</p>`
      : "",
    installMethod === "cli" ? commandThenForm : formSteps,
  ]
  return renderFold({
    className: "button-fold",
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
    });
  });
`

/** Browser code for the section's pages. */
export const SIGN_INS_SCRIPTS: ReadonlyArray<string> = [LOCAL_TIMES_SCRIPT, COPY_SCRIPT]

type SignInsPageParams = AddMemberParams & {
  /** The page that signs browsers out of the dashboard. */
  signOutPath: string
  /** The names MEMBER_SECRETS had when the server started. */
  memberNames: ReadonlyArray<string>
  signIns: ReadonlyArray<ListedSignIn>
  lastAction?: LastAction | undefined
}

/** The open page, in the order of what people need from it:
 *  1. who has access to the notes, and the first step for someone in a hurry;
 *  2. a button for adding someone, above the list because a long list would hide it;
 *  3. the apps, with the steps for removing each person under that person's apps;
 *  4. help for when something is wrong.
 *  A part starts closed unless the owner's last action needs it. */
export const renderSignInsPage = ({
  signIns,
  lastAction,
  sectionPath,
  signOutPath,
  memberNames,
  canAddMembers,
  showLocalAddressNote,
  installMethod,
}: SignInsPageParams): string => {
  const hasMembers = memberNames.length > 0
  const refusedName = lastAction?.kind === "name_refused" ? lastAction : undefined
  const signedOut = lastAction?.kind === "signed_out" ? lastAction.signedOut : []

  // The message after a sign-out links to the first two parts of the help, so they start open.
  // They are below the list, so the list stays in view.
  const isHelpOpen = signedOut.length > 0

  const memberLinks = memberNames.map((memberName) => {
    return `<a href="#${memberNameToGroupId(memberName)}">${escapeHtml(memberName)}</a>`
  })
  const lead = [
    "These apps have access to your notes.",
    hasMembers ? `${formatList(memberLinks)} can approve apps too.` : "",
    "If you lost a device, sign out every app that could be on it.",
  ]
    .filter(Boolean)
    .join(" ")

  // The message after a sign-out has the next step, so it stands alone.
  const needsLead = signIns.length > 0 && signedOut.length === 0
  const parts = [
    renderMessage(lastActionToMessage(lastAction)),
    needsLead ? `<p>${lead}</p>` : "",
    renderAddMember({
      sectionPath,
      canAddMembers,
      showLocalAddressNote,
      installMethod,
      refusedName,
    }),
    renderSignIns({
      signIns,
      sectionPath,
      memberNames,
      installMethod,
      // A person's secret still works after their app is signed out.
      memberNamesWithOpenSteps: listApprovers(signedOut),
    }),
    `<h2>Something wrong?</h2>
<div class="folds">
${renderLostDeviceHelp({ signOutPath, hasMembers, isOpen: isHelpOpen })}
${renderUnknownAppHelp({ hasMembers, isOpen: isHelpOpen })}
${renderChangeToken({ hasMembers, installMethod })}
</div>`,
  ]
  return `<h1>${SIGN_INS_TITLE}</h1>
${parts.filter(Boolean).join("\n")}`
}
