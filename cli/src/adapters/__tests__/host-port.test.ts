import { createServer, type Server } from "node:net"
import { describe, expect, it, onTestFinished, vi } from "vitest"

import { hostPort } from "../host-port.js"

// Real sockets, except where a test makes the next server's listen fail, or
// succeed without holding the port.
vi.mock("node:net", { spy: true })

/** Listens on a port the OS picks on this address; undefined when the host lacks the address. */
const listenOn = async (address: string): Promise<Server | undefined> => {
  const server = createServer()
  const listening = await new Promise<boolean>((resolveListen) => {
    server.once("error", () => resolveListen(false))
    server.listen({ host: address, port: 0, exclusive: true }, () => resolveListen(true))
  })
  return listening ? server : undefined
}

const portOf = (server: Server): number => {
  const serverAddress = server.address()

  if (typeof serverAddress !== "object" || !serverAddress) throw new Error("server has no port")
  return serverAddress.port
}

/** Holds a port on the address until the test ends, and returns it. */
const holdPort = async (address: string): Promise<number> => {
  const server = await listenOn(address)

  if (!server) throw new Error(`cannot listen on ${address}`)
  onTestFinished(() => {
    server.close()
  })
  return portOf(server)
}

/**
 * Makes the next server isInUse creates fail its listen with the given code,
 * as a "::" listen does on a host without IPv6 (EAFNOSUPPORT) or with IPv6
 * turned off (EADDRNOTAVAIL), or a listen on a port below 1024 does for a
 * user who may not bind it (EACCES); later servers are real.
 */
const failNextListenWith = (errorCode: string): void => {
  const failingServer = createServer()
  // Counts start here, so a test can tell how many servers isInUse made: for
  // an empty address, the failing "::" one and the 0.0.0.0 one.
  vi.mocked(createServer).mockClear()
  // An own property, so only this server's listen fails: vi.spyOn would
  // replace Server.prototype.listen, which every server shares.
  failingServer.listen = () => {
    const listenError = Object.assign(new Error(`listen ${errorCode}`), {
      code: errorCode,
    })
    process.nextTick(() => failingServer.emit("error", listenError))
    return failingServer
  }
  vi.mocked(createServer).mockImplementationOnce(() => failingServer)
}

/** Makes the next server isInUse creates listen without holding a port, as macOS lets "::" beside a 0.0.0.0 holder. */
const letNextListenThrough = (): void => {
  const passingServer = createServer()
  vi.mocked(createServer).mockClear()
  passingServer.listen = (...listenArgs: unknown[]) => {
    const onListening = listenArgs.at(-1)

    if (typeof onListening === "function") process.nextTick(() => onListening())
    return passingServer
  }
  vi.mocked(createServer).mockImplementationOnce(() => passingServer)
}

/** Whether this host can listen on ::1; hosts without IPv6 skip that test. */
const ipv6LoopbackServer = await listenOn("::1")
ipv6LoopbackServer?.close()

describe("hostPort.isInUse", () => {
  it("reports a port another program listens on at that address as in use", async () => {
    const heldPort = await holdPort("127.0.0.1")

    expect(await hostPort.isInUse({ address: "127.0.0.1", port: heldPort })).toBe(true)
  })

  it("reports a port nothing holds as free", async () => {
    const releasedServer = await listenOn("127.0.0.1")

    if (!releasedServer) throw new Error("cannot listen on 127.0.0.1")
    const releasedPort = portOf(releasedServer)
    await new Promise((resolveClose) => releasedServer.close(resolveClose))

    expect(await hostPort.isInUse({ address: "127.0.0.1", port: releasedPort })).toBe(false)
  })

  it("counts a listen error other than EADDRINUSE, such as an address this host lacks, as free", async () => {
    // 192.0.2.1 is a documentation address (RFC 5737) no host is assigned,
    // so the listen fails with EADDRNOTAVAIL.
    expect(await hostPort.isInUse({ address: "192.0.2.1", port: 8000 })).toBe(false)
  })

  it("counts a port this user may not bind (EACCES) as free, since Docker binds it with its own rights", async () => {
    failNextListenWith("EACCES")

    expect(await hostPort.isInUse({ address: "127.0.0.1", port: 80 })).toBe(false)
    expect(vi.mocked(createServer)).toHaveBeenCalledTimes(1)
  })

  it("reports a port held on every IPv4 address as in use for an empty address", async () => {
    const heldPort = await holdPort("0.0.0.0")

    expect(await hostPort.isInUse({ address: "", port: heldPort })).toBe(true)
  })

  it('finds a 0.0.0.0 holder for an empty address though the "::" listen succeeds, as on macOS', async () => {
    const heldPort = await holdPort("0.0.0.0")
    letNextListenThrough()

    expect(await hostPort.isInUse({ address: "", port: heldPort })).toBe(true)
    expect(vi.mocked(createServer)).toHaveBeenCalledTimes(2)
  })

  it.each([
    { label: "without IPv6", errorCode: "EAFNOSUPPORT" },
    { label: "with IPv6 turned off", errorCode: "EADDRNOTAVAIL" },
  ])("finds a 0.0.0.0 holder for an empty address on a host $label", async ({ errorCode }) => {
    const heldPort = await holdPort("0.0.0.0")
    failNextListenWith(errorCode)

    expect(await hostPort.isInUse({ address: "", port: heldPort })).toBe(true)
    expect(vi.mocked(createServer)).toHaveBeenCalledTimes(2)
  })

  it("reports a free port as free on a host without IPv6", async () => {
    const releasedServer = await listenOn("0.0.0.0")

    if (!releasedServer) throw new Error("cannot listen on 0.0.0.0")
    const releasedPort = portOf(releasedServer)
    await new Promise((resolveClose) => releasedServer.close(resolveClose))
    failNextListenWith("EAFNOSUPPORT")

    expect(await hostPort.isInUse({ address: "", port: releasedPort })).toBe(false)
    expect(vi.mocked(createServer)).toHaveBeenCalledTimes(2)
  })

  it.skipIf(!ipv6LoopbackServer)(
    "tests an explicit :: on IPv6 only, so an IPv4 holder does not count",
    async () => {
      const heldPort = await holdPort("0.0.0.0")

      expect(await hostPort.isInUse({ address: "::", port: heldPort })).toBe(false)
    },
  )

  it.skipIf(!ipv6LoopbackServer)("reports a port held on ::1 as in use", async () => {
    const heldPort = await holdPort("::1")

    expect(await hostPort.isInUse({ address: "::1", port: heldPort })).toBe(true)
  })
})
