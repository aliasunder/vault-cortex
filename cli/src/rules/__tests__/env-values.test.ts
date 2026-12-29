import { describe, expect, it } from "vitest"

import { parsePublicUrl } from "../../../../src/vault-mcp/config.js"
import {
  containsEnvLineBreak,
  detectMode,
  findLineDockerRefuses,
  parseEnvValues,
  readEnvAuthToken,
  readEnvBindAddress,
  readEnvInstanceName,
  readEnvObsidianToken,
  readEnvPort,
  readEnvPublicUrl,
  readEnvValue,
  readEnvVaultPath,
  validatePublicUrl,
} from "../env-values.js"

describe("findLineDockerRefuses", () => {
  it.each([
    { label: "a colon and a space in place of the equals sign", line: "MCP_AUTH_TOKEN: abc123" },
    { label: "a space before the equals sign", line: "PORT =9000" },
    { label: "a tab before the equals sign", line: "PORT\t=9000" },
    { label: "export before the name", line: "export PORT=9000" },
    { label: "no name before the equals sign", line: "=9000" },
  ])("gives the number of a line with $label", ({ line }) => {
    expect(findLineDockerRefuses(`# Settings\n\nTZ=UTC\n${line}\nPORT=8000\n`)).toBe(4)
  })

  it.each([
    { label: "a comment", line: "# MEMBER_SECRETS: name:secret" },
    { label: "a comment after spaces", line: "  # a note" },
    { label: "a line of spaces", line: "   " },
    { label: "spaces before the name", line: "  PORT=9000" },
    { label: "spaces and a colon in the value", line: "VAULT_NAME=My Vault: notes" },
    { label: "an empty value", line: "PORT=" },
    { label: "a name alone", line: "PORT" },
  ])("accepts $label, with either line ending", ({ line }) => {
    expect(findLineDockerRefuses(`TZ=UTC\n${line}\nPORT=8000\n`)).toBeUndefined()
    expect(findLineDockerRefuses(`TZ=UTC\r\n${line}\r\nPORT=8000\r\n`)).toBeUndefined()
  })

  it("accepts a byte order mark before a first-line comment, as Docker does", () => {
    const byteOrderMark = String.fromCodePoint(0xfeff)

    expect(findLineDockerRefuses(`${byteOrderMark}# My settings\nPORT=8000\n`)).toBeUndefined()
  })
})

describe("readEnvValue", () => {
  it("reads the value of an active line", () => {
    expect(readEnvValue(parseEnvValues("PORT=9000\nTZ=UTC\n"), "PORT")).toBe("9000")
  })

  it("returns the last duplicate, matching docker --env-file precedence", () => {
    expect(readEnvValue(parseEnvValues("PORT=8000\nTZ=UTC\nPORT=9000\n"), "PORT")).toBe("9000")
  })

  it.each([
    { label: "spaces", envContent: "PORT=8000\n  PORT=9000\n" },
    { label: "a tab", envContent: "PORT=8000\n\tPORT=9000\n" },
  ])("reads a line with $label before the name, as docker --env-file does", ({ envContent }) => {
    expect(readEnvValue(parseEnvValues(envContent), "PORT")).toBe("9000")
  })

  it.each([
    { label: "export before the name", envContent: "export PORT=9000\n" },
    { label: "a space before the equals sign", envContent: "PORT =9000\n" },
  ])(
    "returns undefined for a line with $label, which docker --env-file refuses",
    ({ envContent }) => {
      expect(readEnvValue(parseEnvValues(envContent), "PORT")).toBeUndefined()
    },
  )

  it("returns undefined for a commented-out line", () => {
    expect(readEnvValue(parseEnvValues("# TZ=America/New_York\n"), "TZ")).toBeUndefined()
  })

  it("returns undefined for a missing line", () => {
    expect(readEnvValue(parseEnvValues("PORT=9000\n"), "TZ")).toBeUndefined()
  })

  it.each([
    { label: "double quotes", envContent: 'PORT="9000"\n' },
    { label: "single quotes", envContent: "PORT='9000'\n" },
  ])("drops one pair of surrounding $label, as the server reads the value", ({ envContent }) => {
    expect(readEnvValue(parseEnvValues(envContent), "PORT")).toBe("9000")
  })

  it("returns an empty string for a line with no value", () => {
    expect(readEnvValue(parseEnvValues("PORT=\n"), "PORT")).toBe("")
  })
})

describe("readEnvPort", () => {
  it("returns the default 8000 for an empty .env", () => {
    expect(readEnvPort(parseEnvValues(""))).toEqual({ kind: "ok", port: 8000 })
  })

  it("returns the default 8000 when PORT is only present as a comment", () => {
    expect(readEnvPort(parseEnvValues("MCP_AUTH_TOKEN=abc\n# PORT=9000\n"))).toEqual({
      kind: "ok",
      port: 8000,
    })
  })

  it("returns an uncommented PORT override", () => {
    expect(readEnvPort(parseEnvValues("MCP_AUTH_TOKEN=abc\nPORT=9000\n"))).toEqual({
      kind: "ok",
      port: 9000,
    })
  })

  it("strips surrounding double quotes from the port value", () => {
    expect(readEnvPort(parseEnvValues('MCP_AUTH_TOKEN=abc\nPORT="9000"\n'))).toEqual({
      kind: "ok",
      port: 9000,
    })
  })

  it("takes the last active PORT line, as docker --env-file does", () => {
    expect(readEnvPort(parseEnvValues("PORT=8000\nMCP_AUTH_TOKEN=abc\nPORT=8001\n"))).toEqual({
      kind: "ok",
      port: 8001,
    })
  })

  it("reads an empty last PORT line as the default port, not an earlier line's port", () => {
    expect(readEnvPort(parseEnvValues("PORT=9000\nMCP_AUTH_TOKEN=abc\nPORT=\n"))).toEqual({
      kind: "ok",
      port: 8000,
    })
  })

  it.each([
    { label: "letters", portValue: "abc", reportedValue: "abc" },
    { label: "digits then letters", portValue: "80a", reportedValue: "80a" },
    { label: "zero", portValue: "0", reportedValue: "0" },
    { label: "a number above 65535", portValue: "70000", reportedValue: "70000" },
    { label: "a quoted value padded with spaces", portValue: '" 9000 "', reportedValue: " 9000 " },
  ])(
    "reports $label as an invalid port instead of using the default",
    ({ portValue, reportedValue }) => {
      expect(readEnvPort(parseEnvValues(`PORT=9000\nPORT=${portValue}\n`))).toEqual({
        kind: "invalid",
        message: `PORT "${reportedValue}" is not a valid port — use a whole number between 1 and 65535, with no leading zero.`,
      })
    },
  )
})

describe("readEnvBindAddress", () => {
  it.each([
    { label: "loopback in local mode", mode: "local" as const, bindAddress: "127.0.0.1" },
    { label: "no address in remote mode", mode: "remote" as const, bindAddress: "" },
  ])("defaults to $label when .env has no BIND_ADDRESS line", ({ mode, bindAddress }) => {
    expect(readEnvBindAddress(parseEnvValues("MCP_AUTH_TOKEN=abc\n"), mode)).toEqual({
      kind: "ok",
      bindAddress,
    })
  })

  it.each([
    { label: "only present as a comment", content: "MCP_AUTH_TOKEN=abc\n# BIND_ADDRESS=0.0.0.0\n" },
    { label: "empty on its last line", content: "BIND_ADDRESS=0.0.0.0\nBIND_ADDRESS=\n" },
  ])("uses the mode's default when BIND_ADDRESS is $label", ({ content }) => {
    const envValues = parseEnvValues(content)

    expect(readEnvBindAddress(envValues, "local")).toEqual({ kind: "ok", bindAddress: "127.0.0.1" })
    expect(readEnvBindAddress(envValues, "remote")).toEqual({ kind: "ok", bindAddress: "" })
  })

  it.each([
    {
      label: "every address in local mode",
      mode: "local" as const,
      envValue: "0.0.0.0",
      bindAddress: "0.0.0.0",
    },
    {
      label: "loopback in remote mode",
      mode: "remote" as const,
      envValue: "127.0.0.1",
      bindAddress: "127.0.0.1",
    },
    {
      label: "the IPv4 wildcard in remote mode",
      mode: "remote" as const,
      envValue: "0.0.0.0",
      bindAddress: "0.0.0.0",
    },
    {
      label: "a quoted address",
      mode: "local" as const,
      envValue: '"192.168.1.20"',
      bindAddress: "192.168.1.20",
    },
    {
      label: "a bracketed IPv6 address",
      mode: "local" as const,
      envValue: "[::1]",
      bindAddress: "[::1]",
    },
  ])("returns $label set in .env", ({ mode, envValue, bindAddress }) => {
    const envValues = parseEnvValues(`MCP_AUTH_TOKEN=abc\nBIND_ADDRESS=${envValue}\n`)

    expect(readEnvBindAddress(envValues, mode)).toEqual({ kind: "ok", bindAddress })
  })

  it("takes the last active BIND_ADDRESS line, as docker --env-file does", () => {
    const envValues = parseEnvValues(
      "BIND_ADDRESS=0.0.0.0\nMCP_AUTH_TOKEN=abc\nBIND_ADDRESS=127.0.0.1\n",
    )

    expect(readEnvBindAddress(envValues, "remote")).toEqual({
      kind: "ok",
      bindAddress: "127.0.0.1",
    })
  })

  it("reports a value that is not an address, quotes removed, instead of using the default", () => {
    const envValues = parseEnvValues('BIND_ADDRESS=0.0.0.0\nBIND_ADDRESS=" 127.0.0.1 "\n')

    expect(readEnvBindAddress(envValues, "local")).toEqual({
      kind: "invalid",
      message:
        'BIND_ADDRESS " 127.0.0.1 " is not an address Docker can publish on — use an IPv4 address such as 127.0.0.1 or 0.0.0.0, or an IPv6 address in brackets such as [::1].',
    })
  })
})

describe("readEnvInstanceName", () => {
  it("returns the default name for an empty .env", () => {
    expect(readEnvInstanceName(parseEnvValues(""))).toEqual({
      kind: "ok",
      instanceName: "vault-cortex",
    })
  })

  it.each([
    { label: "no INSTANCE_NAME line", content: "MCP_AUTH_TOKEN=abc\n" },
    { label: "a commented-out line", content: "# INSTANCE_NAME=work\n" },
    { label: "an empty value", content: "INSTANCE_NAME=\n" },
    { label: "an empty quoted value", content: 'INSTANCE_NAME=""\n' },
  ])("returns the default name for $label", ({ content }) => {
    expect(readEnvInstanceName(parseEnvValues(content))).toEqual({
      kind: "ok",
      instanceName: "vault-cortex",
    })
  })

  it.each([
    { label: "a plain name", content: "INSTANCE_NAME=work_2\n", expected: "work_2" },
    {
      label: "a double-quoted name",
      content: 'INSTANCE_NAME="work-vault"\n',
      expected: "work-vault",
    },
    {
      label: "a single-quoted name",
      content: "INSTANCE_NAME='work-vault'\n",
      expected: "work-vault",
    },
    { label: "a name with trailing spaces", content: "INSTANCE_NAME=work  \n", expected: "work" },
  ])("returns $label as written, without quotes or spaces", ({ content, expected }) => {
    expect(readEnvInstanceName(parseEnvValues(content))).toEqual({
      kind: "ok",
      instanceName: expected,
    })
  })

  it("takes the last active line, as docker --env-file does", () => {
    const envValues = parseEnvValues("INSTANCE_NAME=vault-cortex\nPORT=8001\nINSTANCE_NAME=work\n")

    expect(readEnvInstanceName(envValues)).toEqual({ kind: "ok", instanceName: "work" })
  })

  it.each([
    { label: "a one-character name", value: "a" },
    { label: "uppercase letters", value: "Work" },
    { label: "a space", value: "my vault" },
    { label: "a leading hyphen", value: "-work" },
    { label: "a dot", value: "work.vault" },
  ])("rejects $label with the rule in the message", ({ value }) => {
    expect(readEnvInstanceName(parseEnvValues(`INSTANCE_NAME=${value}\n`))).toEqual({
      kind: "invalid",
      message: `INSTANCE_NAME "${value}" is not a valid instance name — use at least two lowercase letters, digits, hyphens or underscores, starting with a letter or digit.`,
    })
  })
})

describe("readEnvAuthToken", () => {
  it.each([
    { label: "no line", envContent: "PORT=8000\n" },
    { label: "only a comment", envContent: "# MCP_AUTH_TOKEN=abc123\n" },
    { label: "an empty value", envContent: "MCP_AUTH_TOKEN=\n" },
    { label: "a quoted value of only spaces", envContent: 'MCP_AUTH_TOKEN="  "\n' },
  ])("returns undefined for $label", ({ envContent }) => {
    expect(readEnvAuthToken(parseEnvValues(envContent))).toBeUndefined()
  })

  it("takes off one pair of quotes and the spaces inside them", () => {
    expect(readEnvAuthToken(parseEnvValues("MCP_AUTH_TOKEN=' abc123 '\n"))).toBe("abc123")
  })
})

describe("readEnvVaultPath", () => {
  it("returns undefined for an empty .env", () => {
    expect(readEnvVaultPath(parseEnvValues(""))).toBeUndefined()
  })

  it("returns undefined when VAULT_PATH is only a comment", () => {
    expect(
      readEnvVaultPath(parseEnvValues("MCP_AUTH_TOKEN=abc\n# VAULT_PATH=/vault\n")),
    ).toBeUndefined()
  })

  it("returns undefined for a quoted value of only spaces", () => {
    expect(readEnvVaultPath(parseEnvValues('VAULT_PATH="   "\n'))).toBeUndefined()
  })

  it("trims spaces around a quoted path", () => {
    expect(readEnvVaultPath(parseEnvValues('VAULT_PATH=" /home/user/MyVault "\n'))).toBe(
      "/home/user/MyVault",
    )
  })

  it("returns the vault path from an uncommented line", () => {
    expect(
      readEnvVaultPath(parseEnvValues("MCP_AUTH_TOKEN=abc\nVAULT_PATH=/home/user/MyVault\n")),
    ).toBe("/home/user/MyVault")
  })

  it("handles paths with spaces", () => {
    expect(
      readEnvVaultPath(parseEnvValues("MCP_AUTH_TOKEN=abc\nVAULT_PATH=/Users/me/My Vault\n")),
    ).toBe("/Users/me/My Vault")
  })

  it("strips surrounding double quotes from the value", () => {
    expect(
      readEnvVaultPath(parseEnvValues('MCP_AUTH_TOKEN=abc\nVAULT_PATH="/Users/me/My Vault"\n')),
    ).toBe("/Users/me/My Vault")
  })

  it("strips surrounding single quotes from the value", () => {
    expect(
      readEnvVaultPath(parseEnvValues("MCP_AUTH_TOKEN=abc\nVAULT_PATH='/Users/me/My Vault'\n")),
    ).toBe("/Users/me/My Vault")
  })

  it("returns undefined when the value is an empty pair of quotes", () => {
    expect(readEnvVaultPath(parseEnvValues('MCP_AUTH_TOKEN=abc\nVAULT_PATH=""\n'))).toBeUndefined()
  })

  it("takes the last active line, as docker --env-file does", () => {
    const envValues = parseEnvValues(
      "VAULT_PATH=/Users/me/OldVault\nMCP_AUTH_TOKEN=abc\nVAULT_PATH=/Users/me/NewVault\n",
    )

    expect(readEnvVaultPath(envValues)).toBe("/Users/me/NewVault")
  })
})

describe("readEnvPublicUrl", () => {
  it("returns the value of an uncommented PUBLIC_URL line", () => {
    expect(
      readEnvPublicUrl(
        parseEnvValues("MCP_AUTH_TOKEN=abc\nPUBLIC_URL=https://vault.example.com\n"),
      ),
    ).toBe("https://vault.example.com")
  })

  it("takes the last active line, as docker --env-file does", () => {
    const envValues = parseEnvValues(
      "PUBLIC_URL=https://old.example.com\nMCP_AUTH_TOKEN=abc\nPUBLIC_URL=https://new.example.com\n",
    )

    expect(readEnvPublicUrl(envValues)).toBe("https://new.example.com")
  })

  it("strips trailing slashes so consumers can append paths cleanly", () => {
    // A hand-edited `https://host/` must not become `https://host//mcp` in
    // the connect message — mirror askPublicUrl's prompt-side normalization.
    expect(
      readEnvPublicUrl(
        parseEnvValues("MCP_AUTH_TOKEN=abc\nPUBLIC_URL=https://vault.example.com/\n"),
      ),
    ).toBe("https://vault.example.com")
  })

  it("strips a run of trailing slashes, not just one", () => {
    expect(
      readEnvPublicUrl(
        parseEnvValues("MCP_AUTH_TOKEN=abc\nPUBLIC_URL=https://vault.example.com///\n"),
      ),
    ).toBe("https://vault.example.com")
  })

  it("returns undefined for an empty .env", () => {
    expect(readEnvPublicUrl(parseEnvValues(""))).toBeUndefined()
  })

  it("returns undefined when PUBLIC_URL is only a comment", () => {
    expect(
      readEnvPublicUrl(parseEnvValues("MCP_AUTH_TOKEN=abc\n# PUBLIC_URL=https://x\n")),
    ).toBeUndefined()
  })

  it("returns undefined for an empty PUBLIC_URL= line", () => {
    expect(readEnvPublicUrl(parseEnvValues("MCP_AUTH_TOKEN=abc\nPUBLIC_URL=\n"))).toBeUndefined()
  })

  it("returns undefined for a whitespace-only PUBLIC_URL= line", () => {
    // The parse keeps the spaces; the trim must not leak "" past the
    // non-empty contract.
    expect(readEnvPublicUrl(parseEnvValues("MCP_AUTH_TOKEN=abc\nPUBLIC_URL=   \n"))).toBeUndefined()
  })

  it("strips surrounding double quotes from the value", () => {
    expect(
      readEnvPublicUrl(
        parseEnvValues('MCP_AUTH_TOKEN=abc\nPUBLIC_URL="https://vault.example.com"\n'),
      ),
    ).toBe("https://vault.example.com")
  })

  it("strips quotes then trailing slashes", () => {
    expect(
      readEnvPublicUrl(
        parseEnvValues('MCP_AUTH_TOKEN=abc\nPUBLIC_URL="https://vault.example.com/"\n'),
      ),
    ).toBe("https://vault.example.com")
  })

  it("returns undefined when the quotes hold only whitespace", () => {
    expect(
      readEnvPublicUrl(parseEnvValues('MCP_AUTH_TOKEN=abc\nPUBLIC_URL="   "\n')),
    ).toBeUndefined()
  })

  it("trims whitespace inside the quotes before stripping trailing slashes", () => {
    expect(
      readEnvPublicUrl(
        parseEnvValues('MCP_AUTH_TOKEN=abc\nPUBLIC_URL=" https://vault.example.com/ "\n'),
      ),
    ).toBe("https://vault.example.com")
  })
})

describe("detectMode", () => {
  it("returns local when OBSIDIAN_AUTH_TOKEN is absent", () => {
    expect(detectMode(parseEnvValues("MCP_AUTH_TOKEN=abc\nVAULT_PATH=/home/user/MyVault\n"))).toBe(
      "local",
    )
  })

  it("returns local when OBSIDIAN_AUTH_TOKEN is only a comment", () => {
    expect(detectMode(parseEnvValues("MCP_AUTH_TOKEN=abc\n# OBSIDIAN_AUTH_TOKEN=token\n"))).toBe(
      "local",
    )
  })

  it("returns remote when OBSIDIAN_AUTH_TOKEN is present and uncommented", () => {
    const envValues = parseEnvValues(
      "MCP_AUTH_TOKEN=abc\nOBSIDIAN_AUTH_TOKEN=token123\nVAULT_NAME=MyVault\n",
    )

    expect(detectMode(envValues)).toBe("remote")
  })

  it("returns remote even when OBSIDIAN_AUTH_TOKEN is empty (deferred fill-in)", () => {
    expect(detectMode(parseEnvValues("MCP_AUTH_TOKEN=abc\nOBSIDIAN_AUTH_TOKEN=\n"))).toBe("remote")
  })
})

describe("readEnvObsidianToken", () => {
  it("returns undefined for an empty .env", () => {
    expect(readEnvObsidianToken(parseEnvValues(""))).toBeUndefined()
  })

  it("returns the token value from an existing .env", () => {
    const envValues = parseEnvValues(
      "MCP_AUTH_TOKEN=abc\nOBSIDIAN_AUTH_TOKEN=my-token\nVAULT_NAME=Test\n",
    )

    expect(readEnvObsidianToken(envValues)).toBe("my-token")
  })

  it("returns undefined when the line exists but the value is empty", () => {
    const envValues = parseEnvValues("MCP_AUTH_TOKEN=abc\nOBSIDIAN_AUTH_TOKEN=\nVAULT_NAME=Test\n")

    expect(readEnvObsidianToken(envValues)).toBeUndefined()
  })

  it("returns undefined when the value is an empty pair of quotes", () => {
    const envValues = parseEnvValues('OBSIDIAN_AUTH_TOKEN=old-token\nOBSIDIAN_AUTH_TOKEN=""\n')

    expect(readEnvObsidianToken(envValues)).toBeUndefined()
  })

  it("keeps the quotes around a quoted token", () => {
    expect(readEnvObsidianToken(parseEnvValues('OBSIDIAN_AUTH_TOKEN="my-token"\n'))).toBe(
      '"my-token"',
    )
  })

  it("takes the last active line, as docker --env-file does", () => {
    const envValues = parseEnvValues(
      "OBSIDIAN_AUTH_TOKEN=old-token\nVAULT_NAME=Test\nOBSIDIAN_AUTH_TOKEN=new-token\n",
    )

    expect(readEnvObsidianToken(envValues)).toBe("new-token")
  })

  it("returns undefined when the file has no OBSIDIAN_AUTH_TOKEN line", () => {
    expect(
      readEnvObsidianToken(parseEnvValues("MCP_AUTH_TOKEN=abc\nVAULT_NAME=Test\n")),
    ).toBeUndefined()
  })

  it("trims whitespace from the token value", () => {
    expect(readEnvObsidianToken(parseEnvValues("OBSIDIAN_AUTH_TOKEN=  spaced-token  \n"))).toBe(
      "spaced-token",
    )
  })
})

describe("value readers with an empty last line", () => {
  it.each([
    {
      label: "VAULT_PATH",
      envContent: "VAULT_PATH=/Users/me/OldVault\nVAULT_PATH=\n",
      readValue: readEnvVaultPath,
    },
    {
      label: "PUBLIC_URL",
      envContent: "PUBLIC_URL=https://old.example.com\nPUBLIC_URL=\n",
      readValue: readEnvPublicUrl,
    },
    {
      label: "OBSIDIAN_AUTH_TOKEN",
      envContent: "OBSIDIAN_AUTH_TOKEN=old-token\nOBSIDIAN_AUTH_TOKEN=\n",
      readValue: readEnvObsidianToken,
    },
  ])(
    "read an empty last $label line as unset, as docker --env-file does",
    ({ envContent, readValue }) => {
      expect(readValue(parseEnvValues(envContent))).toBeUndefined()
    },
  )
})

describe("validatePublicUrl", () => {
  it.each([
    { label: "a command substitution", publicUrl: "https://a$(id).example" },
    { label: "a backtick", publicUrl: "https://a`id`.example" },
    { label: "a semicolon", publicUrl: "https://a;id.example" },
  ])("rejects a host containing $label", ({ publicUrl }) => {
    expect(validatePublicUrl(publicUrl)).toEqual({
      kind: "error",
      message:
        "PUBLIC_URL's host may use only letters, digits, dots, hyphens and underscores, or be an IPv6 address in brackets.",
    })
  })

  it.each([
    { label: "a tab", publicUrl: "https://exa\tmple.com" },
    { label: "a line feed", publicUrl: "https://example.com\n:8000" },
    { label: "a carriage return", publicUrl: "https://exa\rmple.com" },
    { label: "a control character", publicUrl: `${String.fromCodePoint(0x01)}https://example.com` },
    { label: "a backslash", publicUrl: "https://example.com\\" },
  ])("rejects a URL containing $label, which the URL parser would rewrite", ({ publicUrl }) => {
    expect(validatePublicUrl(publicUrl)).toEqual({
      kind: "error",
      message:
        "PUBLIC_URL must not contain spaces, tabs, line breaks, control characters or backslashes.",
    })
  })

  it("keeps the path message for a URL whose path holds a space", () => {
    expect(validatePublicUrl("https://example.com/a b")).toEqual({
      kind: "error",
      message:
        "PUBLIC_URL must be a bare origin — no path (e.g. https://vault.example.com, not https://vault.example.com/vault/).",
    })
  })

  it("still trims surrounding spaces before checking", () => {
    expect(validatePublicUrl("  https://vault.example.com  ")).toEqual({
      kind: "ok",
      url: "https://vault.example.com",
    })
  })

  it.each([
    { label: "an international domain", publicUrl: "https://bücher.example" },
    { label: "an IPv6 address", publicUrl: "http://[::1]:8000" },
    { label: "an underscore", publicUrl: "https://vault_cortex.example" },
  ])("accepts a host with $label", ({ publicUrl }) => {
    expect(validatePublicUrl(publicUrl)).toEqual({ kind: "ok", url: publicUrl })
  })

  it("accepts a valid https URL", () => {
    expect(validatePublicUrl("https://vault.example.com")).toEqual({
      kind: "ok",
      url: "https://vault.example.com",
    })
  })

  it.each([
    { label: "localhost", publicUrl: "http://localhost:8000" },
    { label: "127.0.0.1", publicUrl: "http://127.0.0.1:8000" },
  ])("accepts an http URL with a port at $label", ({ publicUrl }) => {
    expect(validatePublicUrl(publicUrl)).toEqual({ kind: "ok", url: publicUrl })
  })

  it.each([
    { publicUrl: "https://vault.example.com", accepted: true },
    { publicUrl: "https://vault.example.com//", accepted: true },
    { publicUrl: "http://localhost:8000", accepted: true },
    { publicUrl: "http://127.0.0.1:8000", accepted: true },
    { publicUrl: "http://[::1]:8000", accepted: true },
    { publicUrl: "http://192.168.1.20:8000", accepted: false },
    { publicUrl: "http://localhost.example.com:8000", accepted: false },
    { publicUrl: "vault.example.com", accepted: false },
    { publicUrl: "ws://vault.example.com", accepted: false },
    { publicUrl: "https://user:fake-secret@vault.example.com", accepted: false },
    { publicUrl: "https://vault.example.com/mcp", accepted: false },
    { publicUrl: "https://vault.example.com?debug=1", accepted: false },
    { publicUrl: "https://vault.example.com#section", accepted: false },
  ])("agrees with the server on $publicUrl", ({ publicUrl, accepted }) => {
    const serverAccepts = (): boolean => {
      try {
        parsePublicUrl(publicUrl)
        return true
      } catch {
        return false
      }
    }

    expect({
      cli: validatePublicUrl(publicUrl).kind === "ok",
      server: serverAccepts(),
    }).toEqual({ cli: accepted, server: accepted })
  })

  it("rejects an http URL at an address that is not this machine", () => {
    expect(validatePublicUrl("http://203.0.113.10:8000")).toEqual({
      kind: "error",
      message:
        "PUBLIC_URL must be https, or http://localhost with your port (e.g. http://localhost:8000), because MCP clients refuse to sign in over http at any other address. To connect from other computers without https, set PUBLIC_URL to that localhost address, point clients at the server's own address and send MCP_AUTH_TOKEN as a bearer token.",
    })
  })

  it("strips a trailing slash", () => {
    expect(validatePublicUrl("https://vault.example.com/")).toEqual({
      kind: "ok",
      url: "https://vault.example.com",
    })
  })

  it("rejects a URL with username and password", () => {
    expect(validatePublicUrl("https://user:pass@vault.example.com")).toEqual({
      kind: "error",
      message: "PUBLIC_URL must not contain credentials (user:password@).",
    })
  })

  it("rejects a URL with username only", () => {
    expect(validatePublicUrl("https://user@vault.example.com")).toEqual({
      kind: "error",
      message: "PUBLIC_URL must not contain credentials (user:password@).",
    })
  })

  it("rejects a URL with password only", () => {
    expect(validatePublicUrl("https://:pass@vault.example.com")).toEqual({
      kind: "error",
      message: "PUBLIC_URL must not contain credentials (user:password@).",
    })
  })

  it("rejects a non-http URL", () => {
    expect(validatePublicUrl("ws://vault.example.com")).toEqual({
      kind: "error",
      message:
        "PUBLIC_URL must be a full http:// or https:// URL (e.g. https://vault.example.com).",
    })
  })

  it("rejects a URL with a trailing /mcp path", () => {
    expect(validatePublicUrl("https://vault.example.com/mcp")).toEqual({
      kind: "error",
      message:
        "Leave /mcp off PUBLIC_URL — it's the base URL and the server adds /mcp itself (e.g. https://vault.example.com).",
    })
  })

  it("rejects invalid syntax", () => {
    expect(validatePublicUrl("not-a-url")).toEqual({
      kind: "error",
      message:
        "PUBLIC_URL must be a full http:// or https:// URL (e.g. https://vault.example.com).",
    })
  })

  it("rejects a URL with a query string", () => {
    expect(validatePublicUrl("https://vault.example.com/?tab=2")).toEqual({
      kind: "error",
      message: "PUBLIC_URL must be a bare origin — no query string (?...) or fragment (#...).",
    })
  })

  it("rejects a URL with a hash fragment", () => {
    expect(validatePublicUrl("https://vault.example.com/#section")).toEqual({
      kind: "error",
      message: "PUBLIC_URL must be a bare origin — no query string (?...) or fragment (#...).",
    })
  })

  it("rejects a bare trailing query delimiter", () => {
    expect(validatePublicUrl("https://vault.example.com/?")).toEqual({
      kind: "error",
      message: "PUBLIC_URL must be a bare origin — no query string (?...) or fragment (#...).",
    })
  })

  it("rejects a bare trailing hash delimiter", () => {
    expect(validatePublicUrl("https://vault.example.com/#")).toEqual({
      kind: "error",
      message: "PUBLIC_URL must be a bare origin — no query string (?...) or fragment (#...).",
    })
  })

  it("rejects a URL with a path prefix", () => {
    expect(validatePublicUrl("https://vault.example.com/vault/")).toEqual({
      kind: "error",
      message:
        "PUBLIC_URL must be a bare origin — no path (e.g. https://vault.example.com, not https://vault.example.com/vault/).",
    })
  })

  it("accepts a bare origin with redundant trailing slashes", () => {
    expect(validatePublicUrl("https://vault.example.com//")).toEqual({
      kind: "ok",
      url: "https://vault.example.com",
    })
  })
})

describe("containsEnvLineBreak", () => {
  it.each([
    { label: "a line feed", value: "Notes\nMCP_AUTH_TOKEN=chosen" },
    { label: "a carriage return", value: "Notes\rMine" },
    { label: "a Unicode line separator", value: `Notes${String.fromCodePoint(0x2028)}Mine` },
    { label: "a Unicode paragraph separator", value: `Notes${String.fromCodePoint(0x2029)}Mine` },
  ])("is true for a value holding $label", ({ value }) => {
    expect(containsEnvLineBreak(value)).toBe(true)
  })

  it.each([
    { label: "plain text with spaces", value: "My Notes" },
    { label: "a tab", value: "My\tNotes" },
    { label: "an escape sequence and a bell", value: "Notes\u001b[2K\u0007Mine" },
  ])("is false for a value holding $label", ({ value }) => {
    expect(containsEnvLineBreak(value)).toBe(false)
  })

  it("is true for exactly the characters at which parseEnvValues ends a line", () => {
    // Every JavaScript line terminator is below U+10000, so these code points cover them all.
    const codePoints = Array.from({ length: 0x10000 }, (_, codePoint) => codePoint)
    const valueHolding = (codePoint: number): string => `A${String.fromCodePoint(codePoint)}B`
    const endsEnvLine = (codePoint: number): boolean => {
      const value = valueHolding(codePoint)
      return parseEnvValues(`VAULT_NAME=${value}`).get("VAULT_NAME") !== value
    }

    const lineEndingCodePoints = codePoints.filter(endsEnvLine)
    const flaggedCodePoints = codePoints.filter((codePoint) => {
      return containsEnvLineBreak(valueHolding(codePoint))
    })

    expect(lineEndingCodePoints).toEqual([0x0a, 0x0d, 0x2028, 0x2029])
    expect(flaggedCodePoints).toEqual(lineEndingCodePoints)
  })
})
