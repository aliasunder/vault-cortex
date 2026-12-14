/** The page a browser gets at /authorize when the client's registration is
 *  gone. It names the recovery for each supported client and echoes nothing
 *  from the request, because the request came from a link anyone could
 *  have written. */

import { renderSignInProblemPage } from "./sign-in-problem-page.js"

export const renderUnknownClientPage = (): string => {
  return renderSignInProblemPage({
    bodyHtml: `<p>The server no longer has this client's registration. That happens when the server's data was reset, or when a sign-in was started but never finished.</p>
  <p>To reconnect, remove the server from your client and add it again, so the client registers afresh:</p>
  <ul>
    <li><strong>Claude Code:</strong> <code>claude mcp remove &lt;name&gt;</code>, then <code>claude mcp add</code> with the same address.</li>
    <li><strong>A connector in claude.ai, Claude Desktop or the mobile apps:</strong> remove it under Settings → Connectors, then add it again.</li>
    <li><strong>A client set up through mcp-remote, such as Claude Desktop on a local server:</strong> delete <code>~/.mcp-auth</code> and restart the client.</li>
    <li><strong>Other clients:</strong> remove the server and add it again.</li>
  </ul>`,
  })
}
