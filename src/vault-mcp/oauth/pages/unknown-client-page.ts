/** The page a browser gets at /authorize when the server has no registration for the
 *  app:
 *  - The server's data was reset, or the server deleted a registration that never
 *    signed in.
 *  - The app sent the address of a metadata document, and CIMD_ENABLED is false.
 *
 *  It names the recovery for each supported app and echoes nothing from the request,
 *  because the request came from a link anyone could have written. */

import { renderSignInProblemPage } from "./sign-in-problem-page.js"

export const renderUnknownClientPage = (): string => {
  return renderSignInProblemPage({
    bodyHtml: `<p>The server doesn't have this app's registration. That usually means that the server's data was reset, or that a sign-in was started but never finished.</p>
  <p>To reconnect, remove the server from your app and add it again, so the app registers afresh. How to do that in some apps:</p>
  <ul>
    <li><strong>Claude Code:</strong> <code>claude mcp remove &lt;name&gt;</code>, then <code>claude mcp add</code> with the same address.</li>
    <li><strong>A connector in claude.ai, Claude Desktop or the mobile apps:</strong> remove it under Settings → Connectors, then add it again.</li>
    <li><strong>An app set up through mcp-remote, such as Claude Desktop on a local server:</strong> delete <code>~/.mcp-auth</code> and restart the app.</li>
  </ul>`,
  })
}
