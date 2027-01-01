import { escapeHtml } from "../../../utils/escape-html.js"
import { renderMessage, renderTokenInput } from "../../http/utils/page-html.js"

/** Why the sign-in page shows again. */
export type SignInReason =
  | "wrong_password"
  | "too_many_wrong_passwords"
  | "session_ended"
  /** A form came without a session that counts. */
  | "form_not_carried_out"

const reasonToText = (reason: SignInReason): string => {
  switch (reason) {
    case "wrong_password":
      return "The password was wrong. Try again. If you set a DASHBOARD_PASSWORD, only that one opens the dashboard. A person's own secret never does."
    case "too_many_wrong_passwords":
      return "Too many wrong passwords. Wait a minute, then try again."
    case "session_ended":
      return "Your sign-in on this browser has ended. Sign in again."
    case "form_not_carried_out":
      return "Nothing was done, because you are not signed in. Sign in, then try again."
  }
}

/** The page inside the card. It is the same at every address and for every visitor, so it
 *  says nothing about the installation. Its form names no address, and so posts to the one
 *  that was asked for, with what stands after its `?`. */
export const renderSignInPage = ({
  serverOrigin,
  noticesHtml,
  reason,
}: {
  /** PUBLIC_URL's origin, for OWN_ADDRESS_SCRIPT (utils/dashboard-html.ts). */
  serverOrigin: string
  /** For a browser that can keep no session (session-transport.ts). */
  noticesHtml: string
  reason: SignInReason | undefined
}): string => {
  const message = reason
    ? renderMessage({ tone: "error", html: escapeHtml(reasonToText(reason)) })
    : ""
  return `<h1>Vault Cortex dashboard</h1>
${message}${noticesHtml}
<form method="POST" data-server-origin="${escapeHtml(serverOrigin)}">
  <label class="label" for="password">Password</label>
  ${renderTokenInput({ name: "password", id: "password" })}
  <div class="hint">Your <code>DASHBOARD_PASSWORD</code> if you set one, otherwise your <code>MCP_AUTH_TOKEN</code>.</div>
  <label class="check"><input type="checkbox" name="stay_signed_in" value="yes">Stay signed in on this browser</label>
  <div class="hint">Ticked, you stay signed in until 30 days pass without a visit. Otherwise it is 30 minutes. Don't tick it on a shared computer.</div>
  <button type="submit" class="primary" data-pressed="Signing in…">Sign in</button>
</form>`
}
