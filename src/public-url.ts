import { isLoopbackHostname } from "./utils/is-loopback-hostname.js"
import { stripTrailingSlashes } from "./utils/strip-trailing-slashes.js"
import { urlHasCredentials } from "./utils/url-has-credentials.js"

/** Parses PUBLIC_URL, the address where clients sign in. The server writes it
 *  into every token and discovery document. Clients that send MCP_AUTH_TOKEN can
 *  use any address that reaches the server.
 *  - The server applies it when it starts and the AWS deploy before it creates
 *    anything (infra/settings.ts), so a deploy never ships an address the
 *    server refuses.
 *  - It must be a bare origin, because the server adds the paths, and https
 *    unless its host is localhost.
 *  - The CLI refuses the same values before it starts a container
 *    (validatePublicUrl in cli/src/rules/env-values.ts). */
export const parsePublicUrl = (publicUrl: string): URL => {
  // trim() also drops a pasted non-breaking space, which would make the URL
  // parser refuse the address.
  const serverUrl = URL.parse(publicUrl.trim())

  if (!serverUrl || (serverUrl.protocol !== "http:" && serverUrl.protocol !== "https:")) {
    throw new Error(
      "PUBLIC_URL must be an http:// or https:// URL (e.g. https://vault.example.com)",
    )
  }

  // A sign-in over plain http would cross the network unencrypted, so clients
  // accept http only for a server on their own machine.
  if (serverUrl.protocol === "http:" && !isLoopbackHostname(serverUrl.hostname)) {
    throw new Error(
      "PUBLIC_URL must be https, or http://localhost with your port (e.g. http://localhost:8000), because MCP clients refuse to sign in over http at any other address. To connect from other computers without https, set PUBLIC_URL to that localhost address, point clients at the server's own address and send MCP_AUTH_TOKEN as a bearer token.",
    )
  }

  // Credentials in the URL would be minted into every token's `iss`
  // claim and served by the discovery documents — refuse to start.
  if (urlHasCredentials(serverUrl)) {
    throw new Error("PUBLIC_URL must not contain credentials (user:password@)")
  }

  // A bare trailing ? or # parses to an empty search or hash, so check the raw string.
  if (publicUrl.includes("?") || publicUrl.includes("#")) {
    throw new Error("PUBLIC_URL must be a bare origin — no query string or fragment")
  }

  if (stripTrailingSlashes(serverUrl.pathname) !== "") {
    throw new Error(
      "PUBLIC_URL must be a bare origin — path prefixes are not supported (e.g. https://vault.example.com)",
    )
  }

  return serverUrl
}
