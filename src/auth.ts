/** Token rules for the Lambda authorizer and the Express server.
 *  - Both apply constant-time comparison and the token binding (iss and aud).
 *  - Only the Lambda authorizer parses the bearer header; Express takes the
 *    bearer from the MCP SDK's bearer middleware.
 *  - Only the Express side removes the whitespace a token picks up when it is
 *    pasted into the consent page.
 *  - The module also holds headerAsString, which the Express server's router
 *    and error handler use to read one value of a header Express may repeat. */

import { timingSafeEqual } from "node:crypto"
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
  // An absolute path, so a path prefix on the public URL is not carried over.
  audience: canonicalResourceUri(new URL("/mcp", serverUrl)),
})

/** A trimmed `Bearer <token>` header, with the token as group 1. The token starts at a non-space character, so a long
 *  run of spaces is read once instead of being retried from every position. */
const BEARER_HEADER_PATTERN = /^Bearer\s+(\S.*)$/i

/** Extracts the token from an `Authorization: Bearer <token>` header. Case-insensitive prefix. */
export const parseBearer = (header: string | undefined): string | null => {
  if (!header) return null

  const match = BEARER_HEADER_PATTERN.exec(header.trim())
  return match?.[1]?.trim() || null
}
