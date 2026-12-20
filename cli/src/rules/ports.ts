import type { PublishedPort } from "../adapters/docker.js"

/** Default host port — matches the container's internal port. */
export const DEFAULT_PORT = 8000

/** The highest TCP port number. */
const HIGHEST_PORT = 65535

/** Host ports that containers on this machine publish, mapped to each container's name. */
export type PortsInUse = ReadonlyMap<number, string>

/**
 * The port an install asks for: one given by --port, the default, or none
 * known yet, as for a reused install whose .env is in another folder.
 */
export type PortRequest = { kind: "flag"; port: string } | { kind: "default" } | { kind: "unknown" }

/**
 * What to do with a port request:
 * - use: write these settings (an empty record keeps the default port);
 * - taken: another container publishes the requested port;
 * - ask: no port is known, so the user picks one.
 */
export type PortDecision =
  | { kind: "use"; settings: Record<string, string> }
  | { kind: "taken"; port: string; containerName: string }
  | { kind: "ask" }

/**
 * Plain digits with no leading zero, in the TCP port range. Number() coercion
 * is not enough: it accepts "1e4", "0x1F40" and "+9000". A leading zero would
 * reach the .env and PUBLIC_URL as written ("08000") while the port in use is
 * 8000.
 */
export const isValidPort = (value: string): boolean => {
  return /^[1-9]\d*$/.test(value) && Number(value) <= HIGHEST_PORT
}

/** What isValidPort accepts, in the words every invalid-port error uses. */
export const VALID_PORT_RANGE = `a whole number between 1 and ${HIGHEST_PORT}, with no leading zero`

/** The error for a .env PORT value that isn't a port; callers add where to fix it. */
export const describeInvalidEnvPort = (portValue: string): string => {
  return `PORT "${portValue}" is not a valid port — use ${VALID_PORT_RANGE}.`
}

export const portInUseMessage = (params: { port: string; containerName: string }): string => {
  return `Port ${params.port} is already used by the "${params.containerName}" container on this machine.`
}

/**
 * The first port, counting up from the default, that no container publishes,
 * or undefined when containers publish every port from the default to 65535.
 */
export const suggestFreePort = (portsInUse: PortsInUse): string | undefined => {
  // A loop, not recursion: a container can publish tens of thousands of
  // consecutive host ports, which would overflow the stack.
  let candidatePort = DEFAULT_PORT

  while (candidatePort <= HIGHEST_PORT && portsInUse.has(candidatePort)) candidatePort += 1
  return candidatePort <= HIGHEST_PORT ? String(candidatePort) : undefined
}

export const buildPortsInUse = (publishedPorts: ReadonlyArray<PublishedPort>): PortsInUse => {
  return new Map(publishedPorts.map(({ hostPort, containerName }) => [hostPort, containerName]))
}

/**
 * Start and restart replace the install's own container, so only other
 * containers' ports are taken.
 */
export const portsOfOtherContainers = (
  publishedPorts: ReadonlyArray<PublishedPort>,
  ownContainerName: string,
): PortsInUse => {
  // buildPortsInUse keeps one container per port, so filtering first keeps a
  // port taken when this container and another one both publish it.
  const otherContainersPorts = publishedPorts.filter((publishedPort) => {
    return publishedPort.containerName !== ownContainerName
  })
  return buildPortsInUse(otherContainersPorts)
}

/** Host addresses that mean "every address", by the family they cover. */
const EVERY_ADDRESS_FAMILY: ReadonlyMap<string, "both" | "ipv4" | "ipv6"> = new Map([
  ["", "both"],
  ["0.0.0.0", "ipv4"],
  ["::", "ipv6"],
  ["[::]", "ipv6"],
])

/** An IPv6 address as Docker prints it: BIND_ADDRESS writes `[::1]`, inspect prints `::1`. */
export const withoutBrackets = (hostAddress: string): string => {
  return hostAddress.startsWith("[") && hostAddress.endsWith("]")
    ? hostAddress.slice(1, -1)
    : hostAddress
}

/** The address family of a specific host address, IPv6 with or without brackets. */
const addressFamily = (hostAddress: string): "ipv4" | "ipv6" => {
  return hostAddress.includes(":") ? "ipv6" : "ipv4"
}

/**
 * Whether two host addresses can't both publish one port:
 * - an empty address (every IPv4 and IPv6 address) overlaps any address;
 * - 0.0.0.0 overlaps every IPv4 address, and :: (or [::]) every IPv6 address,
 *   so 0.0.0.0 and :: do not overlap each other;
 * - two specific addresses overlap only when they are the same, brackets aside.
 */
const addressesOverlap = (firstAddress: string, secondAddress: string): boolean => {
  const firstEvery = EVERY_ADDRESS_FAMILY.get(firstAddress)
  const secondEvery = EVERY_ADDRESS_FAMILY.get(secondAddress)

  if (firstEvery === "both" || secondEvery === "both") return true
  if (firstEvery) return firstEvery === (secondEvery ?? addressFamily(secondAddress))
  if (secondEvery) return secondEvery === addressFamily(firstAddress)
  return withoutBrackets(firstAddress) === withoutBrackets(secondAddress)
}

/**
 * The running container, other than the install's own, whose TCP port would
 * stop `docker run` from publishing the install's port on its address, or
 * undefined. A stopped container holds no port, and a UDP publication or one
 * on another specific address does not collide with the install's TCP port.
 */
export const findConflictingContainer = (params: {
  publishedPorts: ReadonlyArray<PublishedPort>
  instanceName: string
  port: number
  bindAddress: string
}): string | undefined => {
  const { publishedPorts, instanceName, port, bindAddress } = params
  const conflictingPort = publishedPorts.find((publishedPort) => {
    return (
      publishedPort.running &&
      publishedPort.containerName !== instanceName &&
      publishedPort.hostPort === port &&
      publishedPort.protocol === "tcp" &&
      addressesOverlap(publishedPort.hostAddress, bindAddress)
    )
  })
  return conflictingPort?.containerName
}

/** Whether the install's own container is running and publishes this host port. */
export const ownContainerHoldsPort = (params: {
  publishedPorts: ReadonlyArray<PublishedPort>
  instanceName: string
  port: number
}): boolean => {
  const { publishedPorts, instanceName, port } = params
  return publishedPorts.some((publishedPort) => {
    return (
      publishedPort.running &&
      publishedPort.containerName === instanceName &&
      publishedPort.hostPort === port
    )
  })
}

/**
 * Returns the decision as data, without prompting, so the caller chooses how
 * to act on it: --yes refuses a taken port, while an interactive run asks.
 */
export const decidePort = (params: {
  request: PortRequest
  portsInUse: PortsInUse
}): PortDecision => {
  const { request, portsInUse } = params

  switch (request.kind) {
    case "unknown":
      return { kind: "ask" }
    case "default": {
      const containerName = portsInUse.get(DEFAULT_PORT)

      if (!containerName) return { kind: "use", settings: {} }
      return { kind: "taken", port: String(DEFAULT_PORT), containerName }
    }
    case "flag": {
      const containerName = portsInUse.get(Number(request.port))

      if (!containerName) return { kind: "use", settings: { PORT: request.port } }
      return { kind: "taken", port: request.port, containerName }
    }
  }
}
