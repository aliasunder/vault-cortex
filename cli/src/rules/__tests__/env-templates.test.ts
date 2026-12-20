import { describe, expect, it } from "vitest"

import { buildLocalEnv, buildRemoteEnv } from "../env-templates.js"

describe("buildLocalEnv", () => {
  it("produces the full expected .env from the given answers", () => {
    const env = buildLocalEnv({
      mcpAuthToken: "abc123",
      vaultPath: "/Users/you/My Vault",
      windowsMode: false,
    })

    const lines = env.split("\n")
    expect(lines).toContain("MCP_AUTH_TOKEN=abc123")
    expect(lines).toContain("VAULT_PATH=/Users/you/My Vault")
  })

  it.each([
    { label: "on Windows", windowsMode: true, expectedLines: ["WINDOWS_MODE=true"] },
    { label: "elsewhere", windowsMode: false, expectedLines: ["WINDOWS_MODE=false"] },
  ])("writes WINDOWS_MODE once, from windowsMode, $label", ({ windowsMode, expectedLines }) => {
    const env = buildLocalEnv({ mcpAuthToken: "abc123", vaultPath: "/vault", windowsMode })

    const windowsModeLines = env.split("\n").filter((line) => line.startsWith("WINDOWS_MODE="))
    expect(windowsModeLines).toEqual(expectedLines)
  })

  it("states defaulted optional settings as uncommented lines", () => {
    const env = buildLocalEnv({ mcpAuthToken: "abc123", vaultPath: "/vault", windowsMode: false })
    const lines = env.split("\n")

    expect(lines).toContain("MEMORY_DIR=About Me")
    expect(lines).toContain("PORT=8000")
    expect(lines).toContain("LOG_LEVEL=info")
  })

  it("writes PUBLIC_URL exactly once — in the optional block with its default", () => {
    const env = buildLocalEnv({ mcpAuthToken: "abc123", vaultPath: "/vault", windowsMode: false })

    const publicUrlLines = env.split("\n").filter((line) => line.startsWith("PUBLIC_URL="))
    expect(publicUrlLines).toEqual(["PUBLIC_URL=http://localhost:8000"])
  })

  it("links to the canonical .env.example and keeps settings with no universal default commented out", () => {
    const env = buildLocalEnv({ mcpAuthToken: "abc123", vaultPath: "/vault", windowsMode: false })

    expect(env).toContain("deploy/local/.env.example")
    expect(env).toContain("# TZ=America/New_York")
    expect(env).not.toMatch(/^TZ=/m)
  })

  it("turns file logging off with the explicit none sentinel, not an absent line", () => {
    const env = buildLocalEnv({ mcpAuthToken: "abc123", vaultPath: "/vault", windowsMode: false })

    const logDirLines = env.split("\n").filter((line) => line.startsWith("LOG_DIR="))
    expect(logDirLines).toEqual(["LOG_DIR=none"])
  })

  it("tells the user how to change a setting and apply it", () => {
    const env = buildLocalEnv({ mcpAuthToken: "abc123", vaultPath: "/vault", windowsMode: false })

    // The whole wrapped header as one literal (comment continuation lines
    // included) — a first-line-only fragment would tolerate drift in the rest.
    expect(env).toContain(
      'To change a setting: run "npx vault-cortex@latest configure --dir\n' +
        '# <this folder>", or edit its value here (uncommenting it first if\n' +
        '# needed) and apply with "npx vault-cortex@latest restart --dir\n' +
        '# <this folder>" (plain docker restart does not re-read this file).',
    )
  })
})

describe("values that would break out of their .env line", () => {
  const lineFeed = String.fromCodePoint(0x0a)

  it("refuses a local vault path with a line break", () => {
    expect(() =>
      buildLocalEnv({
        mcpAuthToken: "abc123",
        vaultPath: `/vault${lineFeed}MCP_AUTH_TOKEN=x`,
        windowsMode: false,
      }),
    ).toThrow(new Error("VAULT_PATH must not contain a line break."))
  })

  it("refuses a remote vault name with a Unicode line separator", () => {
    expect(() =>
      buildRemoteEnv({
        mcpAuthToken: "abc123",
        publicUrl: "https://vault.example.com",
        obsidianAuthToken: undefined,
        vaultName: `Notes${String.fromCodePoint(0x2028)}MCP_AUTH_TOKEN=x`,
        vaultPassword: undefined,
      }),
    ).toThrow(new Error("VAULT_NAME must not contain a line break."))
  })
})

describe("buildRemoteEnv", () => {
  const baseAnswers = {
    mcpAuthToken: "abc123",
    publicUrl: "https://vault.example.com",
    obsidianAuthToken: "sync-token-xyz",
    vaultName: "MyVault",
  }

  it("fills in all four required values as uncommented lines", () => {
    const env = buildRemoteEnv(baseAnswers)
    const lines = env.split("\n")

    expect(lines).toContain("MCP_AUTH_TOKEN=abc123")
    expect(lines).toContain("PUBLIC_URL=https://vault.example.com")
    expect(lines).toContain("OBSIDIAN_AUTH_TOKEN=sync-token-xyz")
    expect(lines).toContain("VAULT_NAME=MyVault")
  })

  it("keeps VAULT_PASSWORD commented out when the vault has no encryption", () => {
    const env = buildRemoteEnv(baseAnswers)

    expect(env).toContain("# VAULT_PASSWORD=")
    expect(env).not.toMatch(/^VAULT_PASSWORD=/m)
  })

  it("writes VAULT_PASSWORD as a real line when provided", () => {
    const env = buildRemoteEnv({ ...baseAnswers, vaultPassword: "hunter2" })
    const lines = env.split("\n")

    expect(lines).toContain("VAULT_PASSWORD=hunter2")
  })

  it("writes an empty OBSIDIAN_AUTH_TOKEN line under the sign-in options when the token was skipped", () => {
    const env = buildRemoteEnv({ ...baseAnswers, obsidianAuthToken: "" })

    expect(env).toContain(
      "# Obsidian Sync auth token. Leave empty to sign in on the server's sign-in\n" +
        "# page at your PUBLIC_URL once it starts (over HTTPS), or generate one with:\n" +
        "#   npx vault-cortex@latest get-sync-token --dir <this folder>\n" +
        "OBSIDIAN_AUTH_TOKEN=\n",
    )
  })

  it("states defaulted sync settings as uncommented lines", () => {
    const env = buildRemoteEnv(baseAnswers)
    const lines = env.split("\n")

    expect(lines).toContain("DEVICE_NAME=vault-cortex")
    expect(lines).toContain("CONFLICT_STRATEGY=merge")
    expect(lines).toContain("SYNC_MODE=bidirectional")
    expect(lines).toContain("SYNC_EXCLUDED_FOLDERS=")
    expect(lines).toContain("SYNC_FILE_TYPES=")
    expect(lines).toContain("PUID=1000")
  })

  it("links to the canonical .env.example and keeps settings with no universal default commented out", () => {
    const env = buildRemoteEnv(baseAnswers)

    expect(env).toContain("deploy/remote/.env.example")
    expect(env).toContain("# TZ=America/New_York")
    expect(env).toContain("# PROTECTED_PATHS=About Me,Daily Notes")
    expect(env).not.toMatch(/^TZ=/m)
    expect(env).not.toMatch(/^PROTECTED_PATHS=/m)
  })

  it("tells the user how to change a setting and apply it", () => {
    const env = buildRemoteEnv(baseAnswers)

    // The whole wrapped header as one literal (comment continuation lines
    // included) — a first-line-only fragment would tolerate drift in the rest.
    expect(env).toContain(
      'To change a setting: run "npx vault-cortex@latest configure --dir\n' +
        '# <this folder>", or edit its value here (uncommenting it first if\n' +
        '# needed) and apply with "npx vault-cortex@latest restart --dir\n' +
        '# <this folder>" (plain docker restart does not re-read this file).',
    )
  })
})
