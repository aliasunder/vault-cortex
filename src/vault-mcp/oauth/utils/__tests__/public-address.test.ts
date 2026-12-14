import { describe, expect, it } from "vitest"
import { isIpHostname, isPublicAddress } from "../public-address.js"

describe("isPublicAddress", () => {
  // Both ends of each refused range, so one that shrinks, or grows over a public
  // address, fails. `neighbours` are the addresses just outside it that no other
  // refused range holds. 240.0.0.0/4 has none, because it runs from the end of
  // 224.0.0.0/4 to the last IPv4 address.
  it.each([
    { range: "0.0.0.0/8", first: "0.0.0.0", last: "0.255.255.255", neighbours: ["1.0.0.0"] },
    {
      range: "10.0.0.0/8",
      first: "10.0.0.0",
      last: "10.255.255.255",
      neighbours: ["9.255.255.255", "11.0.0.0"],
    },
    {
      range: "100.64.0.0/10",
      first: "100.64.0.0",
      last: "100.127.255.255",
      neighbours: ["100.63.255.255", "100.128.0.0"],
    },
    {
      range: "127.0.0.0/8",
      first: "127.0.0.0",
      last: "127.255.255.255",
      neighbours: ["126.255.255.255", "128.0.0.0"],
    },
    {
      range: "169.254.0.0/16",
      first: "169.254.0.0",
      last: "169.254.255.255",
      neighbours: ["169.253.255.255", "169.255.0.0"],
    },
    {
      range: "172.16.0.0/12",
      first: "172.16.0.0",
      last: "172.31.255.255",
      neighbours: ["172.15.255.255", "172.32.0.0"],
    },
    {
      range: "192.0.0.0/24",
      first: "192.0.0.0",
      last: "192.0.0.255",
      neighbours: ["191.255.255.255", "192.0.1.0"],
    },
    {
      range: "192.0.2.0/24",
      first: "192.0.2.0",
      last: "192.0.2.255",
      neighbours: ["192.0.1.255", "192.0.3.0"],
    },
    {
      range: "192.88.99.0/24",
      first: "192.88.99.0",
      last: "192.88.99.255",
      neighbours: ["192.88.98.255", "192.88.100.0"],
    },
    {
      range: "192.168.0.0/16",
      first: "192.168.0.0",
      last: "192.168.255.255",
      neighbours: ["192.167.255.255", "192.169.0.0"],
    },
    {
      range: "198.18.0.0/15",
      first: "198.18.0.0",
      last: "198.19.255.255",
      neighbours: ["198.17.255.255", "198.20.0.0"],
    },
    {
      range: "198.51.100.0/24",
      first: "198.51.100.0",
      last: "198.51.100.255",
      neighbours: ["198.51.99.255", "198.51.101.0"],
    },
    {
      range: "203.0.113.0/24",
      first: "203.0.113.0",
      last: "203.0.113.255",
      neighbours: ["203.0.112.255", "203.0.114.0"],
    },
    {
      range: "224.0.0.0/4",
      first: "224.0.0.0",
      last: "239.255.255.255",
      neighbours: ["223.255.255.255"],
    },
    { range: "240.0.0.0/4", first: "240.0.0.0", last: "255.255.255.255", neighbours: [] },
    {
      range: "2001::/23",
      first: "2001::",
      last: "2001:1ff:ffff:ffff:ffff:ffff:ffff:ffff",
      neighbours: ["2000:ffff:ffff:ffff:ffff:ffff:ffff:ffff", "2001:200::"],
    },
    {
      range: "2001:db8::/32",
      first: "2001:db8::",
      last: "2001:db8:ffff:ffff:ffff:ffff:ffff:ffff",
      neighbours: ["2001:db7:ffff:ffff:ffff:ffff:ffff:ffff", "2001:db9::"],
    },
    {
      range: "2002::/16",
      first: "2002::",
      last: "2002:ffff:ffff:ffff:ffff:ffff:ffff:ffff",
      neighbours: ["2001:ffff:ffff:ffff:ffff:ffff:ffff:ffff", "2003::"],
    },
    {
      range: "3fff::/20",
      first: "3fff::",
      last: "3fff:fff:ffff:ffff:ffff:ffff:ffff:ffff",
      neighbours: ["3ffe:ffff:ffff:ffff:ffff:ffff:ffff:ffff", "3fff:1000::"],
    },
  ])("refuses both ends of $range and accepts its neighbours", ({ first, last, neighbours }) => {
    expect({
      ends: [first, last].map(isPublicAddress),
      neighbours: neighbours.map(isPublicAddress),
    }).toEqual({ ends: [false, false], neighbours: neighbours.map(() => true) })
  })

  it.each([
    { label: "this computer", address: "127.0.0.1" },
    { label: "a cloud provider's metadata service", address: "169.254.169.254" },
    { label: "a home network", address: "192.168.1.1" },
    { label: "a private address carried by 6to4", address: "2002:a00:1::" },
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
