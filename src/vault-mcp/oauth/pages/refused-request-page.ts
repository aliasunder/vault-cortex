/** The page a browser gets at /authorize for a refusal without a page of its own. Its
 *  text has to hold for every such refusal, because the server can't tell an address
 *  copied only in part from one the app wrote wrongly. */

import { escapeHtml } from "../../../utils/escape-html.js"
import { renderSignInProblemPage } from "./sign-in-problem-page.js"

/** `reason` is the error code and message that an app gets as JSON. It means nothing
 *  to most people who see the page, so the page says who can use it. */
export const renderRefusedRequestPage = (reason: string): string => {
  return renderSignInProblemPage({
    bodyHtml: `<p>Part of the sign-in request is missing, or the server can't accept it.</p>
  <p><strong>If you copied the address, or clicked it in a terminal:</strong> a long address runs over several lines, and only part of it may have come through. Go back to your app, copy the address from its first line to its last, and open that.</p>
  <p><strong>If your app opened this page:</strong> start the sign-in again from the app.</p>
  <p>If this page comes back, send this message to the person who runs the server, or to the app's maker:</p>
  <code class="reason">${escapeHtml(reason)}</code>`,
  })
}
