/**
 * Auth utilities shared by the Lambda authorizer and the Express server: the
 * bearer-token checks, and the client-IP rule that keys rate limits and logs.
 */

import { timingSafeEqual } from "node:crypto"
import { isIP } from "node:net"
import type { Request } from "express"
import { stripTrailingSlashes } from "./utils/strip-trailing-slashes.js"

/** Constant-time string comparison. Compares against itself on length mismatch to avoid timing leaks. */
export const safeEqual = (a: string, b: string): boolean => {
  const aBuf = Buffer.from(a, "utf8")
  const bBuf = Buffer.from(b, "utf8")

  if (aBuf.length !== bBuf.length) {
    timingSafeEqual(aBuf, aBuf) // burn the same CPU time to prevent length-based timing leaks
    return false
  }
  return timingSafeEqual(aBuf, bBuf)
}

/** Coerces multi-value Express headers (string[]) to a single string. */
export const headerAsString = (value: string | string[] | undefined): string | undefined =>
  Array.isArray(value) ? value[0] : value

/**
 * An RFC 8707 resource identifier in the canonical form the MCP spec
 * defines for a server URI: lowercase scheme and host (URL parsing does
 * that), default port dropped, no query, no fragment, no trailing slash.
 * Both sides of an audience comparison pass through this, so a client
 * that sends `…/mcp/` still matches a server that mints `…/mcp`.
 * https://modelcontextprotocol.io/specification/2026-07-28/basic/authorization#canonical-server-uri
 */
export const canonicalResourceUri = (resource: URL): string => {
  return `${resource.origin}${stripTrailingSlashes(resource.pathname)}`
}

/** The MCP endpoint's URL, derived from a deployment's public URL. Resolved
 *  as an absolute path, so a path prefix on the public URL is not carried
 *  over. */
export const mcpResourceUrl = (serverUrl: URL): URL => new URL("/mcp", serverUrl)

export type TokenBinding = {
  /** The `iss` claim: the issuer URL as the metadata advertises it. */
  issuer: string
  /** The `aud` claim: the MCP endpoint's canonical resource URI. */
  audience: string
}

/**
 * The claims that tie an access token to one deployment. Express mints
 * them and the Lambda authorizer checks them, each from its own copy of
 * PUBLIC_URL, so both must come from this one derivation.
 */
export const tokenBindingForServer = (serverUrl: URL): TokenBinding => ({
  issuer: serverUrl.href,
  audience: canonicalResourceUri(mcpResourceUrl(serverUrl)),
})

/** Extracts the token from an `Authorization: Bearer <token>` header. Case-insensitive prefix. */
export const parseBearer = (header: string | undefined): string | null => {
  if (!header) return null

  const match = /^Bearer\s+(.+)$/i.exec(header.trim())
  return match?.[1]?.trim() || null
}

/**
 * Whether a character is the optional whitespace of RFC 9110 §5.6.3: a space
 * or a tab. Other whitespace, such as a no-break space, is text, so a
 * no-break space before `for` makes another parameter's name.
 */
const isOptionalWhitespace = (character: string): boolean => character === " " || character === "\t"

/**
 * The text without the optional whitespace at either end, found in one pass
 * from each end. A regex anchored at the end would rescan every run of
 * spaces inside the text, which takes quadratic time on a long run.
 */
const trimOptionalWhitespace = (text: string): string => {
  // Bounds moved inward past the whitespace at each end.
  let start = 0
  let end = text.length

  while (start < end && isOptionalWhitespace(text.charAt(start))) start++
  while (end > start && isOptionalWhitespace(text.charAt(end - 1))) end--
  return text.slice(start, end)
}

const elementHasText = (parameters: ReadonlyArray<string>): boolean => {
  return parameters.some((parameter) => trimOptionalWhitespace(parameter) !== "")
}

/** Whether an odd run of backslashes precedes the quote at `quoteIndex`, which escapes it inside a quoted-string. */
const isEscapedQuote = (text: string, quoteIndex: number): boolean => {
  // charAt past the start returns "", which ends the run.
  let backslashCount = 0

  while (text.charAt(quoteIndex - 1 - backslashCount) === "\\") backslashCount++
  return backslashCount % 2 === 1
}

/**
 * The last `count` elements of a Forwarded header, in header order, each the
 * list of its parameter texts. A `,` ends an element and a `;` ends a
 * parameter, except inside a quoted-string (RFC 9110 §5.6.4,
 * https://www.rfc-editor.org/rfc/rfc9110#section-5.6.4), so a quoted value
 * keeps its commas and semicolons.
 *
 * - The scan starts at the right end and stops once it has `count`
 *   elements. Proxies append whole elements, so the text a client wrote
 *   ahead of them, a stray quote included, cannot change how theirs read.
 * - Empty elements left by stray commas are skipped, not counted.
 * - Undefined when the scan reaches the header's start inside a
 *   quoted-string, because no element boundary can then be trusted.
 */
const trailingForwardedElements = (forwarded: string, count: number): string[][] | undefined => {
  // Collected right to left, then reversed once at the end.
  const elementsFromRight: string[][] = []
  // Scanner state carried leftward from one character to the next: the
  // parameters read so far of the current element, right to left; where the
  // parameter being read ends; and whether the scan is inside a quoted-string.
  let parametersFromRight: string[] = []
  let parameterEnd = forwarded.length
  let insideQuotes = false
  let index = forwarded.length - 1

  while (index >= 0 && elementsFromRight.length < count) {
    const character = forwarded.charAt(index)
    const isBoundary = !insideQuotes && (character === "," || character === ";")

    if (character === '"' && !(insideQuotes && isEscapedQuote(forwarded, index))) {
      insideQuotes = !insideQuotes
    }
    if (isBoundary) {
      parametersFromRight.push(forwarded.slice(index + 1, parameterEnd))
      parameterEnd = index
    }
    if (isBoundary && character === ",") {
      if (elementHasText(parametersFromRight)) {
        elementsFromRight.push(parametersFromRight.toReversed())
      }
      parametersFromRight = []
    }
    index--
  }

  if (elementsFromRight.length === count) return elementsFromRight.toReversed()
  if (insideQuotes) return undefined

  parametersFromRight.push(forwarded.slice(0, parameterEnd))
  if (elementHasText(parametersFromRight)) elementsFromRight.push(parametersFromRight.toReversed())
  return elementsFromRight.toReversed()
}

/** A backslash and the character it escapes inside a quoted-string (RFC 9110 §5.6.4). */
const QUOTED_PAIR = /\\(.)/gs

/** A quoted-string's content, its outer quotes dropped and each escape resolved. */
const unquotedValue = (rawValue: string): string => {
  const isQuoted = rawValue.length >= 2 && rawValue.startsWith('"') && rawValue.endsWith('"')

  if (!isQuoted) return rawValue
  return rawValue.slice(1, -1).replace(QUOTED_PAIR, "$1")
}

/** A parameter's value when it is named `for`, in any letter case. */
const forParameterValue = (parameter: string): string | undefined => {
  const separatorIndex = parameter.indexOf("=")

  if (separatorIndex === -1) return undefined

  const name = trimOptionalWhitespace(parameter.slice(0, separatorIndex))

  if (name.toLowerCase() !== "for") return undefined
  return unquotedValue(trimOptionalWhitespace(parameter.slice(separatorIndex + 1)))
}

/**
 * The value of an RFC 7239 element's `for` parameter. Only a parameter named
 * `for` counts, never `for=` text inside another parameter's value. RFC 7239
 * §4 allows each parameter once per element, so an element with two `for`
 * parameters reports no peer.
 */
const forwardedForValue = (parameters: ReadonlyArray<string>): string | undefined => {
  const forValues = parameters.map(forParameterValue).filter((value) => value !== undefined)
  const hasOneForParameter = forValues.length === 1

  if (!hasOneForParameter) return undefined
  return forValues[0] || undefined
}

/**
 * RFC 7239 §6 node value: a bracketed IPv6 address (`[2001:db8::17]`), or an
 * IPv4 address, `unknown` or an obfuscated identifier, followed by an
 * optional port of digits or an obfuscated port. `ipv6` captures the address
 * without its brackets; `name` the unbracketed form. A value with more than
 * one colon and no brackets is not a node (a bare IPv6 from a non-compliant
 * proxy) and does not match. A regex is needed here because `URL.parse`
 * keeps the brackets on an IPv6 hostname.
 */
const FORWARDED_NODE = /^(?:\[(?<ipv6>[^\]]+)\]|(?<name>[^:]+))(?::(?:\d{1,5}|_[A-Za-z0-9._-]+))?$/

/** RFC 7239 §6.3 obfuscated identifier: an underscore, then letters, digits, ".", "_" or "-". */
const OBFUSCATED_NODE_NAME = /^_[A-Za-z0-9._-]+$/

/**
 * The key shared by every client with no usable address: one a proxy reports
 * as `unknown` or by an obfuscated identifier, or one whose socket has no
 * remote address. RFC 7239 §8.3 has a proxy generate obfuscated identifiers
 * per request, so keying on one would give each request its own rate-limit
 * allowance.
 */
const UNREPORTED_CLIENT_KEY = "unknown"

/**
 * The rate-limit key for a trusted `for=` node:
 *
 * - an IP address → the address with brackets and port stripped, so an IPv6
 *   visitor keys the limiter and logs the way an IPv4 visitor does; an
 *   unbracketed IPv6 address, which non-compliant proxies write, counts too
 * - `unknown` or an obfuscated identifier → UNREPORTED_CLIENT_KEY
 * - any other text → undefined, because it is not a node
 */
const forwardedNodeKey = (forValue: string): string | undefined => {
  const node = FORWARDED_NODE.exec(forValue)?.groups
  // "[2001:db8::17]:4711" → "2001:db8::17", "203.0.113.7:4711" → "203.0.113.7"
  const address = node?.ipv6 ?? node?.name ?? forValue

  // isIP returns 4 or 6 for an address and 0 for anything else.
  if (isIP(address) !== 0) return address

  const reportsNoAddress = address.toLowerCase() === "unknown" || OBFUSCATED_NODE_NAME.test(address)

  if (reportsNoAddress) return UNREPORTED_CLIENT_KEY
  return undefined
}

/**
 * An address without the port some proxies append in X-Forwarded-For
 * (`203.0.113.7:4711`, `[2001:db8::17]:4711`), so each source port of one
 * visitor does not get its own rate-limit bucket. Anything else, a bare IPv6
 * address included, is returned unchanged.
 */
const addressWithoutPort = (ip: string): string => {
  const node = FORWARDED_NODE.exec(ip)?.groups
  const address = node?.ipv6 ?? node?.name

  if (address && isIP(address) !== 0) return address
  return ip
}

/**
 * The client's `for=` value in an RFC 7239 Forwarded header, counting
 * `hops` elements back from the end. The proxy that writes the header
 * appends its own peer last, so with one trusted proxy the client is the
 * last element; with a CDN in front of that proxy the last element is the
 * CDN and the client is the one before it:
 *
 *     for=203.0.113.7, for=172.69.1.1        hops=1 → 172.69.1.1 (the CDN)
 *     ^ client          ^ CDN                 hops=2 → 203.0.113.7 (the client)
 *     for=203.0.113.7, by=10.9.8.7;proto=https   hops=1 → undefined (no for=)
 *
 * Counting from the end matters: a client can prepend its own elements
 * whenever the edge proxy appends (as API Gateway does) rather than
 * replaces, so only the trailing elements are proxy-written.
 *
 * - Every one of the last `hops` elements must carry `for=`, or the result
 *   is undefined. A trusted proxy that writes an element without `for=` did
 *   not report its peer, so any `for=` before that element is not the
 *   proxy's, and none can be trusted.
 * - A chain shorter than `hops` is checked whole and yields its first
 *   element — the same rule Express applies to X-Forwarded-For when every
 *   hop is trusted.
 * - Only the last `hops` elements are parsed, so text a client wrote ahead
 *   of them cannot change the result, however malformed.
 * - The client's node becomes a key as `forwardedNodeKey` says.
 */
const forwardedClientIpBehindHops = ({
  forwarded,
  hops,
}: {
  forwarded: string
  hops: number
}): string | undefined => {
  // hops=1 keeps the last element, hops=2 the last two, and so on; a chain
  // shorter than hops keeps every element.
  const trustedElements = trailingForwardedElements(forwarded, hops)

  if (!trustedElements) return undefined

  const trustedForValues = trustedElements.map(forwardedForValue)
  const clientForValue = trustedForValues[0]
  const chainIsUnbroken = trustedForValues.every(Boolean)

  if (!clientForValue || !chainIsUnbroken) return undefined
  return forwardedNodeKey(clientForValue)
}

/**
 * Real client IP for logging and rate limiting.
 *
 * `trustForwardedHops` is how many trailing `for=` elements of the RFC 7239
 * Forwarded header (https://www.rfc-editor.org/rfc/rfc7239) were written by
 * proxies the deployment controls — the same shape as Express's `trust
 * proxy` hop count for X-Forwarded-For. Any client can send a `Forwarded`
 * header, so it is only safe to read when the proxy connecting to this
 * server writes it.
 *
 * - `0` — ignore the header entirely.
 * - `1` — one trusted proxy; its appended peer is the client.
 * - `2` — a CDN fronts the proxy; the peer is the CDN and the client is
 *   the element before it.
 */
const extractClientIp = (
  req: Pick<Request, "headers" | "ip">,
  trustForwardedHops: number,
): string => {
  if (trustForwardedHops > 0) {
    // Node's HTTP parser joins duplicate header lines into one string, but
    // middleware or custom stacks can deliver an array instead — join
    // explicitly so the element count spans every line, never just the
    // first.
    const forwardedHeader = req.headers["forwarded"]
    const forwarded = Array.isArray(forwardedHeader) ? forwardedHeader.join(", ") : forwardedHeader

    if (forwarded) {
      const clientIp = forwardedClientIpBehindHops({
        forwarded,
        hops: trustForwardedHops,
      })

      if (clientIp) return clientIp
    }
  }

  // req.ip is undefined only when the socket has no remote address, as after
  // the client disconnects.
  return req.ip ? addressWithoutPort(req.ip) : UNREPORTED_CLIENT_KEY
}

/**
 * The `CDN-Client-IP` header's value when it is exactly one IP address.
 * The name is this project's own. The operator's CDN rule writes it, and
 * while API Gateway admits clients without the CDN's certificate,
 * scripts/gateway-domain.ts has the gateway remove it.
 *
 * A CDN that overwrites the header writes a bare address, so any other shape
 * did not come from it, and none of it is trusted:
 *
 * - several header lines, or a comma-separated list
 * - a port suffix, brackets or surrounding spaces
 * - an empty value or text that is not an address
 */
const cdnClientIp = (headers: Request["headers"]): string | undefined => {
  const headerValue = headers["cdn-client-ip"]

  if (typeof headerValue !== "string") return undefined

  // isIP returns 4 or 6 for an address and 0 for anything else.
  if (isIP(headerValue) === 0) return undefined
  return headerValue
}

/** The client IP of one request, for logging and rate limiting. */
export type ClientIpResolver = (req: Pick<Request, "headers" | "ip">) => string

/**
 * Builds the deployment's one client-IP rule from its settings, so every
 * route, limiter and log line resolves a request the same way.
 *
 * `trustCdnClientIpHeader` reads the client IP from a `CDN-Client-IP` header
 * holding one address, before the Forwarded header and `req.ip`. Any
 * client can send this header, so it is only safe when a CDN that overwrites
 * it is the only way to reach the server.
 */
export const createClientIpResolver = ({
  trustForwardedHops,
  trustCdnClientIpHeader,
}: {
  trustForwardedHops: number
  trustCdnClientIpHeader: boolean
}): ClientIpResolver => {
  if (!trustCdnClientIpHeader) return (req) => extractClientIp(req, trustForwardedHops)
  return (req) => cdnClientIp(req.headers) ?? extractClientIp(req, trustForwardedHops)
}
