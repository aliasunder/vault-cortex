/** The page a browser gets when it answers a sign-in request the server no longer
 *  holds.
 *  - It names no cause, because the server can't always tell: the request was
 *    answered, ran out of time, was dropped by a restart or to make room for a
 *    newer one, or never existed.
 *  - A second press of Approve ends here too, after a first one that worked, so
 *    the text sends the person to their app first. */

import { renderSignInProblemPage } from "./sign-in-problem-page.js"

export const renderClosedRequestPage = (): string => {
  return renderSignInProblemPage({
    title: "This sign-in request is no longer open",
    bodyHtml: `<p>If you've just approved it, go back to your app, which may be connected already. If it isn't, start the sign-in again from the app.</p>`,
  })
}
