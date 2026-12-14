/** Downloads one small JSON document from a public `https` address that anyone
 *  may have named. The limits here are what stops such a person from aiming the
 *  server at a private network or tying it up. */

import type { LookupAddress } from "node:dns"
import { Resolver } from "node:dns/promises"
import type { IncomingMessage } from "node:http"
import { Agent, get as httpsGet } from "node:https"
import { MIMEType } from "node:util"
import { describeError } from "../../../utils/describe-error.js"
import { isErrnoException } from "../../../utils/is-errno-exception.js"
import { isIpHostname, isPublicAddress } from "./public-address.js"

// Covers the whole download, name lookup included. A person is waiting on a
// sign-in page, and a working site answers in well under a second.
const DOWNLOAD_DEADLINE_MS = 5000
// A name server that has not answered by now is taken as silent, which leaves
// time in the deadline to connect to an address the other lookup found.
const NAME_LOOKUP_TIMEOUT_MS = 2000
// The most the client metadata document draft recommends reading. The largest
// document a known app publishes is under 1 KB.
// https://datatracker.ietf.org/doc/html/draft-ietf-oauth-client-id-metadata-document-03#section-10.11
const MAX_DOCUMENT_BYTES = 5 * 1024

type DownloadFailureReason =
  /** The host is an IP address, which needs no name lookup and so would skip
   *  the address check. */
  | "host_is_ip_address"
  | "no_address_found"
  | "private_address"
  | "timed_out"
  | "connection_failed"
  | "unexpected_status"
  | "not_json"
  | "too_large"

/** `detail` is for the log only: it can name a private address. */
type DownloadFailure = { status: "failed"; reason: DownloadFailureReason; detail: string }

export type DownloadResult = { status: "loaded"; json: unknown } | DownloadFailure

const failure = (reason: DownloadFailureReason, detail: string): DownloadFailure => {
  return { status: "failed", reason, detail }
}

/** A Node network error's code when it has one. When every address refuses,
 *  Node raises one error whose message is empty and whose code says why. */
const describeNetworkError = (error: unknown): string => {
  return isErrnoException(error) && error.code ? error.code : describeError(error)
}

/** Finds a host's IPv4 and IPv6 addresses.
 *  - This is Node's own resolver and not `dns.lookup`, whose few shared threads
 *    stay taken until the system gives up on a name. A few names that never
 *    resolve would then hold up every other lookup in the server.
 *  - A type that fails counts as no addresses of that type, because a name
 *    with only IPv4 addresses answers the IPv6 question with an error. */
const resolveAddresses = async ({
  hostname,
  dnsServers,
  signal,
}: {
  hostname: string
  dnsServers: ReadonlyArray<string> | undefined
  signal: AbortSignal
}): Promise<{ status: "found"; addresses: ReadonlyArray<LookupAddress> } | DownloadFailure> => {
  const resolver = new Resolver({ timeout: NAME_LOOKUP_TIMEOUT_MS, tries: 1 })

  if (dnsServers) resolver.setServers(dnsServers)
  // With several name servers configured, the resolver gives each one the
  // timeout, which could outlast the deadline.
  signal.addEventListener("abort", () => resolver.cancel(), { once: true })

  const [ipv4Result, ipv6Result] = await Promise.allSettled([
    resolver.resolve4(hostname),
    resolver.resolve6(hostname),
  ])

  // The abort above makes both lookups fail, as a name without addresses does.
  if (signal.aborted) return failure("timed_out", "name lookup")
  const ipv4Addresses = ipv4Result.status === "fulfilled" ? ipv4Result.value : []
  const ipv6Addresses = ipv6Result.status === "fulfilled" ? ipv6Result.value : []
  const addresses = [
    ...ipv4Addresses.map((address) => ({ address, family: 4 })),
    ...ipv6Addresses.map((address) => ({ address, family: 6 })),
  ]

  // An empty list must never reach the request: Node raises an error for it
  // that no listener can catch.
  if (addresses.length === 0) {
    const lookupErrors = [ipv4Result, ipv6Result]
      .filter((result) => result.status === "rejected")
      .map((result) => describeNetworkError(result.reason))
    return failure("no_address_found", lookupErrors.join(", "))
  }
  return { status: "found", addresses }
}

/** Sends the request to the given addresses and nowhere else. The name is not
 *  looked up again, so a second answer cannot swap in an address nobody
 *  checked. TLS still verifies the certificate against the name. */
const requestDocument = ({
  url,
  addresses,
  signal,
}: {
  url: URL
  addresses: ReadonlyArray<LookupAddress>
  signal: AbortSignal
}): Promise<IncomingMessage> => {
  return new Promise((resolve, reject) => {
    const request = httpsGet(
      url,
      {
        // - An agent of its own, because Node's shared one can be set to send
        //   requests through a proxy, which would look the name up again.
        // - autoSelectFamily makes Node ask `lookup` for every address, so the
        //   answer below is always a list.
        agent: new Agent({ autoSelectFamily: true }),
        lookup: (_hostname, _options, callback) => callback(null, [...addresses]),
        headers: { accept: "application/json" },
        signal,
      },
      resolve,
    )
    // Stays attached after the response arrives: an abort while the body is
    // read raises the error here too, and an error without a listener ends the
    // process.
    request.on("error", reject)
    // Node closes the connection without raising an error when the answer is
    // 101 (Switching Protocols). Once an answer has arrived, this does nothing.
    request.on("close", () => reject(new Error("The connection closed before an answer")))
  })
}

const isJsonResponse = (response: IncomingMessage): boolean => {
  const contentType = response.headers["content-type"]

  if (!contentType) return false
  try {
    const { type, subtype } = new MIMEType(contentType)
    return type === "application" && (subtype === "json" || subtype.endsWith("+json"))
  } catch {
    // MIMEType has no parse method that returns null, so a malformed header
    // arrives here.
    return false
  }
}

/** Reads the body, or returns undefined once it passes MAX_DOCUMENT_BYTES. */
const readSmallBody = async (response: IncomingMessage): Promise<string | undefined> => {
  const chunks: Buffer[] = []
  // Counts bytes as they arrive, so an endless body stops at the limit.
  let receivedBytes = 0

  for await (const chunk of response) {
    receivedBytes += chunk.length
    // Leaving the loop closes the connection.
    if (receivedBytes > MAX_DOCUMENT_BYTES) return undefined
    chunks.push(chunk)
  }
  return Buffer.concat(chunks).toString("utf8")
}

const readDocument = async (response: IncomingMessage): Promise<DownloadResult> => {
  // Anything else is refused, a redirect included: its target would be an
  // address nobody checked.
  if (response.statusCode !== 200) {
    response.destroy()
    return failure("unexpected_status", String(response.statusCode))
  }

  if (!isJsonResponse(response)) {
    response.destroy()
    return failure("not_json", `content-type ${response.headers["content-type"] ?? "(none)"}`)
  }
  const body = await readSmallBody(response)

  if (body === undefined) return failure("too_large", `over ${MAX_DOCUMENT_BYTES} bytes`)
  try {
    return { status: "loaded", json: JSON.parse(body) }
  } catch (error) {
    return failure("not_json", describeError(error))
  }
}

/** Downloads the JSON document at a public `https` address. A failure of any
 *  kind comes back as a result, never as an error. */
export const fetchPublicJson = async ({
  url,
  isAllowedAddress = isPublicAddress,
  dnsServers,
}: {
  url: URL
  /** Which addresses the server may connect to. Only tests pass one, to reach a
   *  server on this computer. */
  isAllowedAddress?: (address: string) => boolean
  /** Name servers to ask in place of the system's, as `address:port`. Only tests
   *  pass them. */
  dnsServers?: ReadonlyArray<string>
}): Promise<DownloadResult> => {
  if (isIpHostname(url.hostname)) return failure("host_is_ip_address", url.hostname)

  const signal = AbortSignal.timeout(DOWNLOAD_DEADLINE_MS)
  const lookup = await resolveAddresses({
    hostname: url.hostname,
    dnsServers,
    signal,
  })

  if (lookup.status === "failed") return lookup
  const { addresses } = lookup
  const refusedAddress = addresses.find(({ address }) => !isAllowedAddress(address))

  // One refused address refuses the name, so a public address listed beside a
  // private one gains nothing.
  if (refusedAddress) return failure("private_address", refusedAddress.address)
  try {
    return await readDocument(await requestDocument({ url, addresses, signal }))
  } catch (error) {
    if (signal.aborted) return failure("timed_out", "download")
    return failure("connection_failed", describeNetworkError(error))
  }
}
