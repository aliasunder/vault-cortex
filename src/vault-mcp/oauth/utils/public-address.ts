/** Tells a public internet address from one inside a private network. */

import { BlockList, isIP } from "node:net"

// The special-purpose IPv4 ranges that lead to no public server, plus multicast
// (224.0.0.0/4).
// https://www.iana.org/assignments/iana-ipv4-special-registry
const REFUSED_IPV4_RANGES = [
  ["0.0.0.0", 8],
  ["10.0.0.0", 8],
  ["100.64.0.0", 10],
  ["127.0.0.0", 8],
  ["169.254.0.0", 16],
  ["172.16.0.0", 12],
  ["192.0.0.0", 24],
  ["192.0.2.0", 24],
  ["192.88.99.0", 24],
  ["192.168.0.0", 16],
  ["198.18.0.0", 15],
  ["198.51.100.0", 24],
  ["203.0.113.0", 24],
  ["224.0.0.0", 4],
  ["240.0.0.0", 4],
] as const

// The only IPv6 range handed out for the public internet. Starting from it
// refuses everything else, an IPv4 address written as IPv6 included.
// https://www.iana.org/assignments/ipv6-address-space
const PUBLIC_IPV6_RANGE = ["2000::", 3] as const

// The special-purpose ranges inside it. 2002::/16 (6to4) carries an IPv4
// address, which could be a private one.
// https://www.iana.org/assignments/iana-ipv6-special-registry
const REFUSED_IPV6_RANGES = [
  ["2001::", 23],
  ["2001:db8::", 32],
  ["2002::", 16],
  ["3fff::", 20],
] as const

const createRangeList = (
  ranges: ReadonlyArray<readonly [network: string, prefixLength: number]>,
  family: "ipv4" | "ipv6",
): BlockList => {
  const rangeList = new BlockList()

  for (const [network, prefixLength] of ranges) {
    rangeList.addSubnet(network, prefixLength, family)
  }
  return rangeList
}

const refusedIpv4 = createRangeList(REFUSED_IPV4_RANGES, "ipv4")
const publicIpv6 = createRangeList([PUBLIC_IPV6_RANGE], "ipv6")
const refusedIpv6 = createRangeList(REFUSED_IPV6_RANGES, "ipv6")

/** Whether an IP address is on the public internet. Text that is not an IP
 *  address is not. */
export const isPublicAddress = (address: string): boolean => {
  switch (isIP(address)) {
    case 4:
      return !refusedIpv4.check(address, "ipv4")
    case 6:
      return publicIpv6.check(address, "ipv6") && !refusedIpv6.check(address, "ipv6")
    default:
      return false
  }
}

/** Whether a URL's host is an IP address and not a name. Takes the form
 *  `URL.hostname` gives, which keeps the brackets on an IPv6 address and
 *  writes every spelling of an IPv4 address as four numbers. */
export const isIpHostname = (hostname: string): boolean => {
  return hostname.startsWith("[") || isIP(hostname) !== 0
}
