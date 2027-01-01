import { escapeHtml } from "../../../utils/escape-html.js"

/** Shown in place of the sign-in page when a local server is opened under another host
 *  name. The server would refuse a form sent from there. */
export const renderWrongAddressPage = ({ ownAddress }: { ownAddress: string }): string => {
  const safeAddress = escapeHtml(ownAddress)
  return `<h1>Open this page at its own address</h1>
<p>This server answers this page only at <a href="${safeAddress}">${safeAddress}</a>, on the computer it runs on.</p>`
}
