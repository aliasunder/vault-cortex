import { execFileSync } from "node:child_process"
import { describe, it, expect } from "vitest"
import {
  canonicalResourceUri,
  createClientIpResolver,
  mcpResourceUrl,
  safeEqual,
  parseBearer,
  tokenBindingForServer,
  type ClientIpResolver,
} from "../auth.js"
import {
  TIMING_FLOOR_MS,
  assertLinearGrowth,
  measureCpuMedians,
} from "../vault-mcp/obsidian-markdown/__tests__/helpers/linear-timing.js"

/** A quadratic scan of a run this long takes minutes; a linear one takes
 *  milliseconds. */
const LONG_RUN_LENGTH = 1_000_000

/** Leaves room for the child's tsx start-up on a loaded machine. */
const CHILD_DEADLINE_MS = 20_000

describe("tokenBindingForServer", () => {
  it("derives the issuer with a trailing slash and the audience without one", () => {
    // The exact strings both verifiers compare against; a change to
    // either derivation shows up here.
    expect(tokenBindingForServer(new URL("https://mcp.example.com"))).toEqual({
      issuer: "https://mcp.example.com/",
      audience: "https://mcp.example.com/mcp",
    })
  })

  it("keeps a non-default port in both claims", () => {
    expect(tokenBindingForServer(new URL("http://127.0.0.1:8000"))).toEqual({
      issuer: "http://127.0.0.1:8000/",
      audience: "http://127.0.0.1:8000/mcp",
    })
  })

  it("keeps a path prefix in the issuer but not in the audience", () => {
    expect(tokenBindingForServer(new URL("https://mcp.example.com/vault/"))).toEqual({
      issuer: "https://mcp.example.com/vault/",
      audience: "https://mcp.example.com/mcp",
    })
  })
})

describe("mcpResourceUrl", () => {
  it("appends /mcp to the origin", () => {
    expect(mcpResourceUrl(new URL("https://mcp.example.com")).href).toBe(
      "https://mcp.example.com/mcp",
    )
  })

  it("replaces a path prefix rather than nesting under it", () => {
    expect(mcpResourceUrl(new URL("https://mcp.example.com/vault/")).href).toBe(
      "https://mcp.example.com/mcp",
    )
  })
})

describe("canonicalResourceUri", () => {
  it("keeps a canonical URI unchanged", () => {
    expect(canonicalResourceUri(new URL("https://mcp.example.com/mcp"))).toBe(
      "https://mcp.example.com/mcp",
    )
  })

  it("drops a trailing slash", () => {
    expect(canonicalResourceUri(new URL("https://mcp.example.com/mcp/"))).toBe(
      "https://mcp.example.com/mcp",
    )
  })

  it("drops the trailing slash of a bare origin", () => {
    expect(canonicalResourceUri(new URL("https://mcp.example.com/"))).toBe(
      "https://mcp.example.com",
    )
  })

  it("lowercases the scheme and host and drops a default port", () => {
    expect(canonicalResourceUri(new URL("HTTPS://MCP.Example.COM:443/mcp"))).toBe(
      "https://mcp.example.com/mcp",
    )
  })

  it("keeps a non-default port", () => {
    expect(canonicalResourceUri(new URL("http://127.0.0.1:8000/mcp"))).toBe(
      "http://127.0.0.1:8000/mcp",
    )
  })

  it("drops the query and fragment", () => {
    expect(canonicalResourceUri(new URL("https://mcp.example.com/mcp?x=1#frag"))).toBe(
      "https://mcp.example.com/mcp",
    )
  })

  it(
    "keeps a path of a million slashes followed by another character within a child deadline",
    () => {
      const authUrl = new URL("../auth.ts", import.meta.url).href
      const output = execFileSync(
        process.execPath,
        [
          "--import",
          "tsx",
          "--input-type=module",
          "--eval",
          `
      import { canonicalResourceUri } from ${JSON.stringify(authUrl)};
      const path = '/'.repeat(${LONG_RUN_LENGTH}) + 'x';
      const canonical = canonicalResourceUri(new URL('https://mcp.example.com' + path));
      process.stdout.write(String(canonical === 'https://mcp.example.com' + path));
    `,
        ],
        { encoding: "utf8", timeout: CHILD_DEADLINE_MS, killSignal: "SIGKILL" },
      )

      expect(output).toBe("true")
    },
    CHILD_DEADLINE_MS + 5_000,
  )
})

describe("safeEqual", () => {
  it("returns true for equal strings", () => {
    expect(safeEqual("secret-token", "secret-token")).toBe(true)
  })

  it("returns false for different strings of same length", () => {
    expect(safeEqual("secret-token", "wrong!-token")).toBe(false)
  })

  it("returns false for different length strings", () => {
    expect(safeEqual("short", "much-longer-string")).toBe(false)
  })

  it("handles empty strings", () => {
    expect(safeEqual("", "")).toBe(true)
    expect(safeEqual("", "notempty")).toBe(false)
  })
})

describe("parseBearer", () => {
  const scenarios = [
    {
      name: "valid Bearer token",
      input: "Bearer my-token",
      expected: "my-token",
    },
    {
      name: "case-insensitive bearer",
      input: "bearer my-token",
      expected: "my-token",
    },
    {
      name: "BEARER uppercase",
      input: "BEARER my-token",
      expected: "my-token",
    },
    { name: "undefined header", input: undefined, expected: null },
    { name: "empty string", input: "", expected: null },
    { name: "Basic auth prefix", input: "Basic dXNlcjpwYXNz", expected: null },
    { name: "no prefix", input: "my-token", expected: null },
    {
      name: "Bearer with extra whitespace",
      input: "  Bearer   my-token  ",
      expected: "my-token",
    },
  ] as const

  it.each(scenarios)("$name", ({ input, expected }) => {
    const result = parseBearer(input)
    expect(result).toBe(expected)
  })
})

describe("createClientIpResolver Forwarded header fallback with the CDN header setting off", () => {
  const requestWith = (
    headers: Record<string, string | string[]>,
    ip?: string,
  ): Parameters<ClientIpResolver>[0] => ({ headers, ip })
  const resolveWithHops = (request: Parameters<ClientIpResolver>[0], trustForwardedHops: number) =>
    createClientIpResolver({ trustForwardedHops, trustCdnClientIpHeader: false })(request)
  const IGNORE_FORWARDED_HEADER = 0
  const TRUSTED_ONE_HOP = 1
  const TRUSTED_TWO_HOPS = 2

  describe("when the Forwarded header is not trusted (default)", () => {
    // Without a trusted edge proxy, any client can choose the header's
    // value, so it must never become the rate-limit identity.
    it("ignores a client-supplied Forwarded header and returns req.ip", () => {
      const request = requestWith({ forwarded: "for=203.0.113.7" }, "10.0.0.1")
      expect(resolveWithHops(request, IGNORE_FORWARDED_HEADER)).toBe("10.0.0.1")
    })

    it("falls back to 'unknown' when req.ip is also unavailable", () => {
      const request = requestWith({ forwarded: "for=203.0.113.7" })
      expect(resolveWithHops(request, IGNORE_FORWARDED_HEADER)).toBe("unknown")
    })
  })

  describe("when the Forwarded header is trusted (edge proxy deployment)", () => {
    it("extracts the IP from a plain Forwarded for= element", () => {
      const request = requestWith({ forwarded: "for=203.0.113.7" }, "10.0.0.1")
      expect(resolveWithHops(request, TRUSTED_ONE_HOP)).toBe("203.0.113.7")
    })

    it("extracts the IP from a quoted Forwarded for= element", () => {
      const request = requestWith({ forwarded: 'for="203.0.113.7"' }, "10.0.0.1")
      expect(resolveWithHops(request, TRUSTED_ONE_HOP)).toBe("203.0.113.7")
    })

    // RFC 7239 §6 writes IPv6 nodes bracketed and quoted, optionally with a
    // port; the rate-limit key and logged IP must be the bare address.
    it("strips the brackets and port from a bracketed IPv6 for= node", () => {
      const request = requestWith({ forwarded: 'for="[2001:db8::17]:4711"' }, "10.0.0.1")
      expect(resolveWithHops(request, TRUSTED_ONE_HOP)).toBe("2001:db8::17")
    })

    it("strips the port from an IPv4 for= node", () => {
      const request = requestWith({ forwarded: 'for="203.0.113.7:4711"' }, "10.0.0.1")
      expect(resolveWithHops(request, TRUSTED_ONE_HOP)).toBe("203.0.113.7")
    })

    it("returns an unbracketed IPv6 for= value unchanged", () => {
      const request = requestWith({ forwarded: "for=2001:db8::17" }, "10.0.0.1")
      expect(resolveWithHops(request, TRUSTED_ONE_HOP)).toBe("2001:db8::17")
    })

    it("stops at parameter separators in the for= value", () => {
      const request = requestWith({ forwarded: "for=203.0.113.7;proto=https" }, "10.0.0.1")
      expect(resolveWithHops(request, TRUSTED_ONE_HOP)).toBe("203.0.113.7")
    })

    // A client can prepend its own elements whenever the edge proxy appends
    // (as API Gateway does) rather than replaces, so the first for= is
    // client-chosen — the last for= is the proxy's own claim.
    it("takes the last for= element of a multi-element Forwarded header", () => {
      const request = requestWith({ forwarded: "for=203.0.113.7, for=70.41.3.18" }, "10.0.0.1")
      expect(resolveWithHops(request, TRUSTED_ONE_HOP)).toBe("70.41.3.18")
    })

    // Duplicate header lines can arrive as an array when middleware or a
    // custom HTTP stack re-parses them — the last-for= property must span
    // the joined lines, not just the first line's value.
    it("takes the last for= element across duplicate Forwarded header lines", () => {
      const request = requestWith({ forwarded: ["for=203.0.113.7", "for=70.41.3.18"] }, "10.0.0.1")
      expect(resolveWithHops(request, TRUSTED_ONE_HOP)).toBe("70.41.3.18")
    })

    // A trusted proxy that writes its element without for= reports no peer,
    // so a for= before that element came from the client.
    it("falls back to req.ip when the last element carries no for= parameter", () => {
      const request = requestWith({ forwarded: "for=203.0.113.7, proto=https" }, "10.0.0.1")
      expect(resolveWithHops(request, TRUSTED_ONE_HOP)).toBe("10.0.0.1")
    })

    it("falls back to req.ip when a for= precedes a proxy element with by= and no for=", () => {
      const request = requestWith(
        { forwarded: "for=198.51.100.9, by=10.9.8.7;host=mcp.example.com;proto=https" },
        "10.0.0.1",
      )
      expect(resolveWithHops(request, TRUSTED_ONE_HOP)).toBe("10.0.0.1")
    })

    it("falls back to req.ip when the proxy element without for= arrives on its own header line", () => {
      const request = requestWith(
        { forwarded: ["for=198.51.100.9", "by=10.9.8.7;host=mcp.example.com;proto=https"] },
        "10.0.0.1",
      )
      expect(resolveWithHops(request, TRUSTED_ONE_HOP)).toBe("10.0.0.1")
    })

    it("falls back to req.ip when for= text appears only inside another parameter's value", () => {
      const request = requestWith(
        { forwarded: "by=10.9.8.7;host=mcp.example.com:for=6.6.6.6;proto=https" },
        "10.0.0.1",
      )
      expect(resolveWithHops(request, TRUSTED_ONE_HOP)).toBe("10.0.0.1")
    })

    it("falls back to req.ip when the only for-like parameter is named xfor", () => {
      const request = requestWith({ forwarded: "xfor=192.0.2.1;proto=https" }, "10.0.0.1")
      expect(resolveWithHops(request, TRUSTED_ONE_HOP)).toBe("10.0.0.1")
    })

    it("reads a for parameter whose name is upper-case", () => {
      const request = requestWith({ forwarded: "FOR=192.0.2.1" }, "10.0.0.1")
      expect(resolveWithHops(request, TRUSTED_ONE_HOP)).toBe("192.0.2.1")
    })

    it("reads a for parameter that is not the first parameter of its element", () => {
      const request = requestWith({ forwarded: "proto=https;for=192.0.2.1" }, "10.0.0.1")
      expect(resolveWithHops(request, TRUSTED_ONE_HOP)).toBe("192.0.2.1")
    })

    it("falls back to req.ip when the only for-like parameter has no = sign", () => {
      const request = requestWith({ forwarded: "proto=https;fory" }, "10.0.0.1")
      expect(resolveWithHops(request, TRUSTED_ONE_HOP)).toBe("10.0.0.1")
    })

    // A proxy can copy client text, such as the Host header, into a quoted
    // value of its own element; the commas and semicolons in that text
    // belong to the value.
    it("reads the proxy's for= when a quoted value before it holds a comma, a semicolon and for= text", () => {
      const request = requestWith(
        { forwarded: 'proto=https;host="h,for=6.6.6.6;x=y";for=192.0.2.60' },
        "10.0.0.1",
      )
      expect(resolveWithHops(request, TRUSTED_ONE_HOP)).toBe("192.0.2.60")
    })

    it("reads the proxy's for= when a quoted value after it holds a comma and for= text", () => {
      const request = requestWith({ forwarded: 'for=192.0.2.60;host="h,for=6.6.6.6"' }, "10.0.0.1")
      expect(resolveWithHops(request, TRUSTED_ONE_HOP)).toBe("192.0.2.60")
    })

    it("keeps a quoted value open past a backslash-escaped quote", () => {
      const request = requestWith(
        { forwarded: 'for=192.0.2.60;host="a\\",for=6.6.6.6"' },
        "10.0.0.1",
      )
      expect(resolveWithHops(request, TRUSTED_ONE_HOP)).toBe("192.0.2.60")
    })

    it("resolves backslash escapes in a quoted for= value", () => {
      const request = requestWith({ forwarded: 'for="192.0.2.\\60"' }, "10.0.0.1")
      expect(resolveWithHops(request, TRUSTED_ONE_HOP)).toBe("192.0.2.60")
    })

    // Proxies append whole elements, so a quote a client leaves open ahead of
    // them must not change how the proxy's element reads.
    it("reads the proxy's element after a client element with an unclosed quote", () => {
      const request = requestWith(
        { forwarded: 'for=198.51.100.9;x="abc, for=192.0.2.60' },
        "10.0.0.1",
      )
      expect(resolveWithHops(request, TRUSTED_ONE_HOP)).toBe("192.0.2.60")
    })

    it("falls back to req.ip when a quoted-string in the trusted element is never closed", () => {
      const request = requestWith({ forwarded: 'for="192.0.2.60' }, "10.0.0.1")
      expect(resolveWithHops(request, TRUSTED_ONE_HOP)).toBe("10.0.0.1")
    })

    // RFC 7239 §8.3 has proxies generate obfuscated identifiers per request,
    // so each would otherwise get its own rate-limit allowance.
    it("keys an obfuscated for= node on the shared 'unknown' key", () => {
      const request = requestWith({ forwarded: "for=_hidden-7f3a:_port1" }, "10.0.0.1")
      expect(resolveWithHops(request, TRUSTED_ONE_HOP)).toBe("unknown")
    })

    it("keys an unknown for= node on the shared 'unknown' key", () => {
      const request = requestWith({ forwarded: "for=UNKNOWN" }, "10.0.0.1")
      expect(resolveWithHops(request, TRUSTED_ONE_HOP)).toBe("unknown")
    })

    it("falls back to req.ip when the for= value is not a node", () => {
      const request = requestWith({ forwarded: "for=mcp.example.com" }, "10.0.0.1")
      expect(resolveWithHops(request, TRUSTED_ONE_HOP)).toBe("10.0.0.1")
    })

    it("falls back to req.ip when the for= node's port is not a port", () => {
      const request = requestWith({ forwarded: 'for="192.0.2.60:abc"' }, "10.0.0.1")
      expect(resolveWithHops(request, TRUSTED_ONE_HOP)).toBe("10.0.0.1")
    })

    // A trim anchored at the value's end rescans every inner run of spaces,
    // which takes quadratic time.
    it("reads a trusted element with a long run of spaces in linear time", () => {
      const resolve = createClientIpResolver({
        trustForwardedHops: 1,
        trustCdnClientIpHeader: false,
      })
      const sizes = [10_000, 20_000, 40_000]
      const medians = measureCpuMedians({
        sizes,
        prepareRun: (size) => {
          const request = requestWith(
            { forwarded: `ext="a${" ".repeat(size)}b";for=192.0.2.60` },
            "10.0.0.1",
          )
          return () => {
            expect(resolve(request)).toBe("192.0.2.60")
          }
        },
      })

      assertLinearGrowth({ label: "Forwarded space run", sizes, medians, floorMs: TIMING_FLOOR_MS })
    })

    // RFC 7239 §4 allows each parameter once per element.
    it("falls back to req.ip when an element carries two for= parameters", () => {
      const request = requestWith({ forwarded: "for=6.6.6.6;for=192.0.2.60" }, "10.0.0.1")
      expect(resolveWithHops(request, TRUSTED_ONE_HOP)).toBe("10.0.0.1")
    })

    // Only spaces and tabs surround a parameter name, so a no-break space
    // makes a different name.
    it("falls back to req.ip when the only for-like name starts with a no-break space", () => {
      const request = requestWith({ forwarded: "proto=https;\u00A0for=6.6.6.6" }, "10.0.0.1")
      expect(resolveWithHops(request, TRUSTED_ONE_HOP)).toBe("10.0.0.1")
    })

    it("reads a for parameter name surrounded by spaces and tabs", () => {
      const request = requestWith({ forwarded: "proto=https; \tfor\t =192.0.2.60" }, "10.0.0.1")
      expect(resolveWithHops(request, TRUSTED_ONE_HOP)).toBe("192.0.2.60")
    })

    it("falls back to req.ip when the for= value is an empty quoted string", () => {
      const request = requestWith({ forwarded: 'for=""' }, "10.0.0.1")
      expect(resolveWithHops(request, TRUSTED_ONE_HOP)).toBe("10.0.0.1")
    })

    it("ignores empty elements left by stray commas", () => {
      const request = requestWith({ forwarded: "for=203.0.113.7, , for=70.41.3.18," }, "10.0.0.1")
      expect(resolveWithHops(request, TRUSTED_ONE_HOP)).toBe("70.41.3.18")
    })

    // A proxy that reports `ip:port` in X-Forwarded-For would otherwise give
    // each source port of one visitor its own rate-limit bucket.
    it.each([
      { label: "an IPv4 address with a port", ip: "203.0.113.7:4711", expected: "203.0.113.7" },
      {
        label: "a bracketed IPv6 address with a port",
        ip: "[2001:db8::17]:4711",
        expected: "2001:db8::17",
      },
      { label: "a bare IPv6 address", ip: "2001:db8::17", expected: "2001:db8::17" },
      {
        label: "an IPv4-mapped IPv6 address",
        ip: "::ffff:203.0.113.7",
        expected: "::ffff:203.0.113.7",
      },
    ])("keys the req.ip fallback on $label without its port", ({ ip, expected }) => {
      const request = requestWith({}, ip)
      expect(resolveWithHops(request, TRUSTED_ONE_HOP)).toBe(expected)
    })

    it("falls back to req.ip when no Forwarded header is present", () => {
      const request = requestWith({}, "10.0.0.1")
      expect(resolveWithHops(request, TRUSTED_ONE_HOP)).toBe("10.0.0.1")
    })

    it("falls back to req.ip when the Forwarded header carries no for=", () => {
      const request = requestWith({ forwarded: "proto=https" }, "10.0.0.1")
      expect(resolveWithHops(request, TRUSTED_ONE_HOP)).toBe("10.0.0.1")
    })

    it("returns 'unknown' when neither Forwarded nor req.ip is available", () => {
      const request = requestWith({})
      expect(resolveWithHops(request, TRUSTED_ONE_HOP)).toBe("unknown")
    })
  })

  // With a CDN in front of the proxy that writes the header, that proxy's
  // peer — the last for= — is the CDN, and the client is the element
  // before it. TRUST_FORWARDED_HOPS=2 selects that element.
  describe("when two trusted proxies write the Forwarded header", () => {
    it("takes the for= element before the last one", () => {
      const request = requestWith(
        { forwarded: "for=203.0.113.7, for=70.41.3.18, for=172.69.214.195" },
        "10.0.0.1",
      )
      expect(resolveWithHops(request, TRUSTED_TWO_HOPS)).toBe("70.41.3.18")
    })

    it("returns the bare IPv6 visitor behind an IPv4 CDN element", () => {
      const request = requestWith(
        { forwarded: 'for="[2606:4700:4700::1111]:4711", for=172.69.214.195' },
        "10.0.0.1",
      )
      expect(resolveWithHops(request, TRUSTED_TWO_HOPS)).toBe("2606:4700:4700::1111")
    })

    it("ignores client-prepended elements beyond the trusted hops", () => {
      const request = requestWith(
        {
          forwarded: "for=198.51.100.9, for=203.0.113.7, for=70.41.3.18, for=172.69.214.195",
        },
        "10.0.0.1",
      )
      expect(resolveWithHops(request, TRUSTED_TWO_HOPS)).toBe("70.41.3.18")
    })

    it("counts for= elements across duplicate Forwarded header lines", () => {
      const request = requestWith(
        {
          forwarded: ["for=203.0.113.7, for=70.41.3.18", "for=172.69.214.195"],
        },
        "10.0.0.1",
      )
      expect(resolveWithHops(request, TRUSTED_TWO_HOPS)).toBe("70.41.3.18")
    })

    it("reads the trusted elements after a client element with an unclosed quote", () => {
      const request = requestWith(
        { forwarded: 'x="abc, for=203.0.113.7, for=172.69.214.195' },
        "10.0.0.1",
      )
      expect(resolveWithHops(request, TRUSTED_TWO_HOPS)).toBe("203.0.113.7")
    })

    it("counts a quoted value holding a comma as part of its element", () => {
      const request = requestWith(
        { forwarded: 'for=203.0.113.7, for=172.69.214.195;host="h,for=6.6.6.6"' },
        "10.0.0.1",
      )
      expect(resolveWithHops(request, TRUSTED_TWO_HOPS)).toBe("203.0.113.7")
    })

    it("falls back to req.ip when an element within the trusted hops carries no for=", () => {
      const request = requestWith(
        { forwarded: "for=70.41.3.18, proto=https, for=172.69.214.195" },
        "10.0.0.1",
      )
      expect(resolveWithHops(request, TRUSTED_TWO_HOPS)).toBe("10.0.0.1")
    })

    it("falls back to req.ip when the last element's for= text sits inside another parameter's value", () => {
      const request = requestWith(
        { forwarded: "for=198.51.100.9, by=10.9.8.7;host=x:for=6.6.6.6;proto=https" },
        "10.0.0.1",
      )
      expect(resolveWithHops(request, TRUSTED_TWO_HOPS)).toBe("10.0.0.1")
    })

    it("falls back to req.ip when a for= precedes a proxy element with by= and no for=", () => {
      const request = requestWith(
        { forwarded: "for=198.51.100.9, by=10.9.8.7;host=mcp.example.com;proto=https" },
        "10.0.0.1",
      )
      expect(resolveWithHops(request, TRUSTED_TWO_HOPS)).toBe("10.0.0.1")
    })

    it("falls back to req.ip when the proxy element without for= arrives on its own header line", () => {
      const request = requestWith(
        { forwarded: ["for=198.51.100.9", "by=10.9.8.7;host=mcp.example.com;proto=https"] },
        "10.0.0.1",
      )
      expect(resolveWithHops(request, TRUSTED_TWO_HOPS)).toBe("10.0.0.1")
    })

    // A chain with fewer elements than trusted hops is entirely
    // proxy-written — the first element is the farthest claim available,
    // mirroring Express's X-Forwarded-For rule when every hop is trusted.
    it("takes the first for= element of a chain shorter than the hop count", () => {
      const request = requestWith({ forwarded: "for=70.41.3.18" }, "10.0.0.1")
      expect(resolveWithHops(request, TRUSTED_TWO_HOPS)).toBe("70.41.3.18")
    })
  })
})

describe("createClientIpResolver", () => {
  // Three distinct addresses, so each result names the source that won.
  const CDN_HEADER_IP = "198.51.100.9"
  const FORWARDED_IP = "203.0.113.7"
  const SOCKET_PEER_IP = "10.0.0.1"

  const requestWithCdnHeader = (
    cdnClientIpHeader: string | undefined,
  ): Parameters<ClientIpResolver>[0] => ({
    headers: {
      forwarded: `for=${FORWARDED_IP}`,
      ...(cdnClientIpHeader === undefined ? {} : { "cdn-client-ip": cdnClientIpHeader }),
    },
    ip: SOCKET_PEER_IP,
  })

  // Every shape a CDN that overwrites the header never writes. Node joins a
  // header sent on two lines into one comma-separated value, so that case is
  // the list; server-integration.test.ts sends the two lines over real HTTP.
  const UNTRUSTED_HEADER_CASES = [
    { label: "missing", cdnClientIpHeader: undefined },
    { label: "a comma-separated list", cdnClientIpHeader: `${CDN_HEADER_IP}, 198.51.100.10` },
    { label: "an address with a port", cdnClientIpHeader: `${CDN_HEADER_IP}:443` },
    { label: "a bracketed IPv6 address", cdnClientIpHeader: "[2001:db8::17]" },
    { label: "empty", cdnClientIpHeader: "" },
    { label: "an address padded with spaces", cdnClientIpHeader: ` ${CDN_HEADER_IP} ` },
    { label: "text that is not an address", cdnClientIpHeader: "unknown" },
  ]

  describe("when the CDN-Client-IP header is trusted", () => {
    it("returns the header's address ahead of the Forwarded header and req.ip", () => {
      const resolveClientIp = createClientIpResolver({
        trustForwardedHops: 1,
        trustCdnClientIpHeader: true,
      })

      expect(resolveClientIp(requestWithCdnHeader(CDN_HEADER_IP))).toBe(CDN_HEADER_IP)
    })

    it.each([
      { label: "an IPv6 address", address: "2001:db8::17" },
      { label: "an IPv4-mapped IPv6 address", address: "::ffff:203.0.113.99" },
    ])("returns $label unchanged", ({ address }) => {
      const resolveClientIp = createClientIpResolver({
        trustForwardedHops: 1,
        trustCdnClientIpHeader: true,
      })

      expect(resolveClientIp(requestWithCdnHeader(address))).toBe(address)
    })

    it.each(UNTRUSTED_HEADER_CASES)(
      "falls back to the Forwarded header when the header is $label",
      ({ cdnClientIpHeader }) => {
        const resolveClientIp = createClientIpResolver({
          trustForwardedHops: 1,
          trustCdnClientIpHeader: true,
        })

        expect(resolveClientIp(requestWithCdnHeader(cdnClientIpHeader))).toBe(FORWARDED_IP)
      },
    )

    it.each(UNTRUSTED_HEADER_CASES)(
      "falls back to req.ip when the header is $label and Forwarded is not trusted",
      ({ cdnClientIpHeader }) => {
        const resolveClientIp = createClientIpResolver({
          trustForwardedHops: 0,
          trustCdnClientIpHeader: true,
        })

        expect(resolveClientIp(requestWithCdnHeader(cdnClientIpHeader))).toBe(SOCKET_PEER_IP)
      },
    )
  })

  // Without a CDN that overwrites the header, any client can choose its
  // value, so it must never become the rate-limit identity.
  describe("when the CDN-Client-IP header is not trusted (default)", () => {
    it.each([
      { label: "the Forwarded header", trustForwardedHops: 1, expectedIp: FORWARDED_IP },
      { label: "req.ip", trustForwardedHops: 0, expectedIp: SOCKET_PEER_IP },
    ])("ignores a valid header and returns $label", ({ trustForwardedHops, expectedIp }) => {
      const resolveClientIp = createClientIpResolver({
        trustForwardedHops,
        trustCdnClientIpHeader: false,
      })

      expect(resolveClientIp(requestWithCdnHeader(CDN_HEADER_IP))).toBe(expectedIp)
    })
  })
})
