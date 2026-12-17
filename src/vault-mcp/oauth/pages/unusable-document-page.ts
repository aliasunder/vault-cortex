/** The page a browser gets at /authorize when an app's metadata document can't
 *  be used. It names the host the document is on, because nothing else tells
 *  the person which app failed. It never says why a download failed, so nobody
 *  can use it to explore the server's private network. */

import { escapeHtml } from "../../../utils/escape-html.js"
import { renderSignInProblemPage } from "./sign-in-problem-page.js"

/** The way out on both pages. Without documents, the app registers instead. */
const REGISTER_INSTEAD_PARAGRAPH = `<p>To sign in without those details, set <code>CIMD_ENABLED=false</code> and re-create the server's container, because <code>docker restart</code> doesn't apply the change. Then remove the server from your app and add it again.</p>`

/** Shown when the document could not be downloaded. */
export const renderDocumentNotLoadedPage = (host: string): string => {
  return renderSignInProblemPage({
    bodyHtml: `<p>The server couldn't load this app's details from <code>${escapeHtml(host)}</code>. Try again in a minute. If it keeps failing, the server may have no internet access, or that site may be refusing your hosting provider.</p>
  ${REGISTER_INSTEAD_PARAGRAPH}`,
  })
}

/** Shown when the document was downloaded and breaks a rule, or asks for a kind
 *  of sign-in this server does not support. */
export const renderDocumentNotValidPage = (host: string): string => {
  return renderSignInProblemPage({
    bodyHtml: `<p>This server can't use the details this app publishes at <code>${escapeHtml(host)}</code>. The app's maker has to change them, and nothing is wrong with your server.</p>
  ${REGISTER_INSTEAD_PARAGRAPH}`,
  })
}
