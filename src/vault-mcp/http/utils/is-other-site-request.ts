import type { IncomingHttpHeaders } from "node:http"
import { isLoopbackHostname } from "../../../utils/is-loopback-hostname.js"

/** Whether a request reached a server at a loopback address under some other
 *  hostname. A site can point a hostname of its own at the visitor's computer.
 *  Other servers are not checked, because a proxy in front may rewrite `Host`. */
const reachedLocalServerByAnotherName = (
  hostHeader: string | undefined,
  serverUrl: URL,
): boolean => {
  const serverIsLocal = isLoopbackHostname(serverUrl.hostname)

  if (!serverIsLocal || !hostHeader) return false
  const requestedHostname = URL.parse(`http://${hostHeader}`)?.hostname
  return !requestedHostname || !isLoopbackHostname(requestedHostname)
}

/** Whether a page on another site made the browser send this request, rather
 *  than the person using the browser.
 *  - Another site is any other origin, a sibling subdomain included.
 *  - A program that is not a browser sends none of the headers read here.
 *    Node's fetch sends Sec-Fetch-Mode, so that one is not read.
 *  - Browsers send the Sec-Fetch-* and Sec-Purpose headers only to https and to
 *    loopback names such as `localhost`. Over plain http to any other hostname
 *    only `Origin` tells, and `Host` when the server is a local one.
 *  https://www.w3.org/TR/fetch-metadata/ */
export const isOtherSiteRequest = ({
  headers,
  serverUrl,
}: {
  headers: IncomingHttpHeaders
  serverUrl: URL
}): boolean => {
  const fetchSite = headers["sec-fetch-site"]

  // Read before Origin: a proxy that adds `Referrer-Policy: no-referrer` makes
  // the server's own form post `Origin: null`.
  if (fetchSite === "same-origin") return false

  // Every POST from another site carries an Origin, so this comes before the
  // click below. One click on such a page would otherwise let its form
  // through.
  const { origin } = headers

  if (origin) return origin !== serverUrl.origin

  // The browser is loading a page nobody has opened yet. Chrome labels one
  // that another site's speculation rules ask for `Sec-Fetch-Site: none`, as
  // if the person had typed the address.
  const isPreload = Boolean(headers["sec-purpose"])

  if (isPreload) return true

  // A click opened this page, as a click on "Connect" in a web app opens
  // /authorize. Safari never sends this header.
  const openedByClick = headers["sec-fetch-user"] === "?1"

  if (openedByClick) return false

  // What is left is a GET the page sent by itself: an image, a frame, or a
  // navigation it cancels before the answer arrives.
  const sentByPageItself = fetchSite === "cross-site" || fetchSite === "same-site"

  if (sentByPageItself) return true
  return reachedLocalServerByAnotherName(headers.host, serverUrl)
}
