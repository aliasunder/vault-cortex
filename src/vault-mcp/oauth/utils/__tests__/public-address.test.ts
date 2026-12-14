import { describe, expect, it } from "vitest"
import { isIpHostname, isPublicAddress } from "../public-address.js"

describe("isPublicAddress", () => {
  // One address inside each refused range, with the nearest address outside it
  // that no other refused range holds.
  it.each([
    { range: "0.0.0.0/8", inside: "0.255.255.255", outside: "1.0.0.0" },
    { range: "10.0.0.0/8", inside: "10.0.0.0", outside: "9.255.255.255" },
    { range: "100.64.0.0/10", inside: "100.127.255.255", outside: "100.128.0.0" },
    { range: "127.0.0.0/8", inside: "127.0.0.1", outside: "128.0.0.0" },
    { range: "169.254.0.0/16", inside: "169.254.169.254", outside: "169.255.0.0" },
    { range: "172.16.0.0/12", inside: "172.31.255.255", outside: "172.32.0.0" },
    { range: "192.0.0.0/24", inside: "192.0.0.255", outside: "192.0.1.0" },
    { range: "192.0.2.0/24", inside: "192.0.2.0", outside: "192.0.3.0" },
    { range: "192.88.99.0/24", inside: "192.88.99.255", outside: "192.88.100.0" },
    { range: "192.168.0.0/16", inside: "192.168.1.1", outside: "192.169.0.0" },
    { range: "198.18.0.0/15", inside: "198.19.255.255", outside: "198.20.0.0" },
    { range: "198.51.100.0/24", inside: "198.51.100.0", outside: "198.51.99.255" },
    { range: "203.0.113.0/24", inside: "203.0.113.255", outside: "203.0.114.0" },
    { range: "224.0.0.0/4", inside: "224.0.0.0", outside: "223.255.255.255" },
    // Every address above 223.255.255.255 is refused, so this range has no
    // neighbour of its own outside it.
    { range: "240.0.0.0/4", inside: "255.255.255.255", outside: "223.255.255.255" },
    { range: "2001::/23", inside: "2001:1ff:ffff::", outside: "2001:200::" },
    { range: "2001:db8::/32", inside: "2001:db8:ffff::", outside: "2001:db9::" },
    { range: "2002::/16", inside: "2002:a00:1::", outside: "2003::" },
    { range: "3fff::/20", inside: "3fff:fff:ffff::", outside: "3fff:1000::" },
  ])("refuses $range and accepts the address next to it", ({ inside, outside }) => {
    expect({ inside: isPublicAddress(inside), outside: isPublicAddress(outside) }).toEqual({
      inside: false,
      outside: true,
    })
  })

  it.each([
    {
      label: "the last address below 2000::/3",
      address: "1fff:ffff:ffff:ffff:ffff:ffff:ffff:ffff",
    },
    { label: "the first address above 2000::/3", address: "4000::" },
    { label: "loopback", address: "::1" },
    { label: "the unspecified address", address: "::" },
    { label: "a private address written as IPv6", address: "::ffff:10.0.0.1" },
    { label: "a public address written as IPv6", address: "::ffff:8.8.8.8" },
    { label: "the well-known NAT64 range", address: "64:ff9b::a00:1" },
    { label: "a local NAT64 range", address: "64:ff9b:1::" },
    { label: "a unique local address", address: "fd00::1" },
    { label: "a link-local address", address: "fe80::1" },
    { label: "a site-local address", address: "fec0::1" },
    { label: "a multicast address", address: "ff02::1" },
    { label: "a segment routing address", address: "5f00::1" },
  ])("refuses $label", ({ address }) => {
    expect(isPublicAddress(address)).toBe(false)
  })

  it.each([
    { label: "Google's IPv4 resolver", address: "8.8.8.8" },
    { label: "Google's IPv6 resolver", address: "2001:4860:4860::8888" },
    { label: "Cloudflare's IPv6 resolver", address: "2606:4700:4700::1111" },
  ])("accepts $label", ({ address }) => {
    expect(isPublicAddress(address)).toBe(true)
  })

  it.each(["", "example.com", "8.8.8", "8.8.8.8:443", "[2606:4700:4700::1111]"])(
    "refuses %j, which is not an IP address",
    (text) => {
      expect(isPublicAddress(text)).toBe(false)
    },
  )
})

describe("isIpHostname", () => {
  it.each([
    { url: "https://127.0.0.1/c", isIp: true },
    { url: "https://2130706433/c", isIp: true },
    { url: "https://0x7f.1/c", isIp: true },
    { url: "https://127.0.0.1./c", isIp: true },
    { url: "https://[::1]/c", isIp: true },
    { url: "https://[2606:4700:4700::1111]/c", isIp: true },
    { url: "https://localhost/c", isIp: false },
    { url: "https://1.example/c", isIp: false },
  ])("answers $isIp for the host of $url", ({ url, isIp }) => {
    expect(isIpHostname(new URL(url).hostname)).toBe(isIp)
  })
})
