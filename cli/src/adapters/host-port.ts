/** Asks this machine's network stack whether a host port is free to listen on. */

import { createServer } from "node:net"

/**
 * Listens on the address and port, then closes. Resolves with the listen
 * error's code, or undefined when the listen succeeded.
 */
const tryListen = (params: { address: string; port: number }): Promise<string | undefined> => {
  const { address, port } = params
  return new Promise((resolveListen) => {
    const server = createServer()
    server.once("error", (listenError: NodeJS.ErrnoException) => {
      resolveListen(listenError.code ?? "UNKNOWN")
    })
    server.listen({ host: address, port, exclusive: true }, () => {
      server.close(() => resolveListen(undefined))
    })
  })
}

/**
 * Whether another program already holds the port on the address an install
 * publishes on, given without brackets (`::1`, not `[::1]`):
 * - only EADDRINUSE counts. A port below 1024 that this user may not bind
 *   (EACCES), or an address family the host lacks, counts as free, since
 *   Docker, which binds with its own rights, may still succeed;
 * - an empty address publishes on every address, so the test listens on
 *   "::", which covers IPv4 too, or on "0.0.0.0" when the host has no IPv6.
 */
const isInUse = async (params: { address: string; port: number }): Promise<boolean> => {
  const { address, port } = params

  if (address) return (await tryListen({ address, port })) === "EADDRINUSE"
  const everyAddressError = await tryListen({ address: "::", port })

  if (everyAddressError === "EAFNOSUPPORT" || everyAddressError === "EADDRNOTAVAIL") {
    return (await tryListen({ address: "0.0.0.0", port })) === "EADDRINUSE"
  }
  return everyAddressError === "EADDRINUSE"
}

export const hostPort = { isInUse }
