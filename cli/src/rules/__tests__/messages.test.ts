import { execFileSync } from "node:child_process"
import { readFileSync } from "node:fs"
import { describe, expect, it } from "vitest"

import {
  COMPOSE_MANAGEMENT_LEAD,
  LOCAL_GUIDE_LINE,
  REMOTE_GUIDE_LINE,
} from "../../__tests__/command-stubs.js"
import {
  buildComposeEntryInstructions,
  buildLoopbackMemberNote,
  describeAdditionOutcome,
  describeAdditionWithoutDocker,
  describeComposeFormRefusal,
  describeComposeMemberNeedsTerminal,
  describeComposeMemberRemoval,
} from "../member-messages.js"
import {
  buildDaemonUnavailableMessage,
  buildInUseNameQuestion,
  buildLocalConnectMessage,
  buildRemoteConnectMessage,
  buildServerAddressMessage,
  buildSetupModeMessage,
  buildUploadLinksAdvice,
  describeComposeFileConfigureRefusal,
  describeComposeInstallRefusal,
  describeComposeManagement,
  describeOtherInstalls,
  mcpUrlFor,
  vaultCortexCommand,
} from "../messages.js"

describe("describeOtherInstalls", () => {
  it("names each install with its manager and folder, and where a CLI install's folder is when one is unknown", () => {
    const message = describeOtherInstalls([
      {
        kind: "container",
        instanceName: "vault-cortex",
        mode: "local",
        state: "stopped",
        hostPort: 8000,
        installFolder: undefined,
      },
      {
        kind: "container",
        instanceName: "work",
        mode: "local",
        state: "running",
        hostPort: 8001,
        installFolder: { managedBy: "cli", path: "/vaults/work" },
      },
      {
        kind: "container",
        instanceName: "team",
        mode: "remote",
        state: "running",
        hostPort: 8002,
        installFolder: { managedBy: "compose", path: "/srv/team" },
      },
    ])

    expect(message).toBe(
      "This machine already has Vault Cortex installs: vault-cortex (folder unknown), work (a CLI install in /vaults/work), team (a Compose install in /srv/team).\n" +
        "To manage one of them instead, press Ctrl-C and use its folder: --dir for a CLI install, docker compose there for a Compose install.\n" +
        "A CLI install's folder is where its .env is: by default vault-cortex inside the folder you first ran init from.\n" +
        COMPOSE_MANAGEMENT_LEAD +
        REMOTE_GUIDE_LINE,
    )
  })

  it("leaves out the folder hint when every install's folder is known", () => {
    const message = describeOtherInstalls([
      {
        kind: "container",
        instanceName: "work",
        mode: "local",
        state: "running",
        hostPort: 8001,
        installFolder: { managedBy: "cli", path: "/vaults/work" },
      },
    ])

    expect(message).toBe(
      "This machine already has Vault Cortex installs: work (a CLI install in /vaults/work).\n" +
        "To manage one of them instead, press Ctrl-C and use its folder: --dir for a CLI install, docker compose there for a Compose install.",
    )
  })
})

describe("describeComposeManagement", () => {
  it("links each given mode's guide once", () => {
    expect(describeComposeManagement(["local", "local"])).toBe(
      COMPOSE_MANAGEMENT_LEAD + LOCAL_GUIDE_LINE,
    )
  })

  it("links both guides, local first, when the modes are local and remote", () => {
    expect(describeComposeManagement(["remote", "local"])).toBe(
      `${COMPOSE_MANAGEMENT_LEAD}${LOCAL_GUIDE_LINE}\n${REMOTE_GUIDE_LINE}`,
    )
  })

  it("links both guides when a mode is unknown", () => {
    expect(describeComposeManagement(["remote", "unknown"])).toBe(
      `${COMPOSE_MANAGEMENT_LEAD}${LOCAL_GUIDE_LINE}\n${REMOTE_GUIDE_LINE}`,
    )
  })
})

describe("setup guide links", () => {
  /** Matches a link into a guide's section and captures the guide's mode and the section's anchor. */
  const GUIDE_SECTION_LINK = /deploy\/(?<guideMode>\w+)\/README\.md#(?<anchor>[\w-]+)/g

  /** Matches a Markdown heading below the title and captures its text. */
  const SECTION_HEADING = /^#{2,} (?<text>.+)$/gm

  /** GitHub's anchor for a heading: lowercase, punctuation dropped, spaces as hyphens. */
  const toHeadingAnchor = (headingText: string | undefined): string | undefined => {
    return headingText
      ?.toLowerCase()
      .replaceAll(/[^\w\- ]/g, "")
      .replaceAll(" ", "-")
  }

  // Over http, the remote connect message links both of its guide sections.
  const remoteHttpConnectMessage = buildRemoteConnectMessage({
    targetDir: "/srv/vault-cortex",
    instanceName: "vault-cortex",
    authToken: { kind: "shown", token: "abc123deadbeef" },
    publicUrl: "http://203.0.113.10:8000",
    startStatus: "running",
    hasObsidianToken: true,
  })

  /** The member messages that link a guide: the Compose refusal, the loopback note and the start lines. */
  const memberGuideMessages = (mode: "local" | "remote"): ReadonlyArray<string> => {
    const targetDir = "/srv/vault-cortex"
    return [
      describeComposeMemberNeedsTerminal({ evidence: "container", targetDir, mode }),
      buildComposeEntryInstructions({
        entry: "alex:secret",
        addressShown: true,
        evidence: "container",
        targetDir,
        mode,
      }),
      describeComposeMemberRemoval({ evidence: "container", targetDir, mode }),
      describeComposeFormRefusal({
        problem: { kind: "special-character", entryName: "alex" },
        cause: "no-container",
        targetDir,
        mode,
      }),
      describeAdditionWithoutDocker({
        shownName: "alex",
        targetDir,
        mode,
        daemonStatus: "not-running",
      }),
      buildLoopbackMemberNote({ mcpUrl: "http://localhost:8000/mcp", mode }),
      describeAdditionOutcome({
        outcome: { kind: "no-container" },
        shownName: "alex",
        targetDir,
        mode,
      }),
    ]
  }

  const memberAnchors = [
    "sharing-a-vault-with-several-people",
    "restart",
    "restart",
    "sharing-a-vault-with-several-people",
    "restart",
    "sharing-a-vault-with-several-people",
    "restart",
  ]

  /** The refusals of an install the CLI does not run that link a guide's section. */
  const managerGuideMessages = (mode: "local" | "remote"): ReadonlyArray<string> => {
    const targetDir = "/srv/vault-cortex"
    return [
      describeComposeInstallRefusal({ mode, targetDir, composeFolder: undefined }),
      describeComposeFileConfigureRefusal({ mode, targetDir }),
    ]
  }

  const managerAnchors = ["updating", "configuration"]

  it.each([
    {
      mode: "local" as const,
      messages: [
        describeComposeManagement(["local"]),
        buildUploadLinksAdvice("local"),
        ...memberGuideMessages("local"),
        ...managerGuideMessages("local"),
      ],
      expectedAnchors: ["updating", "upload-links", ...memberAnchors, ...managerAnchors],
    },
    {
      mode: "remote" as const,
      messages: [
        describeComposeManagement(["remote"]),
        buildUploadLinksAdvice("remote"),
        remoteHttpConnectMessage,
        ...memberGuideMessages("remote"),
        ...managerGuideMessages("remote"),
      ],
      expectedAnchors: [
        "updating",
        "upload-links",
        "direct-access-testing-only",
        "https-access",
        ...memberAnchors,
        ...managerAnchors,
      ],
    },
  ])("all point at headings the $mode guide has", ({ mode, messages, expectedAnchors }) => {
    const guide = readFileSync(
      new URL(`../../../../deploy/${mode}/README.md`, import.meta.url),
      "utf8",
    )
    const guideAnchors = [...guide.matchAll(SECTION_HEADING)].map((heading) =>
      toHeadingAnchor(heading.groups?.text),
    )
    const linkedSections = [...messages.join("\n").matchAll(GUIDE_SECTION_LINK)].map((link) => ({
      guideMode: link.groups?.guideMode,
      anchor: link.groups?.anchor,
    }))

    expect(linkedSections).toEqual(expectedAnchors.map((anchor) => ({ guideMode: mode, anchor })))
    expect(guideAnchors).toEqual(expect.arrayContaining(expectedAnchors))
  })

  it("points the Compose refusal at a heading the CLI reference has", () => {
    const refusal = describeComposeInstallRefusal({
      mode: "local",
      targetDir: "/srv/vault-cortex",
      composeFolder: undefined,
    })
    const cliReference = readFileSync(new URL("../../../README.md", import.meta.url), "utf8")

    expect(refusal).toContain("/cli/README.md#compose-installs")
    expect(cliReference).toContain("\n## Compose installs\n")
  })
})

describe("buildInUseNameQuestion", () => {
  it("names the existing CLI install's folder and how to manage it from there", () => {
    const question = buildInUseNameQuestion({
      requestedName: "vault-cortex",
      cliInstallFolder: "/home/jane/vault-cortex",
    })

    expect(question).toBe(
      'An install named "vault-cortex" already exists on this machine, as a CLI install in /home/jane/vault-cortex.\n' +
        "To use that install instead, press Ctrl-C and pass that folder with --dir.\n" +
        "What should this install do?",
    )
  })

  it("says where a CLI install's folder usually is when the existing install's folder is unknown", () => {
    const question = buildInUseNameQuestion({
      requestedName: "work",
      cliInstallFolder: undefined,
    })

    expect(question).toBe(
      'An install named "work" already exists on this machine (its container or data volumes are here).\n' +
        "To use that install instead, press Ctrl-C and use its folder: --dir for a CLI install, docker compose there for a Compose install.\n" +
        "A CLI install's folder is where its .env is: by default vault-cortex inside the folder you first ran init from.\n" +
        "What should this install do?",
    )
  })
})

describe("vaultCortexCommand", () => {
  it("prints the command alone when no folder is given", () => {
    expect(vaultCortexCommand("init")).toBe("npx vault-cortex@latest init")
  })

  it("single-quotes the folder on macOS and Linux", () => {
    expect(vaultCortexCommand("restart", "/home/me/My Notes (2024)/vault-cortex", "linux")).toBe(
      "npx vault-cortex@latest restart --dir '/home/me/My Notes (2024)/vault-cortex'",
    )
  })

  it("keeps an apostrophe in a Windows folder, which double quotes keep literal", () => {
    expect(vaultCortexCommand("start", "C:\\Users\\O'Brien\\Sam’s notes", "win32")).toBe(
      `npx vault-cortex@latest start --dir "C:\\Users\\O'Brien\\Sam’s notes"`,
    )
  })

  it("double-quotes the folder on Windows, the only quoting cmd.exe understands", () => {
    expect(vaultCortexCommand("start", "C:\\Users\\me\\R&D\\vault-cortex", "win32")).toBe(
      'npx vault-cortex@latest start --dir "C:\\Users\\me\\R&D\\vault-cortex"',
    )
  })

  it.each([
    { label: "a dollar sign", folderPath: "/home/me/a$b", platform: "linux" as const },
    { label: "a backtick", folderPath: "/home/me/a`b", platform: "darwin" as const },
    { label: "a single quote", folderPath: "/home/me/Sam's vault", platform: "linux" as const },
    { label: "a double quote", folderPath: '/home/me/a"b', platform: "linux" as const },
    { label: "a curly quote", folderPath: "/home/me/Sam’s vault", platform: "darwin" as const },
    { label: "an exclamation mark", folderPath: "/home/me/a!b", platform: "linux" as const },
    {
      label: "a backslash outside Windows",
      folderPath: "/home/me/a\\b",
      platform: "linux" as const,
    },
    { label: "a control character", folderPath: "/home/me/a\u001bb", platform: "linux" as const },
    { label: "a dollar sign on Windows", folderPath: "C:\\me\\a$b", platform: "win32" as const },
    { label: "a percent sign on Windows", folderPath: "C:\\me\\a%b%", platform: "win32" as const },
    {
      label: "a curly double quote on Windows",
      folderPath: "C:\\me\\a”b",
      platform: "win32" as const,
    },
  ])(
    "prints a placeholder for a folder holding $label, which some shell would not keep literal",
    ({ folderPath, platform }) => {
      expect(vaultCortexCommand("start", folderPath, platform)).toBe(
        "npx vault-cortex@latest start --dir <install folder>",
      )
    },
  )

  it.skipIf(process.platform === "win32")("gives a POSIX shell back the exact folder", () => {
    const folderPath = "/tmp/My Notes (2024) & more #1 [x] {y} ~é, a+b=c@d:e/vault-cortex"
    const printed = vaultCortexCommand("start", folderPath, "linux")
    const quotedFolder = printed.slice(printed.indexOf("--dir ") + "--dir ".length)

    const shellOutput = execFileSync("sh", ["-c", `printf '%s' ${quotedFolder}`], {
      encoding: "utf8",
    })

    expect(shellOutput).toBe(folderPath)
  })
})

// ── Expected rules (mirrors the module-private helpers at RULE_WIDTH = 56) ────
// Tests run in non-TTY, so paint() is a no-op — these are the raw strings.

const RULE_WIDTH = 56

const expectedTopRule = (label: string): string =>
  `╭── ${label} ${"─".repeat(Math.max(0, RULE_WIDTH - label.length - 6))}╮`

const expectedBottomRule = (): string => `╰${"─".repeat(RULE_WIDTH - 2)}╯`

const expectedSectionRule = (label: string): string =>
  `── ${label} ${"─".repeat(Math.max(0, RULE_WIDTH - label.length - 4))}`

// ── Helpers ────────────────────────────────────────────────────────────────────

const localDefaults = {
  targetDir: "/home/user/vault-cortex",
  instanceName: "vault-cortex",
  authToken: { kind: "shown" as const, token: "abc123deadbeef" },
  startStatus: "not-started" as const,
  publicUrl: "http://localhost:8000",
}

const remoteDefaults = {
  targetDir: "/home/user/vault-cortex",
  instanceName: "vault-cortex",
  authToken: { kind: "shown" as const, token: "abc123deadbeef" },
  publicUrl: "https://vault.example.com",
  startStatus: "not-started" as const,
  hasObsidianToken: true,
}

/** Every way a connect message gives the token, with the lines it prints. The folder is the one both defaults name. */
const authTokenCases = [
  {
    label: "a shown token alone on its own line",
    authToken: { kind: "shown" as const, token: "abc123deadbeef" },
    tokenLines: "  Auth token:\n  abc123deadbeef",
  },
  {
    label: "a saved token's place and copy command",
    authToken: { kind: "saved" as const, clipboard: "found" as const },
    tokenLines:
      "  Auth token: MCP_AUTH_TOKEN in /home/user/vault-cortex/.env\n" +
      "  To copy it when an app asks for it, run:\n" +
      "    npx vault-cortex@latest copy-auth-token --dir '/home/user/vault-cortex'",
  },
  {
    label: "a saved token's place, no copy command",
    authToken: { kind: "saved" as const, clipboard: "not-found" as const },
    tokenLines: "  Auth token: MCP_AUTH_TOKEN in /home/user/vault-cortex/.env",
  },
  {
    label: "a kept token's place and copy command",
    authToken: { kind: "kept" as const, clipboard: "found" as const },
    tokenLines:
      "  Auth token: use the existing MCP_AUTH_TOKEN in /home/user/vault-cortex/.env\n" +
      "  To copy it when an app asks for it, run:\n" +
      "    npx vault-cortex@latest copy-auth-token --dir '/home/user/vault-cortex'",
  },
  {
    label: "a kept token's place, no copy command",
    authToken: { kind: "kept" as const, clipboard: "not-found" as const },
    tokenLines: "  Auth token: use the existing MCP_AUTH_TOKEN in /home/user/vault-cortex/.env",
  },
  {
    label: "a copied token's place, with the copy command left to the notice below",
    authToken: { kind: "saved" as const, clipboard: "token-copied" as const },
    tokenLines: "  Auth token: MCP_AUTH_TOKEN in /home/user/vault-cortex/.env",
  },
]

/** Claude Code's second step for each way a connect message gives the token. */
const signInStepCases = [
  {
    label: "copies the token again before the page opens when a clipboard program is found",
    authToken: { kind: "saved" as const, clipboard: "found" as const },
    signInStep:
      "  2. copy the auth token and open the consent page (paste both lines at once):\n" +
      "     npx -y vault-cortex@latest copy-auth-token --dir '/home/user/vault-cortex'\n" +
      "     claude mcp login vault-cortex\n",
  },
  {
    label: "copies the token again after a copy, which step 1's command replaces",
    authToken: { kind: "kept" as const, clipboard: "token-copied" as const },
    signInStep:
      "  2. copy the auth token and open the consent page (paste both lines at once):\n" +
      "     npx -y vault-cortex@latest copy-auth-token --dir '/home/user/vault-cortex'\n" +
      "     claude mcp login vault-cortex\n",
  },
  {
    label: "only opens the page when no clipboard program is found",
    authToken: { kind: "saved" as const, clipboard: "not-found" as const },
    signInStep: "  2. claude mcp login vault-cortex\n",
  },
  {
    label: "only opens the page when the token is shown",
    authToken: { kind: "shown" as const, token: "abc123deadbeef" },
    signInStep: "  2. claude mcp login vault-cortex\n",
  },
]

// ── buildLocalConnectMessage ───────────────────────────────────────────────────

describe("buildLocalConnectMessage", () => {
  it("prints the whole connect message for a server that has not started", () => {
    const message = buildLocalConnectMessage({
      targetDir: "/home/user/vault-cortex",
      instanceName: "vault-cortex",
      authToken: { kind: "shown", token: "abc123deadbeef" },
      startStatus: "not-started",
      publicUrl: "http://localhost:8123",
    })

    expect(message).toBe(`${expectedTopRule("Connect")}

Start the server:
  npx vault-cortex@latest start --dir '/home/user/vault-cortex'

${expectedSectionRule("MCP client")}

Connect your MCP client:
  URL:        http://localhost:8123/mcp
  Auth token:
  abc123deadbeef

Add the URL above as a remote MCP server (leave Client ID/Secret empty),
then approve the consent page with the token. For example, Claude Code:
  1. claude mcp add --scope user --transport http vault-cortex http://localhost:8123/mcp
  2. claude mcp login vault-cortex
  3. paste the auth token on the page and approve — the client holds
     auto-refreshing access tokens; the token never sits in client config

Other clients (opencode, Cursor, …) take the URL above too. claude.ai
and Claude Mobile can't reach a localhost address.
Claude Desktop only accepts https URLs in its connector dialog, so bridge
it with mcp-remote:
  "vault-cortex": {
    "command": "npx",
    "args": ["-y", "mcp-remote", "http://localhost:8123/mcp",
      "--header", "Authorization: Bearer <auth token>"]
  }

${expectedSectionRule("Non-OAuth")}

Clients without OAuth, scripts, and curl send the token directly:
  curl -H "Authorization: Bearer <token>" http://localhost:8123/mcp

Smoke test:
  curl http://localhost:8123/healthz

${expectedSectionRule("Settings")}

Adjust optional settings (memory layer and folder, daily notes
folder and format, file tools, upload links, read-only mode, semantic
search, port, timezone):
  npx vault-cortex@latest configure --dir '/home/user/vault-cortex'

Or edit /home/user/vault-cortex/.env directly — change a value (uncommenting it
first if needed), then apply it (plain docker restart does not re-read .env):
  npx vault-cortex@latest restart --dir '/home/user/vault-cortex'

Update to the latest release:
  npx vault-cortex@latest upgrade --dir '/home/user/vault-cortex'

Full docs: https://github.com/aliasunder/vault-cortex

${expectedBottomRule()}`)
  })

  it("wraps the output in top and bottom box-drawing rules", () => {
    const message = buildLocalConnectMessage(localDefaults)

    const lines = message.split("\n")
    expect(lines[0]).toBe(expectedTopRule("Connect"))
    expect(lines.at(-1)).toBe(expectedBottomRule())
  })

  it("includes MCP client, Non-OAuth, and Settings section dividers", () => {
    const lines = buildLocalConnectMessage(localDefaults).split("\n")

    expect(lines).toContain(expectedSectionRule("MCP client"))
    expect(lines).toContain(expectedSectionRule("Non-OAuth"))
    expect(lines).toContain(expectedSectionRule("Settings"))
  })

  it("builds URLs from PUBLIC_URL's port", () => {
    const message = buildLocalConnectMessage({
      ...localDefaults,
      publicUrl: "http://localhost:9999",
    })

    expect(message).toContain("http://localhost:9999/mcp")
    expect(message).toContain("http://localhost:9999/healthz")
  })

  it("builds URLs from an https PUBLIC_URL instead of localhost", () => {
    const message = buildLocalConnectMessage({
      ...localDefaults,
      publicUrl: "https://vault.home.example:8443",
    })

    expect(message).toContain(
      "claude mcp add --scope user --transport http vault-cortex https://vault.home.example:8443/mcp\n",
    )
    expect(message).toContain("curl https://vault.home.example:8443/healthz")
    expect(message).not.toContain("localhost:8000")
  })

  it("builds URLs from PUBLIC_URL's origin, dropping any path", () => {
    const message = buildLocalConnectMessage({
      ...localDefaults,
      publicUrl: "https://vault.home.example/base",
    })

    expect(message).toContain("curl https://vault.home.example/healthz")
    expect(message).not.toContain("/base")
  })

  it("says claude.ai and Claude Mobile can't reach a local install's address", () => {
    const message = buildLocalConnectMessage(localDefaults)

    expect(message).toContain("claude.ai\nand Claude Mobile can't reach a localhost address.\n")
  })

  it.each([
    {
      label: "localhost",
      publicUrl: "http://localhost:8000",
      bridgeArgs: '["-y", "mcp-remote", "http://localhost:8000/mcp",\n',
    },
    {
      label: "127.0.0.1",
      publicUrl: "http://127.0.0.1:8000",
      bridgeArgs: '["-y", "mcp-remote", "http://127.0.0.1:8000/mcp",\n',
    },
    {
      label: "[::1]",
      publicUrl: "http://[::1]:8000",
      bridgeArgs: '["-y", "mcp-remote", "http://[::1]:8000/mcp",\n',
    },
  ])("bridges Claude Desktop to $label", ({ publicUrl, bridgeArgs }) => {
    const message = buildLocalConnectMessage({ ...localDefaults, publicUrl })

    expect(message).toContain(`"args": ${bridgeArgs}`)
  })

  it("tells every client to connect directly to an https PUBLIC_URL, with no mcp-remote bridge", () => {
    const message = buildLocalConnectMessage({
      ...localDefaults,
      publicUrl: "https://vault.home.example",
    })

    expect(message).toContain(
      "  3. paste the auth token on the page and approve — the client holds\n" +
        "     auto-refreshing access tokens; the token never sits in client config\n" +
        "\n" +
        "Reachable over https from any MCP client — Claude Desktop, claude.ai (web\n" +
        "and mobile), opencode, Cursor — from any device.\n" +
        "\n" +
        "── Non-OAuth",
    )
    expect(message).not.toContain("mcp-remote")
    expect(message).not.toContain("can't reach a localhost address")
  })

  it("routes an upper-case HTTPS PUBLIC_URL to the https guidance", () => {
    const message = buildLocalConnectMessage({
      ...localDefaults,
      publicUrl: "HTTPS://vault.home.example",
    })

    expect(message).toContain(
      "Reachable over https from any MCP client — Claude Desktop, claude.ai (web\n",
    )
    expect(message).not.toContain("mcp-remote")
  })

  it("shows 'The server is running.' when startStatus is running", () => {
    const message = buildLocalConnectMessage({
      ...localDefaults,
      startStatus: "running",
    })

    expect(message).toContain("The server is running.")
    expect(message).not.toContain("Start the server:")
  })

  it("shows the start command when startStatus is not-started", () => {
    const message = buildLocalConnectMessage({
      ...localDefaults,
      startStatus: "not-started",
    })

    // Bound to the start line specifically — the update-guidance block also
    // prints an npx command, so a bare command match could pass on that.
    expect(message).toContain(
      `Start the server:\n  npx vault-cortex@latest start --dir '${localDefaults.targetDir}'`,
    )
  })

  it.each(authTokenCases)("gives $label", ({ authToken, tokenLines }) => {
    const message = buildLocalConnectMessage({ ...localDefaults, authToken })

    expect(message).toContain(
      `  URL:        http://localhost:8000/mcp\n${tokenLines}\n\nAdd the URL above`,
    )
  })

  it.each(signInStepCases)("$label", ({ authToken, signInStep }) => {
    const message = buildLocalConnectMessage({ ...localDefaults, authToken })

    expect(message).toContain(
      `  1. claude mcp add --scope user --transport http vault-cortex http://localhost:8000/mcp\n${signInStep}  3. paste the auth token`,
    )
  })

  it("includes the targetDir in the settings paragraph", () => {
    const message = buildLocalConnectMessage(localDefaults)

    expect(message).toContain(`${localDefaults.targetDir}/.env`)
  })

  it("links Full docs to the repo front page, not a deep blob URL", () => {
    const message = buildLocalConnectMessage(localDefaults)

    expect(message).toContain("Full docs: https://github.com/aliasunder/vault-cortex\n")
    expect(message).not.toContain("blob/main/deploy/local/README.md")
  })

  it("includes the image update command with the targetDir", () => {
    const message = buildLocalConnectMessage(localDefaults)

    expect(message).toContain("Update to the latest release:")
    expect(message).toContain(`npx vault-cortex@latest upgrade --dir '${localDefaults.targetDir}'`)
  })

  it("tells a .env editor to restart with the targetDir", () => {
    const message = buildLocalConnectMessage(localDefaults)

    expect(message).toContain(
      `then apply it (plain docker restart does not re-read .env):\n  npx vault-cortex@latest restart --dir '${localDefaults.targetDir}'`,
    )
  })

  it("includes the OAuth connect walkthrough", () => {
    const message = buildLocalConnectMessage(localDefaults)

    expect(message).toContain("claude mcp add")
    expect(message).toContain("  3. paste the auth token on the page and approve")
  })

  it("includes the curl guidance for non-OAuth clients", () => {
    const message = buildLocalConnectMessage(localDefaults)

    expect(message).toContain('curl -H "Authorization: Bearer <token>"')
  })

  it("includes the smoke test command", () => {
    const message = buildLocalConnectMessage(localDefaults)

    expect(message).toContain("Smoke test:")
    expect(message).toContain("curl http://localhost:8000/healthz")
  })

  it("shows 'starting in the background' when startStatus is starting", () => {
    const message = buildLocalConnectMessage({
      ...localDefaults,
      startStatus: "starting",
    })

    expect(message).toContain("starting in the background")
    expect(message).toContain("docker logs vault-cortex")
    expect(message).not.toContain("Start the server:")
    expect(message).not.toContain("npx vault-cortex@latest start")
  })

  it("shows the smoke test when startStatus is starting", () => {
    const message = buildLocalConnectMessage({
      ...localDefaults,
      startStatus: "starting",
    })

    expect(message).toContain("Smoke test:")
  })

  it("omits the smoke test once the server is running", () => {
    const message = buildLocalConnectMessage({
      ...localDefaults,
      startStatus: "running",
    })

    // The CLI just health-checked this exact URL. The curl auth guidance must
    // survive (the omission removes one block, not the section), and the
    // triple-newline check catches a stray blank line from the assembly.
    expect(message).not.toContain("Smoke test:")
    expect(message).not.toContain("curl http://localhost:8000/healthz")
    expect(message).toContain('curl -H "Authorization: Bearer <token>"')
    expect(message).not.toMatch(/\n\n\n/)
  })

  it("names a custom instance in the logs command and both connector entries", () => {
    const message = buildLocalConnectMessage({
      ...localDefaults,
      instanceName: "work",
      publicUrl: "http://localhost:8001",
      startStatus: "starting",
    })

    expect(message).toContain("check progress:\n  docker logs work\n")
    expect(message).toContain(
      "  1. claude mcp add --scope user --transport http work http://localhost:8001/mcp\n" +
        "  2. claude mcp login work\n",
    )
    expect(message).toContain('  "work": {\n')
    expect(message).not.toContain("docker logs vault-cortex")
    expect(message).not.toContain("transport http vault-cortex")
    expect(message).not.toContain('"vault-cortex": {')
  })
})

// ── buildRemoteConnectMessage ──────────────────────────────────────────────────

describe("buildRemoteConnectMessage", () => {
  it("prints the whole connect message for a server that has not started or signed in", () => {
    const message = buildRemoteConnectMessage({
      targetDir: "/srv/vault-cortex",
      instanceName: "vault-cortex",
      authToken: { kind: "shown", token: "abc123deadbeef" },
      publicUrl: "https://vault.example.com",
      startStatus: "not-started",
      hasObsidianToken: false,
    })

    expect(message).toBe(`${expectedTopRule("Connect")}

Start the server:
  npx vault-cortex@latest start --dir '/srv/vault-cortex'
Until it's signed in to Obsidian Sync, it shows a sign-in page instead of
syncing. Open the page:
  https://vault.example.com
It asks for the auth token (MCP_AUTH_TOKEN in .env) and your Obsidian password,
and the server restarts itself when you finish.
Or sign in from this terminal:
  npx vault-cortex@latest get-sync-token --dir '/srv/vault-cortex'

${expectedSectionRule("MCP client")}

Connect your MCP client:
  URL:        https://vault.example.com/mcp
  Auth token:
  abc123deadbeef

Add the URL above as a remote MCP server (leave Client ID/Secret empty),
then approve the consent page with the token. For example, Claude Code:
  1. claude mcp add --scope user --transport http vault-cortex https://vault.example.com/mcp
  2. claude mcp login vault-cortex
  3. paste the auth token on the page and approve — the client holds
     auto-refreshing access tokens; the token never sits in client config

Reachable over https from any MCP client — Claude Desktop, claude.ai (web
and mobile), opencode, Cursor — from any device.

${expectedSectionRule("Non-OAuth")}

Clients without OAuth, scripts, and curl send the token directly:
  curl -H "Authorization: Bearer <token>" https://vault.example.com/mcp

Smoke test:
  curl https://vault.example.com/healthz

${expectedSectionRule("Settings")}

Adjust optional settings (memory layer and folder, daily notes
folder and format, file tools, upload links, read-only mode, semantic
search, port, timezone, sync direction):
  npx vault-cortex@latest configure --dir '/srv/vault-cortex'

Or edit /srv/vault-cortex/.env directly — change a value (uncommenting it
first if needed), then apply it (plain docker restart does not re-read .env):
  npx vault-cortex@latest restart --dir '/srv/vault-cortex'

Update to the latest release:
  npx vault-cortex@latest upgrade --dir '/srv/vault-cortex'

For HTTPS options (API Gateway, Caddy, Cloudflare Tunnel), see:
https://github.com/aliasunder/vault-cortex/blob/main/deploy/remote/README.md#https-access

${expectedBottomRule()}`)
  })

  it("wraps the output in top and bottom box-drawing rules", () => {
    const message = buildRemoteConnectMessage(remoteDefaults)

    const lines = message.split("\n")
    expect(lines[0]).toBe(expectedTopRule("Connect"))
    expect(lines.at(-1)).toBe(expectedBottomRule())
  })

  it("includes MCP client, Non-OAuth, and Settings section dividers", () => {
    const lines = buildRemoteConnectMessage(remoteDefaults).split("\n")

    expect(lines).toContain(expectedSectionRule("MCP client"))
    expect(lines).toContain(expectedSectionRule("Non-OAuth"))
    expect(lines).toContain(expectedSectionRule("Settings"))
  })

  it("builds URLs from the given publicUrl", () => {
    const message = buildRemoteConnectMessage({
      ...remoteDefaults,
      publicUrl: "https://my-vault.example.com",
    })

    expect(message).toContain("https://my-vault.example.com/mcp")
    expect(message).toContain("https://my-vault.example.com/healthz")
  })

  it("shows 'The server is running.' when startStatus is running", () => {
    const message = buildRemoteConnectMessage({
      ...remoteDefaults,
      startStatus: "running",
    })

    expect(message).toContain("The server is running.\n\n")
    expect(message).not.toContain("Start the server:")
    expect(message).not.toContain("sign-in page")
  })

  it("shows 'starting in the background' when startStatus is starting", () => {
    const message = buildRemoteConnectMessage({
      ...remoteDefaults,
      startStatus: "starting",
    })

    expect(message).toContain("starting in the background")
    expect(message).toContain("docker logs vault-cortex")
    expect(message).not.toContain("Start the server:")
    expect(message).not.toContain("npx vault-cortex@latest start")
  })

  it("names a custom instance in the logs command and the connector entry", () => {
    const message = buildRemoteConnectMessage({
      ...remoteDefaults,
      instanceName: "work",
      startStatus: "starting",
    })

    expect(message).toContain("check progress:\n  docker logs work\n")
    expect(message).toContain(
      "  1. claude mcp add --scope user --transport http work https://vault.example.com/mcp\n" +
        "  2. claude mcp login work\n",
    )
    expect(message).not.toContain("docker logs vault-cortex")
    expect(message).not.toContain("transport http vault-cortex")
  })

  it("shows the health check block when startStatus is starting", () => {
    const message = buildRemoteConnectMessage({
      ...remoteDefaults,
      startStatus: "starting",
    })

    expect(message).toContain("Health check — works from any device")
    expect(message).not.toContain("Smoke test:")
  })

  it("follows the start command with the sign-in steps when .env has no Sync token", () => {
    const message = buildRemoteConnectMessage({
      ...remoteDefaults,
      publicUrl: "https://vault.example.com",
      startStatus: "not-started",
      hasObsidianToken: false,
    })

    expect(message).toContain(
      `Start the server:\n  npx vault-cortex@latest start --dir '${remoteDefaults.targetDir}'\n` +
        "Until it's signed in to Obsidian Sync, it shows a sign-in page instead of\n" +
        "syncing. Open the page:\n" +
        "  https://vault.example.com\n" +
        "It asks for the auth token (MCP_AUTH_TOKEN in .env) and your Obsidian password,\n" +
        "and the server restarts itself when you finish.\n" +
        "Or sign in from this terminal:\n" +
        `  npx vault-cortex@latest get-sync-token --dir '${remoteDefaults.targetDir}'\n\n`,
    )
  })

  it("follows the setup-mode line with the sign-in steps whatever .env holds, and keeps the any-device health check", () => {
    const message = buildRemoteConnectMessage({
      ...remoteDefaults,
      publicUrl: "https://vault.example.com",
      startStatus: "setup",
      hasObsidianToken: true,
    })

    expect(message).toContain(
      "The server is running and waiting at its Obsidian Sync sign-in page.\n" +
        "Until it's signed in to Obsidian Sync, it shows a sign-in page instead of\n" +
        "syncing. Open the page:\n" +
        "  https://vault.example.com\n",
    )
    // The server is up, so the health check is one that works from anywhere,
    // not the smoke test for a server that may not be running.
    expect(message).toContain(
      "Health check — works from any device that can reach the URL:\n" +
        "  curl https://vault.example.com/healthz",
    )
    expect(message).not.toContain("Smoke test:")
  })

  it("drops the sign-in steps once the full server answers, even with no Sync token in .env", () => {
    const message = buildRemoteConnectMessage({
      ...remoteDefaults,
      publicUrl: "https://vault.example.com",
      startStatus: "running",
      hasObsidianToken: false,
    })

    // A container signed in through the page answers as the full server
    // although .env holds no token.
    expect(message).toContain("The server is running.\n\n")
    expect(message).not.toContain("sign-in page")
  })

  it("points at the lines above and the smoke test when the container keeps exiting", () => {
    const message = buildRemoteConnectMessage({
      ...remoteDefaults,
      startStatus: "restarting",
      hasObsidianToken: true,
    })

    expect(message).toContain("The container keeps exiting — the lines above say why.\n\n")
    expect(message).toContain("Smoke test:\n  curl https://vault.example.com/healthz")
    expect(message).not.toContain("npx vault-cortex@latest start")
  })

  it("drops the sign-in steps when the container keeps exiting, even with no Sync token in .env", () => {
    const message = buildRemoteConnectMessage({
      ...remoteDefaults,
      publicUrl: "https://vault.example.com",
      startStatus: "restarting",
      hasObsidianToken: false,
    })

    expect(message).toContain("The container keeps exiting — the lines above say why.\n\n")
    expect(message).not.toContain("sign-in page")
  })

  it("gives the token command in place of the sign-in page when PUBLIC_URL is http", () => {
    const message = buildRemoteConnectMessage({
      ...remoteDefaults,
      publicUrl: "http://localhost:8000",
      startStatus: "setup",
      hasObsidianToken: false,
    })

    expect(message).toContain(
      "syncing. Over http your Obsidian password would reach that page\n" +
        "unencrypted, so add a token instead:\n" +
        `  npx vault-cortex@latest get-sync-token --dir '${remoteDefaults.targetDir}'\n\n`,
    )
  })

  it("shows the start command when not started and obsidian token present", () => {
    const message = buildRemoteConnectMessage({
      ...remoteDefaults,
      startStatus: "not-started",
      hasObsidianToken: true,
    })

    // Bound to the start line specifically — the update-guidance block also
    // prints an npx command, so a bare command match could pass on that.
    expect(message).toContain(
      `Start the server:\n  npx vault-cortex@latest start --dir '${remoteDefaults.targetDir}'`,
    )
  })

  it("shows https guidance when publicUrl is https", () => {
    const message = buildRemoteConnectMessage({
      ...remoteDefaults,
      publicUrl: "https://vault.example.com",
    })

    expect(message).toContain("Reachable over https from any MCP client")
    expect(message).not.toContain("only accept https URLs")
  })

  it("shows http guidance when publicUrl is http", () => {
    const message = buildRemoteConnectMessage({
      ...remoteDefaults,
      publicUrl: "http://localhost:8000",
    })

    expect(message).toContain(
      "Over http, these steps work only on the machine the server runs on,\n" +
        "because MCP clients refuse to sign in over http from another computer.\n" +
        "To connect from one, use that machine's address and send the token as\n" +
        "a header:\n" +
        "https://github.com/aliasunder/vault-cortex/blob/main/deploy/remote/README.md#direct-access-testing-only\n" +
        "claude.ai and Claude Desktop only accept https URLs — set up HTTPS for\n" +
        "those clients (see the HTTPS section in the remote guide).\n",
    )
    expect(message).not.toContain("Reachable over https from any MCP client")
  })

  it("handles case-insensitive HTTPS scheme", () => {
    const message = buildRemoteConnectMessage({
      ...remoteDefaults,
      publicUrl: "HTTPS://vault.example.com",
    })

    expect(message).toContain("Reachable over https from any MCP client")
  })

  it.each(authTokenCases)("gives $label", ({ authToken, tokenLines }) => {
    const message = buildRemoteConnectMessage({ ...remoteDefaults, authToken })

    expect(message).toContain(
      `  URL:        https://vault.example.com/mcp\n${tokenLines}\n\nAdd the URL above`,
    )
  })

  it.each(signInStepCases)("$label", ({ authToken, signInStep }) => {
    const message = buildRemoteConnectMessage({ ...remoteDefaults, authToken })

    expect(message).toContain(
      `  1. claude mcp add --scope user --transport http vault-cortex https://vault.example.com/mcp\n${signInStep}  3. paste the auth token`,
    )
  })

  it("includes the image update command with the targetDir", () => {
    const message = buildRemoteConnectMessage(remoteDefaults)

    expect(message).toContain("Update to the latest release:")
    expect(message).toContain(`npx vault-cortex@latest upgrade --dir '${remoteDefaults.targetDir}'`)
  })

  it("tells a .env editor to restart with the targetDir", () => {
    const message = buildRemoteConnectMessage(remoteDefaults)

    expect(message).toContain(
      `then apply it (plain docker restart does not re-read .env):\n  npx vault-cortex@latest restart --dir '${remoteDefaults.targetDir}'`,
    )
  })

  it("includes the remote docs link", () => {
    const message = buildRemoteConnectMessage(remoteDefaults)

    expect(message).toContain("deploy/remote/README.md#https-access")
  })

  it("includes the OAuth connect walkthrough", () => {
    const message = buildRemoteConnectMessage(remoteDefaults)

    expect(message).toContain("claude mcp add")
    expect(message).toContain("  3. paste the auth token on the page and approve")
  })

  it("includes the curl guidance for non-OAuth clients", () => {
    const message = buildRemoteConnectMessage(remoteDefaults)

    expect(message).toContain('curl -H "Authorization: Bearer <token>"')
  })

  it("includes the smoke test command", () => {
    const message = buildRemoteConnectMessage(remoteDefaults)

    expect(message).toContain("Smoke test:")
    expect(message).toContain("curl https://vault.example.com/healthz")
    expect(message).not.toContain("works from any device")
  })

  it("rewords the health check as the any-device check once running", () => {
    const message = buildRemoteConnectMessage({
      ...remoteDefaults,
      startStatus: "running",
    })

    // Unlike local, the command survives a confirmed start: the CLI verified
    // localhost on the VPS, while the public URL exercises ingress — a
    // genuinely different check, so only the first-time framing goes.
    expect(message).toContain(
      "Health check — works from any device that can reach the URL:\n" +
        "  curl https://vault.example.com/healthz",
    )
    expect(message).not.toContain("Smoke test:")
  })
})

describe("buildDaemonUnavailableMessage", () => {
  const NOT_INSTALLED_LEAD =
    "No container runtime found — the server runs in Docker, so you need\n" +
    "Docker or a Docker-compatible runtime (OrbStack, Colima, Podman).\n"

  it("tells the user to start a stopped runtime and ends at the guidance without a start command", () => {
    expect(buildDaemonUnavailableMessage({ daemonStatus: "not-running", platform: "darwin" })).toBe(
      "Container runtime not running — start Docker Desktop, Colima,\n" +
        "OrbStack, or another Docker-compatible runtime.",
    )
  })

  it("ends a stopped runtime's guidance with the start command", () => {
    expect(
      buildDaemonUnavailableMessage({
        daemonStatus: "not-running",
        startCommand: "npx vault-cortex@latest start --dir '/srv/vault'",
        platform: "darwin",
      }),
    ).toBe(
      "Container runtime not running — start Docker Desktop, Colima,\n" +
        "OrbStack, or another Docker-compatible runtime, then run:\n" +
        "  npx vault-cortex@latest start --dir '/srv/vault'",
    )
  })

  it("gives the Docker Engine start command before the start command on Linux", () => {
    expect(
      buildDaemonUnavailableMessage({
        daemonStatus: "not-running",
        startCommand: "npx vault-cortex@latest start --dir '/srv/vault'",
        platform: "linux",
      }),
    ).toBe(
      "Container runtime not running — start Docker Desktop, Colima,\n" +
        "OrbStack, or another Docker-compatible runtime.\n" +
        "With Docker Engine on Linux: sudo systemctl start docker\n" +
        "Then run:\n" +
        "  npx vault-cortex@latest start --dir '/srv/vault'",
    )
  })

  it("ends a stopped runtime's guidance at the Docker Engine line on Linux without a start command", () => {
    expect(buildDaemonUnavailableMessage({ daemonStatus: "not-running", platform: "linux" })).toBe(
      "Container runtime not running — start Docker Desktop, Colima,\n" +
        "OrbStack, or another Docker-compatible runtime.\n" +
        "With Docker Engine on Linux: sudo systemctl start docker",
    )
  })

  it("gives a Linux user the docker group fix when the runtime refuses access", () => {
    expect(
      buildDaemonUnavailableMessage({
        daemonStatus: "permission-denied",
        startCommand: "npx vault-cortex@latest start --dir '/srv/vault'",
        platform: "linux",
      }),
    ).toBe(
      "The container runtime refused access to this user (permission denied).\n" +
        "With Docker Engine, add your user to the docker group, then log out and back in:\n" +
        "  sudo usermod -aG docker $USER\n" +
        "Details: https://docs.docker.com/engine/install/linux-postinstall/\n" +
        "Then start the server with:\n" +
        "  npx vault-cortex@latest start --dir '/srv/vault'",
    )
  })

  it("gives a Windows user the docker-users group fix when the runtime refuses access", () => {
    expect(
      buildDaemonUnavailableMessage({
        daemonStatus: "permission-denied",
        startCommand: "npx vault-cortex@latest start",
        platform: "win32",
      }),
    ).toBe(
      "The container runtime refused access to this user (permission denied).\n" +
        "With Docker Desktop, add your user to the docker-users group, then sign out and back in:\n" +
        "  net localgroup docker-users <your user name> /add\n" +
        "Details: https://docs.docker.com/desktop/setup/install/windows-install/\n" +
        "Then start the server with:\n" +
        "  npx vault-cortex@latest start",
    )
  })

  it("names no docker group on macOS when the runtime refuses access", () => {
    expect(
      buildDaemonUnavailableMessage({ daemonStatus: "permission-denied", platform: "darwin" }),
    ).toBe(
      "The container runtime refused access to this user (permission denied).\n" +
        "Check that your user may use your container runtime.\n" +
        "Install Docker Desktop: https://docs.docker.com/get-docker/",
    )
  })

  it.each([
    {
      label: "macOS at the Docker Desktop docs",
      platform: "darwin" as const,
      installLine: "Install Docker Desktop: https://docs.docker.com/get-docker/",
    },
    {
      label: "Linux at the Docker Engine install docs",
      platform: "linux" as const,
      installLine: "Install Docker Engine: https://docs.docker.com/engine/install/",
    },
    {
      label: "Windows at the Docker Desktop docs",
      platform: "win32" as const,
      installLine: "Install Docker Desktop: https://docs.docker.com/get-docker/",
    },
  ])("points $label when no runtime is installed", ({ platform, installLine }) => {
    expect(buildDaemonUnavailableMessage({ daemonStatus: "not-installed", platform })).toBe(
      `${NOT_INSTALLED_LEAD}${installLine}`,
    )
  })

  it("ends the install guidance with the start command", () => {
    expect(
      buildDaemonUnavailableMessage({
        daemonStatus: "not-installed",
        startCommand: "npx vault-cortex@latest start --dir '/srv/vault'",
        platform: "linux",
      }),
    ).toBe(
      `${NOT_INSTALLED_LEAD}Install Docker Engine: https://docs.docker.com/engine/install/\n` +
        "Then start the server with:\n" +
        "  npx vault-cortex@latest start --dir '/srv/vault'",
    )
  })
})

describe("mcpUrlFor", () => {
  it("appends /mcp to a remote PUBLIC_URL", () => {
    expect(mcpUrlFor({ mode: "remote", publicUrl: "https://vault.example.com" })).toBe(
      "https://vault.example.com/mcp",
    )
  })

  it("uses a local PUBLIC_URL's origin, dropping a stray path", () => {
    expect(mcpUrlFor({ mode: "local", publicUrl: "http://localhost:8001/extra" })).toBe(
      "http://localhost:8001/mcp",
    )
  })
})

describe("buildServerAddressMessage", () => {
  it("names the MCP address, where the auth token is and the command that copies it", () => {
    expect(
      buildServerAddressMessage({
        mode: "local",
        publicUrl: "http://localhost:8000",
        targetDir: "/srv/vault-cortex",
        tokenCopied: false,
      }),
    ).toBe(
      "MCP address: http://localhost:8000/mcp\n" +
        "Auth token:  MCP_AUTH_TOKEN in /srv/vault-cortex/.env\n" +
        "Copy it:     npx vault-cortex@latest copy-auth-token --dir '/srv/vault-cortex'",
    )
  })

  it("leaves the copy command out for a remote install, which normally has no clipboard", () => {
    expect(
      buildServerAddressMessage({
        mode: "remote",
        publicUrl: "https://vault.example.com",
        targetDir: "/srv/vault-cortex",
        tokenCopied: false,
      }),
    ).toBe(
      "MCP address: https://vault.example.com/mcp\n" +
        "Auth token:  MCP_AUTH_TOKEN in /srv/vault-cortex/.env",
    )
  })

  it("names only the MCP address after a copy, because the notice gives the copy command", () => {
    expect(
      buildServerAddressMessage({
        mode: "local",
        publicUrl: "http://localhost:8000",
        targetDir: "/srv/vault-cortex",
        tokenCopied: true,
      }),
    ).toBe("MCP address: http://localhost:8000/mcp")
  })
})

describe("buildSetupModeMessage", () => {
  it("offers the sign-in page, which needs no command after it, and the terminal route over https", () => {
    expect(
      buildSetupModeMessage({ publicUrl: "https://vault.example.com", targetDir: "/srv/vc" }),
    ).toBe(
      "The server is waiting at its Obsidian Sync sign-in page, so no vault tools\n" +
        "work yet.\n" +
        "Until it's signed in to Obsidian Sync, it shows a sign-in page instead of\n" +
        "syncing. Open the page:\n" +
        "  https://vault.example.com\n" +
        "It asks for the auth token (MCP_AUTH_TOKEN in .env) and your Obsidian password,\n" +
        "and the server restarts itself when you finish.\n" +
        "Or sign in from this terminal:\n" +
        "  npx vault-cortex@latest get-sync-token --dir '/srv/vc'",
    )
  })

  it("offers only the terminal route over http", () => {
    expect(
      buildSetupModeMessage({ publicUrl: "http://203.0.113.5:8000", targetDir: "/srv/vc" }),
    ).toBe(
      "The server is waiting at its Obsidian Sync sign-in page, so no vault tools\n" +
        "work yet.\n" +
        "Until it's signed in to Obsidian Sync, it shows a sign-in page instead of\n" +
        "syncing. Over http your Obsidian password would reach that page\n" +
        "unencrypted, so add a token instead:\n" +
        "  npx vault-cortex@latest get-sync-token --dir '/srv/vc'",
    )
  })
})
