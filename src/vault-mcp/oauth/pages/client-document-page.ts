/** The page a browser gets at /authorize when an app's metadata document can't
 *  be used. It names the host the document is on, because nothing else tells
 *  the person which app failed. It never says why a download failed, so nobody
 *  can use it to explore the server's private network. */

import { escapeHtml } from "../../../utils/escape-html.js"

const DOCUMENT_PROBLEM_TITLE = "This sign-in can't continue"

const renderDocumentProblemPage = (paragraphsHtml: string): string => {
  return `<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<title>${DOCUMENT_PROBLEM_TITLE} — Vault Cortex</title>
<style>
  *{box-sizing:border-box;margin:0;padding:0}
  body{font-family:system-ui,-apple-system,sans-serif;background:#0f1117;color:#e4e4e7;display:flex;justify-content:center;align-items:center;min-height:100vh;padding:1rem}
  .card{background:#1c1c22;border:1px solid #2e2e38;border-radius:12px;padding:2rem;max-width:480px;width:100%}
  h1{font-size:1.25rem;margin-bottom:1rem;color:#fafafa}
  p{font-size:.9rem;line-height:1.5;margin-bottom:1rem}
  code{font-family:ui-monospace,SFMono-Regular,Menlo,monospace;font-size:.85rem;background:#0f1117;border:1px solid #2e2e38;border-radius:4px;padding:0 .3rem;word-break:break-all}
</style>
</head>
<body>
<div class="card">
  <h1>${DOCUMENT_PROBLEM_TITLE}</h1>
  ${paragraphsHtml}
</div>
</body>
</html>`
}

/** The way out on both pages. Without documents, the app registers instead. */
const REGISTER_INSTEAD_PARAGRAPH = `<p>To sign in without those details, set <code>CIMD_ENABLED=false</code> and re-create the server's container, because <code>docker restart</code> doesn't apply the change. Then remove the server from your app and add it again.</p>`

/** Shown when the document could not be downloaded. */
export const renderDocumentNotLoadedPage = (host: string): string => {
  return renderDocumentProblemPage(`<p>The server couldn't load this app's details from <code>${escapeHtml(host)}</code>. Try again in a minute. If it keeps failing, the server may have no internet access, or that site may be refusing your hosting provider.</p>
  ${REGISTER_INSTEAD_PARAGRAPH}`)
}

/** Shown when the document was downloaded and breaks a rule, or asks for a kind
 *  of sign-in this server does not support. */
export const renderDocumentNotValidPage = (host: string): string => {
  return renderDocumentProblemPage(`<p>This server can't use the details this app publishes at <code>${escapeHtml(host)}</code>. The app's maker has to change them, and nothing is wrong with your server.</p>
  ${REGISTER_INSTEAD_PARAGRAPH}`)
}
