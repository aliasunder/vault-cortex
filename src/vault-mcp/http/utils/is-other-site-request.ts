import type { IncomingHttpHeaders } from "node:http"
import { isLoopbackHostname } from "../../../utils/is-loopback-hostname.js"

/** Whether a request reached a server at a loopback address under some other
 *  name.
 *  - A site can point a hostname of its own at the visitor's computer. The
 *    computer's network address and a container's name are other names too.
 *  - Other servers are not checked, because a proxy in front may rewrite `Host`.
 *  - Browsers always send `Host`, so a request without it is not from a page. */
export const reachedLocalServerByAnotherName = (
  hostHeader: string | undefined,
  serverUrl: URL,
): boolean => {
  const serverIsLoopback = isLoopbackHostname(serverUrl.hostname)

  if (!serverIsLoopback || !hostHeader) return false
  const requestedHostname = URL.parse(`http://${hostHeader}`)?.hostname
  return !requestedHostname || !isLoopbackHostname(requestedHostname)
}

/** Whether a page on another site sent this request by itself, rather than the
 *  person using the browser or a program.
 *  - Another site is any other origin, a sibling subdomain included.
 *  - An address the person opens by clicking on that page is the person's own
 *    request. A form that page submits is the page's, clicked or not.
 *  - Of the headers read here, a program that is not a browser sends only `Host`.
 *    Node's fetch also sends Sec-Fetch-Mode, so that one is not read.
 *  - Browsers send the Sec-Fetch-* and Sec-Purpose headers only to https and to
 *    loopback names such as `localhost`. Over plain http to any other hostname,
 *    a request is recognized by `Origin`, or by `Host` when the server is local.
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
  // the server's own form post `Origin: null`. A page on a hostname pointed at
  // this computer does not pass here, because browsers leave this header out
  // over plain http to such a name.
  if (fetchSite === "same-origin") return false

  // Every POST from another site carries an Origin, so this comes before the
  // Sec-Fetch-User check. One click on such a page would otherwise let its form
  // through.
  const { origin } = headers

  if (origin) return origin !== serverUrl.origin

  // The browser is loading a page nobody has opened yet. A site can ask Chrome
  // for that with speculation rules, and Chrome then sends
  // `Sec-Fetch-Site: none`, as if the person had typed the address.
  // https://developer.mozilla.org/en-US/docs/Web/API/Speculation_Rules_API
  const isPrefetch = Boolean(headers["sec-purpose"])

  if (isPrefetch) return true

  // A click opened this page, as a click on "Connect" in a web app opens
  // /authorize.
  // - Safari never sends Sec-Fetch-User, so a click there counts as the page's
  //   own request.
  // - Chrome also sends it, with no click, when a script steps a frame back in
  //   its history. No frame can show this server's pages, so a request for a
  //   frame is never the person's.
  const openedByClick =
    headers["sec-fetch-user"] === "?1" && headers["sec-fetch-dest"] === "document"

  if (openedByClick) return false

  // An image, a frame, or a navigation the page cancels before the answer
  // arrives. A typed address says `none` here, and a program sends no such
  // header.
  const sentByPageItself = fetchSite === "cross-site" || fetchSite === "same-site"

  if (sentByPageItself) return true
  return reachedLocalServerByAnotherName(headers.host, serverUrl)
}
