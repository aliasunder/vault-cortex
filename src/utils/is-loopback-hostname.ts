const LOOPBACK_HOSTNAMES: ReadonlySet<string> = new Set(["localhost", "127.0.0.1", "[::1]"])

/** Whether a hostname is this machine's own loopback name. Takes the form
 *  `URL.hostname` and Express's `req.hostname` give, which keeps the brackets
 *  on an IPv6 address. */
export const isLoopbackHostname = (hostname: string): boolean => {
  return LOOPBACK_HOSTNAMES.has(hostname)
}
