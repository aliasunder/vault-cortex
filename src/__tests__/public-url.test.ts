import { describe, it, expect } from "vitest"
import { parsePublicUrl } from "../public-url.js"

describe("parsePublicUrl", () => {
  it.each([
    { label: "an https origin", publicUrl: "https://vault.example.com" },
    { label: "http at localhost", publicUrl: "http://localhost:8000" },
    { label: "http at 127.0.0.1", publicUrl: "http://127.0.0.1:8000" },
    { label: "http at [::1]", publicUrl: "http://[::1]:8000" },
    { label: "trailing slashes", publicUrl: "https://vault.example.com//" },
  ])("accepts $label", ({ publicUrl }) => {
    expect(parsePublicUrl(publicUrl)).toEqual(new URL(publicUrl))
  })

  it("drops a non-breaking space pasted after the address, as the CLI does", () => {
    expect(parsePublicUrl("https://vault.example.com\u00a0").href).toBe(
      "https://vault.example.com/",
    )
  })

  it.each([
    { label: "a scheme other than http and https", publicUrl: "ws://vault.example.com" },
    { label: "an address without its scheme", publicUrl: "vault.example.com" },
  ])("refuses $label", ({ publicUrl }) => {
    expect(() => parsePublicUrl(publicUrl)).toThrow(
      new Error("PUBLIC_URL must be an http:// or https:// URL (e.g. https://vault.example.com)"),
    )
  })

  it("refuses plain http at an address that is not this machine", () => {
    expect(() => parsePublicUrl("http://192.168.1.20:8000")).toThrow(
      new Error(
        "PUBLIC_URL must be https, or http://localhost with your port (e.g. http://localhost:8000), because MCP clients refuse to sign in over http at any other address. To connect from other computers without https, set PUBLIC_URL to that localhost address, point clients at the server's own address and send MCP_AUTH_TOKEN as a bearer token.",
      ),
    )
  })

  it("refuses credentials", () => {
    expect(() => parsePublicUrl("https://user:fake-secret@vault.example.com")).toThrow(
      new Error("PUBLIC_URL must not contain credentials (user:password@)"),
    )
  })

  it.each([
    { label: "a query string", publicUrl: "https://vault.example.com?debug=1" },
    { label: "a fragment", publicUrl: "https://vault.example.com#section" },
    { label: "a bare trailing ?", publicUrl: "https://vault.example.com?" },
    { label: "a bare trailing #", publicUrl: "https://vault.example.com#" },
  ])("refuses $label", ({ publicUrl }) => {
    expect(() => parsePublicUrl(publicUrl)).toThrow(
      new Error("PUBLIC_URL must be a bare origin — no query string or fragment"),
    )
  })

  it("refuses a path", () => {
    expect(() => parsePublicUrl("https://vault.example.com/vault/")).toThrow(
      new Error(
        "PUBLIC_URL must be a bare origin — path prefixes are not supported (e.g. https://vault.example.com)",
      ),
    )
  })
})
