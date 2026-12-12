import { describe, it, expect } from "vitest"
import { isLoopbackHostname } from "../is-loopback-hostname.js"

describe("isLoopbackHostname", () => {
  it.each([
    { label: "localhost", url: "http://localhost:8000" },
    { label: "the IPv4 loopback address", url: "http://127.0.0.1:8000" },
    { label: "the IPv6 loopback address", url: "http://[::1]:8000" },
  ])("accepts $label", ({ url }) => {
    expect(isLoopbackHostname(new URL(url).hostname)).toBe(true)
  })

  it.each([
    { label: "a network address", url: "http://192.168.1.20:8000" },
    { label: "the wildcard address", url: "http://0.0.0.0:8000" },
    { label: "a domain that starts with localhost", url: "http://localhost.example.com" },
    { label: "another IPv6 address", url: "http://[2001:db8::1]:8000" },
  ])("refuses $label", ({ url }) => {
    expect(isLoopbackHostname(new URL(url).hostname)).toBe(false)
  })
})
