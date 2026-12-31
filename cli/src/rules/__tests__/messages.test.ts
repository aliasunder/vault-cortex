import { execFileSync } from "node:child_process"
import { readFileSync } from "node:fs"
import { describe, expect, it } from "vitest"

import {
  COMPOSE_MANAGEMENT_LEAD,
  LOCAL_GUIDE_LINE,
  REMOTE_GUIDE_LINE,
} from "../../__tests__/command-stubs.js"
import {
  buildLoopbackMemberNote,
  describeComposeFormRefusal,
  describeComposeMemberAlreadyListed,
  describeComposeMemberRemoval,
} from "../member-messages.js"
import {
  buildConnectMessage,
  buildDaemonUnavailableMessage,
  buildInUseNameQuestion,
  buildServerAddressMessage,
  buildSetupModeMessage,
  buildCreateOnlyAdvice,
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

  /** init's ending over http, which links a guide's section in both modes. */
  const httpConnectMessage = (mode: "local" | "remote"): string => {
    return buildConnectMessage({
      mode,
      targetDir: "/srv/vault-cortex",
      instanceName: "vault-cortex",
      publicUrl: "http://localhost:8000",
      startStatus: "running",
      hasObsidianToken: true,
      authToken: { kind: "shown", authToken: "abc123deadbeef" },
    })
  }

  /** The member messages that link a guide: the Compose refusals and the loopback note. */
  const memberGuideMessages = (mode: "local" | "remote"): ReadonlyArray<string> => {
    const targetDir = "/srv/vault-cortex"
    return [
      describeComposeMemberAlreadyListed({
        shownName: "alex",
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
      buildLoopbackMemberNote({ mcpUrl: "http://localhost:8000/mcp", mode }),
    ]
  }

  const memberAnchors = [
    "restart",
    "restart",
    "sharing-a-vault-with-several-people",
    "sharing-a-vault-with-several-people",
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
        buildCreateOnlyAdvice("local"),
        httpConnectMessage("local"),
        ...memberGuideMessages("local"),
        ...managerGuideMessages("local"),
      ],
      expectedAnchors: [
        "updating",
        "upload-links",
        "create-only-mode",
        "connect-your-mcp-client",
        ...memberAnchors,
        ...managerAnchors,
      ],
    },
    {
      mode: "remote" as const,
      messages: [
        describeComposeManagement(["remote"]),
        buildUploadLinksAdvice("remote"),
        buildCreateOnlyAdvice("remote"),
        httpConnectMessage("remote"),
        ...memberGuideMessages("remote"),
        ...managerGuideMessages("remote"),
      ],
      expectedAnchors: [
        "updating",
        "upload-links",
        "create-only-mode",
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

describe("buildConnectMessage", () => {
  const localRunning = {
    mode: "local" as const,
    targetDir: "/home/user/vault-cortex",
    instanceName: "vault-cortex",
    publicUrl: "http://localhost:8000",
    startStatus: "running" as const,
    hasObsidianToken: false,
    authToken: { kind: "shown" as const, authToken: "abc123deadbeef" },
  }
  const remoteRunning = {
    ...localRunning,
    mode: "remote" as const,
    targetDir: "/srv/vault-cortex",
    publicUrl: "https://vault.example.com",
    hasObsidianToken: true,
  }

  /** The message from its second paragraph on, for tests about its first lines. */
  const withoutStartLines = (message: string): string => {
    return message.slice(message.indexOf("\n\n"))
  }

  it("shows a person the address, the token and Claude Code's commands on a local install", () => {
    expect(buildConnectMessage(localRunning)).toBe(`The server is running.

For Claude Desktop, claude.ai or a phone, follow the guide:
  https://github.com/aliasunder/vault-cortex/blob/main/deploy/local/README.md#connect-your-mcp-client

For any other app:
  1. Add this address in the app's MCP settings:
       http://localhost:8000/mcp
  2. Sign in from the app, with a button such as "Connect" or "Log in".
     A page opens in your browser. Paste your auth token there:
       abc123deadbeef

With Claude Code, do step 1 with:
  claude mcp add --scope user --transport http vault-cortex http://localhost:8000/mcp
Then open the page with:
  claude mcp login vault-cortex

Every app uses this token, like a password. To see it again, with the address:
  npx vault-cortex@latest get-auth-token --dir '/home/user/vault-cortex'

To change settings:
  npx vault-cortex@latest configure --dir '/home/user/vault-cortex'`)
  })

  it("says where a hidden token is saved and why, and how a person sees it", () => {
    const message = buildConnectMessage({
      ...localRunning,
      authToken: { kind: "hidden", reason: { kind: "agent", variable: "CLAUDECODE" } },
    })

    expect(message).toBe(`The server is running.

For Claude Desktop, claude.ai or a phone, follow the guide:
  https://github.com/aliasunder/vault-cortex/blob/main/deploy/local/README.md#connect-your-mcp-client

For any other app:
  1. Add this address in the app's MCP settings:
       http://localhost:8000/mcp
  2. Sign in from the app, with a button such as "Connect" or "Log in".
     A page opens in your browser. It asks for the auth token.

With Claude Code, do step 1 with:
  claude mcp add --scope user --transport http vault-cortex http://localhost:8000/mcp
Then open the page with:
  claude mcp login vault-cortex

The auth token is saved in /home/user/vault-cortex/.env. It isn't shown here, because an AI agent ran this command (CLAUDECODE is set). Opening that file would put it in the agent's chat.
A person can see it with this command, in a terminal window on the computer where the server runs:
  npx vault-cortex@latest get-auth-token --dir '/home/user/vault-cortex'
To copy it without showing it, add --copy.

To change settings:
  npx vault-cortex@latest configure --dir '/home/user/vault-cortex'`)
  })

  it("fits every app over https, and gives a page that checks a remote install's address", () => {
    expect(buildConnectMessage(remoteRunning)).toBe(`The server is running.

Connect an app:
  1. Add this address in the app's connector or MCP settings:
       https://vault.example.com/mcp
  2. Sign in from the app, with a button such as "Connect" or "Log in".
     A page opens in your browser. Paste your auth token there:
       abc123deadbeef

With Claude Code, on your own computer, do step 1 with:
  claude mcp add --scope user --transport http vault-cortex https://vault.example.com/mcp
Then open the page with:
  claude mcp login vault-cortex

To check that other devices can reach the server, open this page on one of them. It says "ok":true:
  https://vault.example.com/healthz

Every app uses this token, like a password. To see it again, with the address:
  npx vault-cortex@latest get-auth-token --dir '/srv/vault-cortex'

To change settings:
  npx vault-cortex@latest configure --dir '/srv/vault-cortex'`)
  })

  it("fits every app on a local install behind an https address, and drops a path from it", () => {
    const message = buildConnectMessage({
      ...localRunning,
      publicUrl: "https://vault.home.example/notes",
    })

    expect(message).toBe(`The server is running.

Connect an app:
  1. Add this address in the app's connector or MCP settings:
       https://vault.home.example/mcp
  2. Sign in from the app, with a button such as "Connect" or "Log in".
     A page opens in your browser. Paste your auth token there:
       abc123deadbeef

With Claude Code, do step 1 with:
  claude mcp add --scope user --transport http vault-cortex https://vault.home.example/mcp
Then open the page with:
  claude mcp login vault-cortex

Every app uses this token, like a password. To see it again, with the address:
  npx vault-cortex@latest get-auth-token --dir '/home/user/vault-cortex'

To change settings:
  npx vault-cortex@latest configure --dir '/home/user/vault-cortex'`)
  })

  it("sends apps on other computers to the HTTPS section on a remote install over http", () => {
    const message = buildConnectMessage({ ...remoteRunning, publicUrl: "http://localhost:8000" })

    expect(message).toBe(`The server is running.

Apps on other computers can't sign in over http. Set up HTTPS first:
  https://github.com/aliasunder/vault-cortex/blob/main/deploy/remote/README.md#https-access

For an app on this computer:
  1. Add this address in the app's MCP settings:
       http://localhost:8000/mcp
  2. Sign in from the app, with a button such as "Connect" or "Log in".
     A page opens in your browser. Paste your auth token there:
       abc123deadbeef

With Claude Code, do step 1 with:
  claude mcp add --scope user --transport http vault-cortex http://localhost:8000/mcp
Then open the page with:
  claude mcp login vault-cortex

Every app uses this token, like a password. To see it again, with the address:
  npx vault-cortex@latest get-auth-token --dir '/srv/vault-cortex'

To change settings:
  npx vault-cortex@latest configure --dir '/srv/vault-cortex'`)
  })

  it.each([
    { label: "the app's steps", startStatus: "running" as const },
    { label: "the Obsidian sign-in", startStatus: "setup" as const },
  ])("reads an upper-case HTTPS scheme as https in $label", ({ startStatus }) => {
    const httpsInstall = { ...remoteRunning, startStatus }
    const message = buildConnectMessage({
      ...httpsInstall,
      publicUrl: "HTTPS://vault.example.com",
    })

    expect(message.replaceAll("HTTPS://", "https://")).toBe(buildConnectMessage(httpsInstall))
  })

  it("names a second install's connector and logs after its instance", () => {
    const message = buildConnectMessage({
      ...localRunning,
      instanceName: "work",
      publicUrl: "http://localhost:8001",
      startStatus: "starting",
    })
    const expectedMessage = buildConnectMessage(localRunning)
      .replace(
        "The server is running.",
        "The server is starting in the background — check progress:\n  docker logs work",
      )
      .replaceAll("localhost:8000", "localhost:8001")
      .replace("--transport http vault-cortex", "--transport http work")
      .replace("claude mcp login vault-cortex", "claude mcp login work")

    expect(message).toBe(expectedMessage)
  })

  const signInSteps =
    "Until it's signed in to Obsidian Sync, it shows a sign-in page instead of\n" +
    "syncing. Open the page:\n" +
    "  https://vault.example.com\n" +
    "It asks for the auth token (see below) and your Obsidian password,\n" +
    "and the server restarts itself when you finish.\n" +
    "Or sign in from this terminal:\n" +
    "  npx vault-cortex@latest get-sync-token --dir '/srv/vault-cortex'"
  const startCommand =
    "Start the server:\n  npx vault-cortex@latest start --dir '/srv/vault-cortex'"

  it.each([
    {
      label: "the start command when the server was not started",
      status: { startStatus: "not-started" as const, hasObsidianToken: true },
      expectedStartLines: startCommand,
    },
    {
      label: "the start command and the Obsidian sign-in when .env has no Sync token",
      status: { startStatus: "not-started" as const, hasObsidianToken: false },
      expectedStartLines: `${startCommand}\n${signInSteps}`,
    },
    {
      label: "the Obsidian sign-in for a server that waits for it, whatever .env holds",
      status: { startStatus: "setup" as const, hasObsidianToken: true },
      expectedStartLines: `The server is running and waiting at its Obsidian Sync sign-in page.\n${signInSteps}`,
    },
    {
      label: "no sign-in once the full server answers, even with no Sync token in .env",
      status: { startStatus: "running" as const, hasObsidianToken: false },
      expectedStartLines: "The server is running.",
    },
    {
      label: "the logs command and the Obsidian sign-in when the wait ran out with no Sync token",
      status: { startStatus: "starting" as const, hasObsidianToken: false },
      expectedStartLines: `The server is starting in the background — check progress:\n  docker logs vault-cortex\n${signInSteps}`,
    },
    {
      label: "the lines above and no sign-in when the container keeps exiting",
      status: { startStatus: "restarting" as const, hasObsidianToken: false },
      expectedStartLines: "The container keeps exiting — the lines above say why.",
    },
    {
      label: "the lines above when start would refuse the install too",
      status: { startStatus: "refused" as const, hasObsidianToken: true },
      expectedStartLines: "The server was not started — the lines above say how to go on.",
    },
  ])("opens a remote install's message with $label", ({ status, expectedStartLines }) => {
    const message = buildConnectMessage({ ...remoteRunning, ...status })

    expect(message).toBe(
      `${expectedStartLines}${withoutStartLines(buildConnectMessage(remoteRunning))}`,
    )
  })

  it("gives the token command in place of the sign-in page when PUBLIC_URL is http", () => {
    const httpInstall = { ...remoteRunning, publicUrl: "http://localhost:8000" }

    expect(buildConnectMessage({ ...httpInstall, startStatus: "setup" })).toBe(
      "The server is running and waiting at its Obsidian Sync sign-in page.\n" +
        "Until it's signed in to Obsidian Sync, it shows a sign-in page instead of\n" +
        "syncing. Over http your Obsidian password would reach that page\n" +
        "unencrypted, so add a token instead:\n" +
        "  npx vault-cortex@latest get-sync-token --dir '/srv/vault-cortex'" +
        withoutStartLines(buildConnectMessage(httpInstall)),
    )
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
  it("gives the address and the command that shows the auth token", () => {
    expect(
      buildServerAddressMessage({
        mode: "local",
        publicUrl: "http://localhost:8000",
        targetDir: "/srv/vault-cortex",
      }),
    ).toBe(
      "Address: http://localhost:8000/mcp\n" +
        "To see the auth token:\n" +
        "  npx vault-cortex@latest get-auth-token --dir '/srv/vault-cortex'",
    )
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
        "It asks for the auth token (see below) and your Obsidian password,\n" +
        "and the server restarts itself when you finish.\n" +
        "Or sign in from this terminal:\n" +
        "  npx vault-cortex@latest get-sync-token --dir '/srv/vc'\n" +
        "To see the auth token:\n" +
        "  npx vault-cortex@latest get-auth-token --dir '/srv/vc'",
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
        "  npx vault-cortex@latest get-sync-token --dir '/srv/vc'\n" +
        "To see the auth token:\n" +
        "  npx vault-cortex@latest get-auth-token --dir '/srv/vc'",
    )
  })
})
