/** Token and request rules for the Lambda authorizer and the Express server.
 *  - Both apply constant-time comparison and the token binding (iss and aud).
 *  - Only the Lambda authorizer parses the bearer header; Express takes the
 *    bearer from the MCP SDK's bearer middleware.
 *  - Only the Express side uses the whitespace a typed token loses and the
 *    client IP behind trusted proxies. */

import { timingSafeEqual } from "node:crypto"
import { isIP } from "node:net"
import type { Request } from "express"
import { stripTrailingSlashes } from "./utils/strip-trailing-slashes.js"

/** A token typed on the consent page, with all its whitespace removed.
 *  - A 64-character token wraps in a narrow terminal, and selecting it copies
 *    the wrap as a newline, sometimes with spaces at either end.
 *  - A stored secret that holds whitespace could never match a typed token
 *    once its whitespace is removed. */
export const removeTypedTokenWhitespace = (token: string): string => {
  return token.replace(/\s+/g, "")
}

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
 * The value of an RFC 7239 element's `for` parameter. Only a parameter named
 * `for` counts, never `for=` text inside another parameter's value.
 */
const forwardedForValue = (element: string): string | undefined => {
  for (const pair of element.split(";")) {
    const separatorIndex = pair.indexOf("=")

    if (separatorIndex === -1) continue

    const name = pair.slice(0, separatorIndex).trim()

    if (name.toLowerCase() !== "for") continue

    const rawValue = pair.slice(separatorIndex + 1).trim()

    // RFC 7239 §4 allows a quoted-string value: drop one pair of quotes.
    const isQuoted = rawValue.length >= 2 && rawValue.startsWith('"') && rawValue.endsWith('"')
    const value = isQuoted ? rawValue.slice(1, -1) : rawValue

    return value || undefined
  }
  return undefined
}

/**
 * RFC 7239 §6 node value: a bracketed IPv6 address (`[2001:db8::17]`) or
 * an IPv4 address / obfuscated identifier, either followed by an optional
 * `:port`. `ipv6` captures the address without its brackets; `ipv4` the
 * unbracketed form. A value with more than one colon and no brackets is
 * not a node (a bare IPv6 from a non-compliant proxy) and does not match.
 * A regex is needed here because `URL.parse` keeps the brackets on an IPv6
 * hostname.
 */
const FORWARDED_NODE = /^(?:\[(?<ipv6>[^\]]+)\]|(?<ipv4>[^:]+))(?::[^:]*)?$/

/**
 * The address part of an RFC 7239 node: brackets and port stripped, so an
 * IPv6 visitor keys the rate limiter and logs the same way an IPv4 visitor
 * does. A value that is not a well-formed node is returned unchanged.
 */
const forwardedNodeAddress = (forValue: string): string => {
  const node = FORWARDED_NODE.exec(forValue)?.groups

  if (!node) return forValue

  // "[2001:db8::17]:4711" → "2001:db8::17", "203.0.113.7:4711" → "203.0.113.7"
  return node.ipv6 ?? node.ipv4 ?? forValue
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
 */
const forwardedClientIpBehindHops = ({
  forwarded,
  hops,
}: {
  forwarded: string
  hops: number
}): string | undefined => {
  // Stray commas leave empty elements, which no proxy writes.
  const elements = forwarded
    .split(",")
    .map((element) => element.trim())
    .filter((element) => element !== "")

  // hops=1 keeps the last element, hops=2 the last two, and so on; a chain
  // shorter than hops keeps every element.
  const trustedElements = elements.slice(-hops)
  const trustedForValues = trustedElements.map(forwardedForValue)
  const clientForValue = trustedForValues[0]
  const chainIsUnbroken = trustedForValues.every(Boolean)

  if (!clientForValue || !chainIsUnbroken) return undefined
  return forwardedNodeAddress(clientForValue)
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
  return req.ip ?? "unknown"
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
