/** HTML for the /setup flow — the first page a one-click deploy shows, so
 *  it is written for an Obsidian user with no terminal: what to enter, where
 *  the MCP token comes from, and what happens next. Same visual shell as the
 *  OAuth consent page. */

import { escapeHtml } from "../../../utils/escape-html.js"
import { FORGET_FORM_SCRIPT, renderPressedButtonScript } from "../../http/utils/form-scripts.js"
import { renderPageShell, renderTokenInput } from "../../http/utils/page-html.js"
import { REQUEST_TIMEOUT_MS } from "../clients/obsidian-api.js"
import { NEWEST_SUPPORTED_ENCRYPTION_VERSION } from "../utils/vault-key.js"
import type { PreflightProblem } from "../vault-preflight.js"

/** The container hosting platforms whose dashboards the page can name.
 *  Undefined means unknown, and the copy falls back to "your deployment's
 *  settings". */
export type HostingPlatform = "render" | "railway"

/** Where the reader finds the deployment's settings, as a noun phrase that
 *  slots after "from", "in", or "to". The platform phrases use each deploy
 *  guide's exact tab name so the page and the guide agree. */
export const settingsLocation = (hostingPlatform: HostingPlatform | undefined): string => {
  if (hostingPlatform === "render") return "the service's Environment tab on Render"
  if (hostingPlatform === "railway") return "the service's Variables tab on Railway"
  return "your deployment's settings"
}

export type SetupView =
  | {
      kind: "sign-in"
      error?: string | undefined
      /** The saved login kept failing at boot — say so above the form. */
      savedLoginFailed: boolean
      /** The page arrived over plain HTTP from a non-local address. */
      insecureTransport: boolean
      hostingPlatform?: HostingPlatform | undefined
    }
  | {
      kind: "mfa"
      pendingSignInId: string
      /** What was wrong with the code entered before; undefined on the first ask. */
      error?: string | undefined
    }
  | {
      kind: "blocked"
      accountEmail: string
      problem: PreflightProblem
      hostingPlatform?: HostingPlatform | undefined
    }
  | {
      kind: "restarting"
      accountEmail: string
      /** The server's own address; undefined when PUBLIC_URL is not set. */
      publicUrl: URL | undefined
      hostingPlatform?: HostingPlatform | undefined
    }
  | { kind: "rate-limited" }
  /** The full server's answer, from server.ts. The setup server sends the others. */
  | { kind: "configured" }

const STYLE = `
  *{box-sizing:border-box;margin:0;padding:0}
  body{font-family:system-ui,-apple-system,sans-serif;background:#0f1117;color:#e4e4e7;display:flex;justify-content:center;align-items:center;min-height:100vh;padding:1rem}
  .card{background:#1c1c22;border:1px solid #2e2e38;border-radius:12px;padding:2rem;max-width:460px;width:100%}
  [hidden]{display:none}
  h1{font-size:1.25rem;margin-bottom:1rem;color:#fafafa}
  p{font-size:.9rem;line-height:1.5;margin-bottom:1rem;color:#d4d4d8}
  p.muted{color:#a1a1aa;font-size:.85rem}
  code{font-family:ui-monospace,SFMono-Regular,Menlo,monospace;font-size:.85rem;color:#fafafa;overflow-wrap:anywhere}
  code.address{display:block;padding:.6rem .75rem;background:#0f1117;border:1px solid #2e2e38;border-radius:6px;user-select:all;-webkit-user-select:all}
  a.guide{display:inline-block;padding:.6rem 0;color:#a5b4fc}
  ul{padding-left:1.25rem;margin-bottom:1rem;font-size:.9rem;line-height:1.5}
  .field{margin-bottom:1rem}
  .label{display:block;font-size:.75rem;color:#a1a1aa;text-transform:uppercase;letter-spacing:.05em;margin-bottom:.25rem}
  .hint{font-size:.8rem;color:#a1a1aa;margin-top:.25rem}
  input{width:100%;min-height:44px;padding:.6rem .75rem;background:#0f1117;border:1px solid #2e2e38;border-radius:6px;color:#fafafa;font-size:1rem}
  input:focus{outline:none;border-color:#6366f1}
  .token-input{display:flex;gap:.5rem}
  .token-input input{flex:1;min-width:0;font-family:ui-monospace,SFMono-Regular,Menlo,monospace}
  .reveal{flex:0 0 auto;padding:0 .75rem;background:#27272a;border:1px solid #2e2e38;border-radius:6px;color:#a1a1aa;font-size:.8rem;cursor:pointer}
  .reveal:hover{background:#2e2e38;color:#e4e4e7}
  .primary{display:block;width:100%;min-height:44px;padding:.6rem 1rem;border:none;border-radius:6px;font-size:1rem;line-height:1.5;text-align:center;text-decoration:none;cursor:pointer;font-weight:500;background:#6366f1;color:#fff;margin-top:.5rem}
  .primary:hover{background:#4f46e5}
  .sent button{opacity:.6;cursor:default}
  .error{background:#7f1d1d;border:1px solid #991b1b;color:#fca5a5;padding:.5rem .75rem;border-radius:6px;font-size:.85rem;margin-bottom:1rem}
  .card:has(.sent) .error{visibility:hidden}
  .notice{background:#1e293b;border:1px solid #334155;color:#cbd5e1;padding:.5rem .75rem;border-radius:6px;font-size:.85rem;margin-bottom:1rem}
  .spinner{display:inline-block;width:.8rem;height:.8rem;border:2px solid #6366f1;border-top-color:transparent;border-radius:50%;animation:spin 1s linear infinite;vertical-align:-.1rem;margin-right:.4rem}
  @keyframes spin{to{transform:rotate(360deg)}}
`

const shell = ({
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
    bodyHtml: `${bodyHtml}
  <script>${scripts.join("\n")}</script>`,
  })
}

/** How long a pressed button stays off.
 *  - One press makes up to three calls to Obsidian, one after the other: sign in, list
 *    the vaults, check the vault's key. Each can take the whole timeout, and the fourth
 *    timeout leaves room for the work around them.
 *  - A second press before the answer would end on an error, although the first press
 *    goes on to finish the setup. */
const PRESSED_STATE_MS = 4 * REQUEST_TIMEOUT_MS

const PRESSED_BUTTON_SCRIPT = renderPressedButtonScript(PRESSED_STATE_MS)

const BACK_TO_SIGN_IN_LINK = `<a class="primary" href="/setup">Back to the sign-in</a>`

const errorBox = (error: string | undefined): string =>
  error ? `<div class="error">${escapeHtml(error)}</div>` : ""

const tokenField = (settingsLocationPhrase: string): string => {
  return `<div class="field">
    <label class="label" for="token">MCP token</label>
    ${renderTokenInput({ placeholder: "MCP_AUTH_TOKEN", id: "token" })}
    <div class="hint">The <code>MCP_AUTH_TOKEN</code> value from ${settingsLocationPhrase} — it proves this is your server.</div>
  </div>`
}

const renderSignIn = ({
  error,
  savedLoginFailed,
  insecureTransport,
  hostingPlatform,
}: Extract<SetupView, { kind: "sign-in" }>): string => {
  return shell({
    title: "Connect Obsidian Sync",
    bodyHtml: `<h1>Connect Obsidian Sync</h1>
  ${
    savedLoginFailed
      ? `<div class="notice">The server could not log in to Obsidian with your saved login. Sign in again to replace it. If that fails too, Obsidian may not be answering, so wait a few minutes.</div>`
      : ""
  }
  ${
    insecureTransport
      ? `<div class="notice">This page is not using HTTPS, so your password would travel unencrypted. Set up HTTPS before signing in.</div>`
      : ""
  }
  ${errorBox(error)}
  <p>Sign in with your Obsidian account so this server can sync your vault. Your email and password are sent to Obsidian once and not kept; only the Sync token they return is stored.</p>
  <form method="POST" action="/setup">
  ${tokenField(settingsLocation(hostingPlatform))}
  <div class="field">
    <label class="label" for="email">Obsidian account email</label>
    <input type="email" id="email" name="email" required autocomplete="username">
  </div>
  <div class="field">
    <label class="label" for="password">Obsidian account password</label>
    <input type="password" id="password" name="password" required autocomplete="current-password">
  </div>
  <button type="submit" class="primary" data-pressed="Signing in… don't reload">Sign in</button>
  </form>`,
    scripts: [FORGET_FORM_SCRIPT, PRESSED_BUTTON_SCRIPT],
  })
}

const renderMfa = ({ pendingSignInId, error }: Extract<SetupView, { kind: "mfa" }>): string => {
  // The first code page keeps the sign-in form on purpose, because a reload sends it
  // again and that brings the code field back. After a wrong code, a reload would send
  // the code form again, and the server takes each code form only once.
  const scripts = error ? [FORGET_FORM_SCRIPT, PRESSED_BUTTON_SCRIPT] : [PRESSED_BUTTON_SCRIPT]
  return shell({
    title: "Two-factor code",
    bodyHtml: `<h1>Two-factor code</h1>
  ${errorBox(error)}
  <p>Your Obsidian account uses two-factor authentication. Enter the code from your authenticator app.</p>
  <form method="POST" action="/setup">
  <input type="hidden" name="request_id" value="${escapeHtml(pendingSignInId)}">
  <div class="field">
    <label class="label" for="mfa">Code</label>
    <input type="text" id="mfa" name="mfa" inputmode="numeric" autocomplete="one-time-code" required autofocus>
  </div>
  <button type="submit" class="primary" data-pressed="Verifying… don't reload">Verify</button>
  </form>`,
    scripts,
  })
}

const underivableKeyCopy = ({
  vaultName,
  encryptionVersion,
}: Extract<PreflightProblem, { kind: "vault-key-underivable" }>): string => {
  if (encryptionVersion === undefined) {
    return `<p>Obsidian's vault listing did not include what this server needs to check the password for <code>${escapeHtml(vaultName)}</code>, so syncing it would fail on the next start.</p>
  <p>Try again in a few minutes. If it keeps happening, report it with the vault's Obsidian Sync settings.</p>`
  }

  // A newer server helps only with a version above the newest the Sync client
  // supports. An older unsupported version, such as 1, needs no newer client,
  // so the person reports it.
  const remedy =
    encryptionVersion > NEWEST_SUPPORTED_ENCRYPTION_VERSION
      ? "Update the server to a newer release, redeploy, then sign in here again."
      : "Report it with the vault's Obsidian Sync settings."
  return `<p>The vault <code>${escapeHtml(vaultName)}</code> uses encryption version ${escapeHtml(String(encryptionVersion))}, which the Obsidian Sync client this server ships does not support, so syncing it would fail on the next start.</p>
  <p>${remedy}</p>`
}

const problemCopy = (problem: PreflightProblem, settingsLocationPhrase: string): string => {
  switch (problem.kind) {
    case "vault-name-unset":
      return `<p><code>VAULT_NAME</code> is not set, so the server does not know which vault to sync.</p>
  <p>Add <code>VAULT_NAME</code> to ${settingsLocationPhrase} — your vault's name, the same as it is in Obsidian — then redeploy and sign in here again.</p>`
    case "vault-not-found": {
      const vaultList = problem.vaultNames.length
        ? `<p>Your account's vaults:</p><ul>${problem.vaultNames
            .map((vaultName) => `<li><code>${escapeHtml(vaultName)}</code></li>`)
            .join("")}</ul>`
        : `<p>Your account has no vaults in Obsidian Sync yet.</p>`
      return `<p>There is no vault named <code>${escapeHtml(problem.vaultName)}</code> in this Obsidian account (names are case-sensitive).</p>
  ${vaultList}
  <p>Fix <code>VAULT_NAME</code> in ${settingsLocationPhrase}, redeploy, then sign in here again.</p>`
    }
    case "vault-name-ambiguous":
      return `<p>This Obsidian account has more than one vault named <code>${escapeHtml(problem.vaultName)}</code>, so the server cannot tell which one to sync.</p>
  <p>Rename one of them in Obsidian, then sign in here again.</p>`
    case "password-missing":
      return `<p>The vault <code>${escapeHtml(problem.vaultName)}</code> is end-to-end encrypted, and <code>VAULT_PASSWORD</code> is not set.</p>
  <p>Add <code>VAULT_PASSWORD</code> — the vault's encryption password — to ${settingsLocationPhrase}, redeploy, then sign in here again.</p>`
    case "vault-access-rejected":
      return `<p>Obsidian did not accept <code>VAULT_PASSWORD</code> for the vault <code>${escapeHtml(problem.vaultName)}</code>: ${escapeHtml(problem.apiMessage)}</p>
  <p>Fix <code>VAULT_PASSWORD</code> — the vault's encryption password — in ${settingsLocationPhrase}, redeploy, then sign in here again.</p>`
    case "vault-key-underivable":
      return underivableKeyCopy(problem)
  }
}

const renderBlocked = ({
  accountEmail,
  problem,
  hostingPlatform,
}: Extract<SetupView, { kind: "blocked" }>): string => {
  return shell({
    title: "One more setting",
    bodyHtml: `<h1>One more setting</h1>
  <p>Signed in as <strong>${escapeHtml(accountEmail)}</strong>.</p>
  ${problemCopy(problem, settingsLocation(hostingPlatform))}
  <p class="muted">Nothing was saved this time; the sign-in only takes a moment to repeat.</p>
  ${BACK_TO_SIGN_IN_LINK}`,
    scripts: [FORGET_FORM_SCRIPT],
  })
}

const renderRateLimited = (): string => {
  return shell({
    title: "Wait a minute",
    bodyHtml: `<h1>Wait a minute</h1>
  <p>There were too many tries in the last minute. Wait a minute, then sign in again.</p>
  ${BACK_TO_SIGN_IN_LINK}`,
    scripts: [FORGET_FORM_SCRIPT],
  })
}

/** Where the README says how to add the server in each app. */
const CONNECT_GUIDE_URL = "https://github.com/aliasunder/vault-cortex#connect-your-mcp-client"

/** How to connect an app, once the server runs. The address is no link, because a
 *  browser that opens it gets an error. */
const renderConnectSteps = ({
  addressHtml,
  hostingPlatform,
}: {
  addressHtml: string
  hostingPlatform?: HostingPlatform | undefined
}): string => {
  return `<p>To connect your AI app, add this address in the app:</p>
    <p>${addressHtml}</p>
    <p><a class="guide" href="${CONNECT_GUIDE_URL}" target="_blank" rel="noopener">How to add it in your app</a></p>
    <p>When the app asks for approval, paste the <code>MCP_AUTH_TOKEN</code> value from ${settingsLocation(hostingPlatform)}.</p>`
}

/** Where the reader finds out why the server does not come up. The names are the deploy
 *  guides': each platform's tabs, and the container's default name. */
const logAdvice = (hostingPlatform: HostingPlatform | undefined): string => {
  if (hostingPlatform === "render") return "Open the service's <strong>Logs</strong> tab on Render."
  if (hostingPlatform === "railway") {
    return "Open the service's <strong>Deployments → View logs</strong> on Railway."
  }
  return "Run <code>docker logs vault-cortex</code>. If the container has stopped, start it with <code>docker start vault-cortex</code>."
}

/** Browser code that asks /healthz every five seconds and shows the part of the page
 *  that fits the answer.
 *  - No answer, or an error from the host, means that the server is still starting.
 *  - An answer in setup mode comes from setup-server.ts. It means that the server has
 *    restarted and could not log in. The setup server that sent this page cannot give
 *    it, because it exits once the page is delivered, before the first check.
 *  - An answer without a mode comes from the full server, which is ready.
 *  - The checks go on until the server is ready, because another restart can end either
 *    of these states. */
const SERVER_STATE_SCRIPT = `
  const CHECK_INTERVAL_MS = 5000;
  const readServerState = async () => {
    try {
      const response = await fetch('/healthz', { cache: 'no-store' });
      if (!response.ok) return 'starting';
      const { mode } = await response.json();
      return mode === 'setup' ? 'signed-out' : 'ready';
    } catch {
      return 'starting';
    }
  };
  const showPart = (state) => {
    document.querySelectorAll('[data-state]').forEach((part) => {
      part.hidden = part.dataset.state !== state;
      if (!part.hidden) document.title = part.dataset.title;
    });
  };
  const checkServer = async () => {
    const state = await readServerState();
    showPart(state);
    if (state !== 'ready') setTimeout(checkServer, CHECK_INTERVAL_MS);
  };
  setTimeout(checkServer, CHECK_INTERVAL_MS);
`

const renderRestarting = ({
  accountEmail,
  publicUrl,
  hostingPlatform,
}: Extract<SetupView, { kind: "restarting" }>): string => {
  const signedInAs = `Signed in as <strong>${escapeHtml(accountEmail)}</strong>.`
  const renderServerAddress = (path: string): string | undefined => {
    if (!publicUrl) return undefined
    return `<code class="address">${escapeHtml(new URL(path, publicUrl).href)}</code>`
  }
  const appAddressHtml =
    renderServerAddress("/mcp") ?? "This server's address, with <code>/mcp</code> at the end."
  const setupAddressHtml = renderServerAddress("/setup") ?? "The address of this page."
  return shell({
    title: "Starting your server",
    bodyHtml: `<div aria-live="polite">
  <section data-state="starting" data-title="Starting your server — Vault Cortex">
    <h1>Starting your server</h1>
    <p>${signedInAs} The server is restarting to download your vault and build its search index. That takes a few minutes, or about 15 for a large vault.</p>
    <p><span class="spinner"></span>This page updates by itself when the server is ready.</p>
    <p>Keep this page open. Until the server is ready, a reload or Back shows an error, but the setup goes on. If you close it, open this address later:</p>
    <p>${setupAddressHtml}</p>
    <p class="muted">Still waiting after 15 minutes? The server's log says why. ${logAdvice(hostingPlatform)}</p>
  </section>
  <section data-state="ready" data-title="Setup complete — Vault Cortex" hidden>
    <h1>Setup complete</h1>
    <p>${signedInAs} Your vault is ready.</p>
    ${renderConnectSteps({ addressHtml: appAddressHtml, hostingPlatform })}
  </section>
  <section data-state="signed-out" data-title="Sign in again — Vault Cortex" hidden>
    <h1>Sign in again</h1>
    <p>The server has restarted, but it could not log in to Obsidian. That happens when Obsidian's servers don't answer. Wait a few minutes, then sign in again.</p>
    ${BACK_TO_SIGN_IN_LINK}
  </section>
  </div>`,
    scripts: [FORGET_FORM_SCRIPT, SERVER_STATE_SCRIPT],
  })
}

/** Browser code that writes the address for apps, from the address the visitor used. */
const APP_ADDRESS_SCRIPT = `
  document.getElementById('app-address').textContent = location.origin + '/mcp';
`

/** Anyone can open this page, so it is the same on every install: the visitor's own
 *  browser fills in the address. The local image serves it too, and runs without
 *  Obsidian Sync, so the page does not mention Sync. */
const renderConfigured = (): string => {
  return shell({
    title: "Already set up",
    bodyHtml: `<h1>Already set up</h1>
  <p>This server is set up and running.</p>
  ${renderConnectSteps({ addressHtml: `<code class="address" id="app-address">this page's address, with /mcp in place of /setup</code>` })}`,
    scripts: [APP_ADDRESS_SCRIPT],
  })
}

export const renderSetupPage = (view: SetupView): string => {
  switch (view.kind) {
    case "sign-in":
      return renderSignIn(view)
    case "mfa":
      return renderMfa(view)
    case "blocked":
      return renderBlocked(view)
    case "restarting":
      return renderRestarting(view)
    case "rate-limited":
      return renderRateLimited()
    case "configured":
      return renderConfigured()
  }
}
