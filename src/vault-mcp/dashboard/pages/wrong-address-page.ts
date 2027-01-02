import { escapeHtml } from "../../../utils/escape-html.js"

/** Shown in place of the sign-in page when a local server is opened under another host
 *  name. The server would refuse a form sent from there. For a server that isn't local, a
 *  proxy can hide the name that was typed, so OWN_ADDRESS_SCRIPT (utils/dashboard-html.ts)
 *  does this in the browser. */
export const renderWrongAddressPage = ({ ownAddress }: { ownAddress: string }): string => {
  const safeAddress = escapeHtml(ownAddress)
  return `<h1>Open this page at its own address</h1>
<p>This server answers this page only at <a href="${safeAddress}">${safeAddress}</a>, on the computer it runs on.</p>`
}
