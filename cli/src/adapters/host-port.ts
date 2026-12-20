/** Asks this machine's network stack whether a host port is free to listen on. */

import { createServer } from "node:net"

/**
 * Listens on the address and port, then closes. Resolves with the listen
 * error's code, or undefined when the listen succeeded.
 */
const tryListen = (params: {
  address: string
  port: number
  /** Listen on IPv6 only, as Docker does for a `[::]` BIND_ADDRESS. */
  ipv6Only: boolean
}): Promise<string | undefined> => {
  const { address, port, ipv6Only } = params
  return new Promise((resolveListen) => {
    const server = createServer()
    server.once("error", (listenError: NodeJS.ErrnoException) => {
      resolveListen(listenError.code ?? "UNKNOWN")
    })
    server.listen({ host: address, port, ipv6Only }, () => {
      server.close(() => resolveListen(undefined))
    })
  })
}

/**
 * The test for an empty address, which publishes on every address: it
 * listens on "::", which covers IPv4 too, or on "0.0.0.0" when the host has
 * no IPv6.
 */
const isInUseOnEveryAddress = async (port: number): Promise<boolean> => {
  const everyAddressError = await tryListen({ address: "::", port, ipv6Only: false })

  if (everyAddressError === "EAFNOSUPPORT" || everyAddressError === "EADDRNOTAVAIL") {
    return (await tryListen({ address: "0.0.0.0", port, ipv6Only: false })) === "EADDRINUSE"
  }
  return everyAddressError === "EADDRINUSE"
}

/**
 * Whether another program already holds the port on the address an install
 * publishes on, given without brackets (`::1`, not `[::1]`). Only EADDRINUSE
 * counts. A port below 1024 that this user may not bind (EACCES), or an
 * address family the host lacks, counts as free, since Docker, which binds
 * with its own rights, may still succeed.
 */
const isInUse = async (params: { address: string; port: number }): Promise<boolean> => {
  const { address, port } = params

  if (!address) return isInUseOnEveryAddress(port)
  // An explicit "::" is Docker's IPv6-only publication; only an empty address
  // publishes on every IPv4 and IPv6 address.
  return (await tryListen({ address, port, ipv6Only: address === "::" })) === "EADDRINUSE"
}

export const hostPort = { isInUse }
