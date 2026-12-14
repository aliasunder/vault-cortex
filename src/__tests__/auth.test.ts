import { execFileSync } from "node:child_process"
import { describe, it, expect } from "vitest"
import {
  assertLinearGrowth,
  measureCpuMedians,
  TIMING_FLOOR_MS,
} from "../vault-mcp/obsidian-markdown/__tests__/helpers/linear-timing.js"
import {
  canonicalResourceUri,
  safeEqual,
  parseBearer,
  removeTypedTokenWhitespace,
  tokenBindingForServer,
} from "../auth.js"

/** A quadratic scan of a run this long takes minutes; a linear one takes
 *  milliseconds. */
const LONG_RUN_LENGTH = 1_000_000

/** U+2028, which a regular expression's `.` never matches. */
const LINE_SEPARATOR = String.fromCodePoint(0x2028)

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

  // A token holding a line separator is refused, which makes a pattern that
  // can split the spaces in many ways retry all of them.
  it("refuses a header with a long run of spaces in linear time", () => {
    const sizes = [10_000, 20_000, 40_000]
    const medians = measureCpuMedians({
      sizes,
      prepareRun: (size) => {
        const header = `Bearer${" ".repeat(size)}x${LINE_SEPARATOR}y`
        return () => {
          expect(parseBearer(header)).toBeNull()
        }
      },
    })

    assertLinearGrowth({ label: "Bearer space run", sizes, medians, floorMs: TIMING_FLOOR_MS })
  })
})

describe("removeTypedTokenWhitespace", () => {
  it("removes every whitespace character, at the ends and inside the token", () => {
    expect(removeTypedTokenWhitespace(" \tabc\r\ndef\u00a0ghi \n")).toBe("abcdefghi")
  })

  it("leaves a token without whitespace unchanged", () => {
    expect(removeTypedTokenWhitespace("a1:b2-c3")).toBe("a1:b2-c3")
  })
})
