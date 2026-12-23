import type { IncomingHttpHeaders } from "node:http"
import { headerAsString } from "./header-as-string.js"

/** Whether a page on another site made the browser send this request, rather
 *  than the person using the browser.
 *  - Another site is any other origin, a sibling subdomain included.
 *  - A program that is not a browser sends none of the headers read here.
 *    Node's fetch sends Sec-Fetch-Mode, so that one is not read.
 *  - Browsers send the Sec-Fetch-* and Sec-Purpose headers only to https and
 *    loopback addresses, so over plain http only `Origin` tells.
 *  https://www.w3.org/TR/fetch-metadata/ */
export const isOtherSiteRequest = ({
  headers,
  serverOrigin,
}: {
  headers: IncomingHttpHeaders
  serverOrigin: string
}): boolean => {
  const fetchSite = headerAsString(headers["sec-fetch-site"])

  // Read before Origin: a proxy that adds `Referrer-Policy: no-referrer` makes
  // the server's own form post `Origin: null`.
  if (fetchSite === "same-origin") return false

  // Every POST from another site carries an Origin, so this comes before the
  // click below. One click on such a page would otherwise let its form
  // through.
  const origin = headerAsString(headers.origin)

  if (origin) return origin !== serverOrigin

  // The browser is loading a page nobody has opened yet. Chrome labels one
  // that another site's speculation rules ask for `Sec-Fetch-Site: none`, as
  // if the person had typed the address.
  if (headers["sec-purpose"]) return true

  // A click opened this page, as a click on "Connect" in a web app opens
  // /authorize. Safari never sends this header.
  if (headers["sec-fetch-user"] === "?1") return false

  // What is left is a GET the page sent by itself: an image, a frame, or a
  // navigation it cancels before the answer arrives.
  return fetchSite === "cross-site" || fetchSite === "same-site"
}
