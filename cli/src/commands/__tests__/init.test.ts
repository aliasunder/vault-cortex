import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { describe, expect, it, onTestFinished, vi } from "vitest"

import { runInit, type InitFlags } from "../init.js"
import type { Clipboard } from "../../adapters/clipboard.js"
import {
  type DockerRunner,
  type InstallContainer,
  type InstallFolder,
} from "../../adapters/docker.js"
import { parseEnvValues, readEnvInstanceName } from "../../rules/env-values.js"

import {
  allOutput,
  authTokenTexts,
  COMPOSE_MANAGEMENT_LEAD,
  cliContainer,
  createRecordingClipboard,
  createRecordingDocker,
  mountedVaultPath,
  createScriptedPrompts,
  dockerDaemonOnly,
  dockerDown,
  dockerNotInstalled,
  dockerReadyEmptyHost,
  failingClipboard,
  fetchNever,
  fetchOk,
  jsonResponse,
  LOCAL_GUIDE_LINE,
  NO_RUNTIME_GUIDANCE,
  noClipboard,
  notRunningGuidance,
  OTHER_FOLDER_HINT_TEXT,
  runOnFakeTimers,
  showNeedsTerminal,
  showAuthTokenQuestion,
  terminalWithClipboard,
  terminalWithoutClipboard,
  type ScriptedAnswer,
} from "../../__tests__/command-stubs.js"

// The port check listens on the host; these tests treat every port as free.
vi.mock("../../adapters/host-port.js", () => ({ hostPort: { isInUse: vi.fn(async () => false) } }))

// Creates a temp folder and registers its removal at creation time, so the
// suite self-cleans even when an assertion throws mid-test.
const makeTempDir = (prefix: string): string => {
  const tempDir = mkdtempSync(join(tmpdir(), prefix))
  onTestFinished(() => {
    rmSync(tempDir, { recursive: true, force: true })
  })
  return tempDir
}

const makeVault = (): string => {
  const vaultDir = makeTempDir("vault-cli-vault-")
  mkdirSync(join(vaultDir, ".obsidian"))
  return vaultDir
}

const makeTargetDir = (): string => join(makeTempDir("vault-cli-target-"), "out")

const readEnvLines = (targetDir: string): string[] => {
  return readFileSync(join(targetDir, ".env"), "utf8").split("\n")
}

/** Every uncommented line that sets the var, so a duplicate fails the assertion too. */
const readActiveLines = (targetDir: string, name: string): string[] => {
  return readEnvLines(targetDir).filter((line) => line.startsWith(`${name}=`))
}

const readRequestToken = (init: RequestInit | undefined): unknown => {
  const body: unknown = JSON.parse(String(init?.body))
  return typeof body === "object" && body !== null && "token" in body ? body.token : undefined
}

/**
 * Obsidian's API for an account holding one unencrypted vault, MyVault: sign-in
 * returns `token` and the listing returns the vault. Every other URL (the
 * health checks) goes to `respondOther`. Records each URL and the token each
 * listing request carried.
 */
const createObsidianAccountFetch = (
  token: string,
  respondOther: (url: string) => Promise<Response> = async () =>
    new Response(null, { status: 200 }),
): { fetchFn: typeof fetch; fetchedUrls: string[]; listingTokens: unknown[] } => {
  const fetchedUrls: string[] = []
  const listingTokens: unknown[] = []
  const fetchFn: typeof fetch = async (input, init) => {
    const url = String(input)
    fetchedUrls.push(url)

    if (url === "https://api.obsidian.md/user/signin") return jsonResponse({ token })
    if (url !== "https://api.obsidian.md/vault/list") return respondOther(url)
    listingTokens.push(readRequestToken(init))
    // A listing marks an unencrypted vault with a non-empty password field.
    return jsonResponse({
      vaults: [{ id: "vault-1", name: "MyVault", password: "server-held" }],
      shared: [],
    })
  }
  return { fetchFn, fetchedUrls, listingTokens }
}

describe("runInit flag validation", () => {
  const invalidFlagScenarios = [
    {
      name: "--yes without --vault-path exits 1",
      flags: { yes: true },
      expectedError: "--yes requires --vault-path.",
    },
    {
      name: "--yes with --mode remote exits 1 (remote needs interactive prompts)",
      flags: { yes: true, mode: "remote", vaultPath: "/tmp" },
      expectedError:
        "--yes only supports local mode — remote setup needs interactive token prompts.",
    },
    {
      name: "an unknown --mode exits 1",
      flags: { mode: "cloud" },
      expectedError: 'Unknown mode "cloud" — expected "local" or "remote".',
    },
  ]

  it.each(invalidFlagScenarios)("$name", async ({ flags, expectedError }) => {
    const scripted = createScriptedPrompts([])

    const exitCode = await runInit(flags, {
      prompts: scripted.prompts,
      ...terminalWithoutClipboard,
      docker: dockerDown,
      fetchFn: fetchNever,
    })

    expect(exitCode).toBe(1)
    expect(scripted.errors).toEqual([expectedError])
  })
})

describe("runInit --yes (non-interactive local)", () => {
  it("scaffolds .env without any prompts", async () => {
    const vaultDir = makeVault()
    const targetDir = makeTargetDir()
    const scripted = createScriptedPrompts([])

    const exitCode = await runInit(
      { yes: true, vaultPath: vaultDir, dir: targetDir },
      {
        prompts: scripted.prompts,
        ...terminalWithoutClipboard,
        docker: dockerDown,
        fetchFn: fetchNever,
      },
    )

    expect(exitCode).toBe(0)
    expect(scripted.asked).toEqual([])
    expect(existsSync(join(targetDir, "docker-compose.yml"))).toBe(false)
    const envContent = readFileSync(join(targetDir, ".env"), "utf8")
    expect(envContent).toMatch(/^MCP_AUTH_TOKEN=[0-9a-f]{64}$/m)
    expect(readActiveLines(targetDir, "VAULT_PATH")).toEqual([`VAULT_PATH=${vaultDir}`])
    expect(scripted.prints[0]).toContain(
      "Adjust optional settings (memory layer and folder, daily notes\nfolder and format, file tools, upload links, read-only mode, semantic\nsearch, port, timezone):",
    )
  })

  it("exits 1 when --vault-path does not exist", async () => {
    const scripted = createScriptedPrompts([])

    const exitCode = await runInit(
      {
        yes: true,
        vaultPath: join(tmpdir(), "vault-cli-no-such-vault"),
        dir: makeTargetDir(),
      },
      {
        prompts: scripted.prompts,
        ...terminalWithoutClipboard,
        docker: dockerDown,
        fetchFn: fetchNever,
      },
    )

    expect(exitCode).toBe(1)
    expect(scripted.errors).toEqual([
      `Path does not exist: ${join(tmpdir(), "vault-cli-no-such-vault")}.`,
    ])
  })

  it("exits 1 on a differing existing .env and leaves it untouched", async () => {
    const vaultDir = makeVault()
    const targetDir = makeTargetDir()
    mkdirSync(targetDir, { recursive: true })
    writeFileSync(join(targetDir, ".env"), "MCP_AUTH_TOKEN=existing\n")
    const scripted = createScriptedPrompts([])

    const exitCode = await runInit(
      { yes: true, vaultPath: vaultDir, dir: targetDir },
      {
        prompts: scripted.prompts,
        ...terminalWithoutClipboard,
        docker: dockerDown,
        fetchFn: fetchNever,
      },
    )

    expect(exitCode).toBe(1)
    expect(readFileSync(join(targetDir, ".env"), "utf8")).toBe("MCP_AUTH_TOKEN=existing\n")
    expect(scripted.errors).toEqual([
      "The existing .env differs — refusing to overwrite in --yes mode.",
    ])
  })
})

describe("runInit .env write report", () => {
  it("reports a new .env as created", async () => {
    const vaultDir = makeVault()
    const targetDir = makeTargetDir()
    const scripted = createScriptedPrompts([])

    const exitCode = await runInit(
      { yes: true, vaultPath: vaultDir, dir: targetDir },
      {
        prompts: scripted.prompts,
        ...terminalWithoutClipboard,
        docker: dockerDown,
        fetchFn: fetchNever,
      },
    )

    expect(exitCode).toBe(0)
    expect(scripted.logs).toEqual([
      `${targetDir}/.env — created`,
      "Generated MCP auth token (saved to .env).",
      authTokenTexts(targetDir).notStarted,
    ])
  })

  it("reports a differing .env that --yes keeps as not written", async () => {
    const vaultDir = makeVault()
    const targetDir = makeTargetDir()
    mkdirSync(targetDir, { recursive: true })
    writeFileSync(join(targetDir, ".env"), "MCP_AUTH_TOKEN=existing\n")
    const scripted = createScriptedPrompts([])

    const exitCode = await runInit(
      { yes: true, vaultPath: vaultDir, dir: targetDir },
      {
        prompts: scripted.prompts,
        ...terminalWithoutClipboard,
        docker: dockerDown,
        fetchFn: fetchNever,
      },
    )

    expect(exitCode).toBe(1)
    expect(scripted.logs).toEqual([
      `${targetDir}/.env — kept existing file (new content NOT written)`,
    ])
  })

  it("reports a differing .env the user agrees to replace as overwritten", async () => {
    const vaultDir = makeVault()
    const targetDir = makeTargetDir()
    mkdirSync(targetDir, { recursive: true })
    writeFileSync(join(targetDir, ".env"), "MCP_AUTH_TOKEN=existing\n")
    const scripted = createScriptedPrompts([
      "local",
      vaultDir,
      targetDir,
      true, // existing deployment found — re-run setup anyway
      [], // no optional settings
      true, // .env differs — overwrite it
    ])

    const exitCode = await runInit(
      {},
      {
        prompts: scripted.prompts,
        ...terminalWithoutClipboard,
        docker: dockerDown,
        fetchFn: fetchNever,
      },
    )

    expect(exitCode).toBe(0)
    expect(scripted.logs).toEqual([
      `Found an existing deployment in ${targetDir}.`,
      `${targetDir}/.env — overwritten`,
      "Generated MCP auth token (saved to .env).",
      authTokenTexts(targetDir).notStarted,
    ])
  })
})

describe("runInit pasted vault paths", () => {
  // A vault whose folder name holds a space, as every iCloud vault path does.
  const makeVaultWithSpace = (): string => {
    const vaultDir = join(makeTempDir("vault-cli-vault-"), "My Vault")
    mkdirSync(join(vaultDir, ".obsidian"), { recursive: true })
    return vaultDir
  }

  it("stores the plain path for a backslash-escaped answer at the prompt", async () => {
    const vaultDir = makeVaultWithSpace()
    const targetDir = makeTargetDir()
    const scripted = createScriptedPrompts([
      "local",
      vaultDir.replaceAll(" ", "\\ "),
      targetDir,
      [], // no optional settings
    ])

    const exitCode = await runInit(
      {},
      {
        prompts: scripted.prompts,
        ...terminalWithoutClipboard,
        docker: dockerDown,
        fetchFn: fetchNever,
        platform: "linux",
      },
    )

    expect(exitCode).toBe(0)
    expect(scripted.errors).toEqual([])
    expect(readActiveLines(targetDir, "VAULT_PATH")).toEqual([`VAULT_PATH=${vaultDir}`])
  })

  it.each([
    {
      label: "a Windows path on Windows",
      platform: "win32" as const,
      placeholder: "C:\\Users\\you\\Documents\\MyVault",
    },
    {
      label: "a POSIX path elsewhere",
      platform: "linux" as const,
      placeholder: "/Users/you/Documents/MyVault",
    },
  ])("shows $label as the vault prompt's placeholder", async ({ platform, placeholder }) => {
    const scripted = createScriptedPrompts([
      "local",
      makeVault(),
      makeTargetDir(),
      [], // no optional settings
    ])

    const exitCode = await runInit(
      {},
      {
        prompts: scripted.prompts,
        ...terminalWithoutClipboard,
        docker: dockerDown,
        fetchFn: fetchNever,
        platform,
      },
    )

    expect(exitCode).toBe(0)
    expect(scripted.textCalls[0]).toEqual({
      message: "Path to your Obsidian vault:",
      defaultValue: undefined,
      placeholder,
    })
  })

  it("stores the plain path for a quoted --vault-path", async () => {
    const vaultDir = makeVaultWithSpace()
    const targetDir = makeTargetDir()
    const scripted = createScriptedPrompts([])

    const exitCode = await runInit(
      { yes: true, vaultPath: `"${vaultDir}"`, dir: targetDir },
      {
        prompts: scripted.prompts,
        ...terminalWithoutClipboard,
        docker: dockerDown,
        fetchFn: fetchNever,
        platform: "win32",
      },
    )

    expect(exitCode).toBe(0)
    expect(readActiveLines(targetDir, "VAULT_PATH")).toEqual([`VAULT_PATH=${vaultDir}`])
  })

  it("keeps backslashes on Windows at the prompt and at its re-prompt", async () => {
    const vaultDir = makeVaultWithSpace()
    const targetDir = makeTargetDir()
    const draggedPath = vaultDir.replaceAll(" ", "\\ ")
    const scripted = createScriptedPrompts([
      "local",
      draggedPath,
      draggedPath,
      vaultDir,
      targetDir,
      [], // no optional settings
    ])

    const exitCode = await runInit(
      {},
      {
        prompts: scripted.prompts,
        ...terminalWithoutClipboard,
        docker: dockerDown,
        fetchFn: fetchNever,
        platform: "win32",
      },
    )

    expect(exitCode).toBe(0)
    expect(scripted.errors).toEqual([
      `Path does not exist: ${draggedPath}.`,
      `Path does not exist: ${draggedPath}.`,
    ])
  })

  it("keeps backslashes on Windows in --vault-path", async () => {
    const draggedPath = makeVaultWithSpace().replaceAll(" ", "\\ ")
    const scripted = createScriptedPrompts([])

    const exitCode = await runInit(
      { yes: true, vaultPath: draggedPath, dir: makeTargetDir() },
      {
        prompts: scripted.prompts,
        ...terminalWithoutClipboard,
        docker: dockerDown,
        fetchFn: fetchNever,
        platform: "win32",
      },
    )

    expect(exitCode).toBe(1)
    expect(scripted.errors).toEqual([`Path does not exist: ${draggedPath}.`])
  })
})

describe("runInit WINDOWS_MODE", () => {
  const WINDOWS_MODE_LOG =
    "Wrote WINDOWS_MODE=true to .env, because init is running on Windows: a vault on a C: drive needs it for file watching and moves through Docker Desktop."

  it("writes WINDOWS_MODE=true on Windows and says so", async () => {
    const targetDir = makeTargetDir()
    const scripted = createScriptedPrompts([])

    const exitCode = await runInit(
      { yes: true, vaultPath: makeVault(), dir: targetDir },
      {
        prompts: scripted.prompts,
        ...terminalWithoutClipboard,
        docker: dockerDown,
        fetchFn: fetchNever,
        platform: "win32",
      },
    )

    expect(exitCode).toBe(0)
    expect(readActiveLines(targetDir, "WINDOWS_MODE")).toEqual(["WINDOWS_MODE=true"])
    expect(scripted.logs).toEqual([
      `${targetDir}/.env — created`,
      "Generated MCP auth token (saved to .env).",
      WINDOWS_MODE_LOG,
      authTokenTexts(targetDir).notStarted,
    ])
  })

  it("writes WINDOWS_MODE=false off Windows and says nothing about it", async () => {
    const targetDir = makeTargetDir()
    const scripted = createScriptedPrompts([])

    const exitCode = await runInit(
      { yes: true, vaultPath: makeVault(), dir: targetDir },
      {
        prompts: scripted.prompts,
        ...terminalWithoutClipboard,
        docker: dockerDown,
        fetchFn: fetchNever,
        platform: "linux",
      },
    )

    expect(exitCode).toBe(0)
    expect(readActiveLines(targetDir, "WINDOWS_MODE")).toEqual(["WINDOWS_MODE=false"])
    expect(scripted.logs).toEqual([
      `${targetDir}/.env — created`,
      "Generated MCP auth token (saved to .env).",
      authTokenTexts(targetDir).notStarted,
    ])
  })

  it("says nothing about WINDOWS_MODE on Windows when the existing .env is kept", async () => {
    const vaultDir = makeVault()
    const targetDir = makeTargetDir()
    mkdirSync(targetDir, { recursive: true })
    const existingEnv = `MCP_AUTH_TOKEN=existing\nVAULT_PATH=${vaultDir}\nPUBLIC_URL=http://localhost:8000\n`
    writeFileSync(join(targetDir, ".env"), existingEnv)
    const scripted = createScriptedPrompts([
      "local",
      vaultDir,
      targetDir,
      true, // existing deployment found — re-run setup anyway
      [], // no optional settings
      false, // .env differs — keep it
    ])

    const exitCode = await runInit(
      {},
      {
        prompts: scripted.prompts,
        ...terminalWithoutClipboard,
        docker: dockerDown,
        fetchFn: fetchNever,
        platform: "win32",
      },
    )

    expect(exitCode).toBe(0)
    expect(scripted.errors).toEqual([])
    expect(readFileSync(join(targetDir, ".env"), "utf8")).toBe(existingEnv)
    expect(scripted.logs).toEqual([
      `Found an existing deployment in ${targetDir}.`,
      `${targetDir}/.env — kept existing file (new content NOT written)`,
      authTokenTexts(targetDir).notStarted,
    ])
  })
})

describe("local connect message client routing", () => {
  it("routes Claude Code to claude mcp add and Claude Desktop to the mcp-remote bridge", async () => {
    const vaultDir = makeVault()
    const targetDir = makeTargetDir()
    const scripted = createScriptedPrompts([])

    const exitCode = await runInit(
      { yes: true, vaultPath: vaultDir, dir: targetDir },
      {
        prompts: scripted.prompts,
        ...terminalWithoutClipboard,
        docker: dockerDown,
        fetchFn: fetchNever,
      },
    )

    expect(exitCode).toBe(0)
    const connectMessage = scripted.prints[0]
    expect(connectMessage).toContain(
      "claude mcp add --scope user --transport http vault-cortex http://localhost:8000/mcp",
    )
    expect(connectMessage).toContain('"mcp-remote", "http://localhost:8000/mcp"')
    expect(connectMessage).toContain("only accepts https URLs")
    // Claude Desktop must not be grouped with the add-as-remote-server flow —
    // its connector dialog rejects http URLs.
    expect(connectMessage).not.toContain("OAuth clients (Claude Desktop")
  })
})

describe("what init does with the auth token when it starts no server", () => {
  const localAnswers = (vaultDir: string, targetDir: string) => [
    "local",
    vaultDir,
    targetDir,
    [], // no optional settings
  ]
  const remoteAnswers = [
    "https://vault.example.com",
    false, // don't generate the Sync token now
    "MyVault",
    false, // no encryption
    [], // no optional settings
  ]

  /** Runs init into a fresh folder and returns the token it saved, with everything it printed. */
  const initAndReadToken = async (params: {
    answers: ScriptedAnswer[]
    flags: InitFlags
    targetDir: string
    clipboard: Clipboard
    outputIsTerminal: boolean
  }) => {
    const { answers, flags, targetDir, clipboard, outputIsTerminal } = params
    const scripted = createScriptedPrompts(answers)
    const exitCode = await runInit(flags, {
      prompts: scripted.prompts,
      docker: dockerDown,
      fetchFn: fetchNever,
      clipboard,
      outputIsTerminal,
    })
    const token = /^MCP_AUTH_TOKEN=(.+)$/m.exec(readFileSync(join(targetDir, ".env"), "utf8"))?.[1]

    if (!token) throw new Error("init saved no token")
    const { prints, logs } = scripted
    return { exitCode, token, output: allOutput(scripted), prints, lastLog: logs.at(-1) }
  }

  it.each([
    { label: "a local install at a terminal", mode: "local", outputIsTerminal: true },
    { label: "a remote install at a terminal", mode: "remote", outputIsTerminal: true },
    { label: "a local install with redirected output", mode: "local", outputIsTerminal: false },
    { label: "a remote install with redirected output", mode: "remote", outputIsTerminal: false },
  ])("copies and shows nothing, and says how to start the server: $label", async (initCase) => {
    const { mode, outputIsTerminal } = initCase
    const targetDir = makeTargetDir()
    const { clipboard, copiedTexts } = createRecordingClipboard()

    const { exitCode, token, output, prints, lastLog } = await initAndReadToken({
      answers: mode === "local" ? localAnswers(makeVault(), targetDir) : remoteAnswers,
      flags: mode === "local" ? {} : { mode, dir: targetDir },
      targetDir,
      clipboard,
      outputIsTerminal,
    })

    expect(exitCode).toBe(0)
    expect(token).toMatch(/^[0-9a-f]{64}$/)
    expect(copiedTexts).toEqual([])
    expect(lastLog).toBe(authTokenTexts(targetDir).notStarted)
    expect(prints).toEqual([
      expect.stringContaining(
        `  Auth token: MCP_AUTH_TOKEN in ${targetDir}/.env\n\nAdd the URL above`,
      ),
    ])
    expect(output).not.toContain(token)
  })

  it.each([
    { label: "a local install", mode: "local" },
    { label: "a remote install", mode: "remote" },
  ])(
    "puts get-auth-token in Claude Code's steps only when a clipboard program is found: $label",
    async ({ mode }) => {
      /** Runs init with this clipboard, and returns the connect message with the folder it names. */
      const initWith = async (clipboard: Clipboard) => {
        const targetDir = makeTargetDir()
        const { prints } = await initAndReadToken({
          answers: mode === "local" ? localAnswers(makeVault(), targetDir) : remoteAnswers,
          flags: mode === "local" ? {} : { mode, dir: targetDir },
          targetDir,
          clipboard,
          outputIsTerminal: true,
        })
        return { targetDir, prints }
      }

      const found = await initWith(createRecordingClipboard().clipboard)
      const notFound = await initWith(noClipboard)

      expect(found.prints).toEqual([
        expect.stringContaining(
          `     npx -y vault-cortex@latest get-auth-token --dir '${found.targetDir}'\n     claude mcp login vault-cortex\n`,
        ),
      ])
      expect(notFound.prints).toEqual([
        expect.stringContaining("  2. claude mcp login vault-cortex\n"),
      ])
    },
  )

  it("shows no token at a terminal without a clipboard, where get-auth-token --show does", async () => {
    const targetDir = makeTargetDir()

    const { exitCode, token, output, lastLog } = await initAndReadToken({
      answers: localAnswers(makeVault(), targetDir),
      flags: {},
      targetDir,
      ...terminalWithoutClipboard,
    })

    expect(exitCode).toBe(0)
    expect(lastLog).toBe(authTokenTexts(targetDir).notStarted)
    expect(output).not.toContain(token)
  })

  it("shows no token with --yes at a terminal, which an agent can run", async () => {
    const targetDir = makeTargetDir()

    const { exitCode, token, output, lastLog } = await initAndReadToken({
      answers: [],
      flags: { yes: true, vaultPath: makeVault(), dir: targetDir },
      targetDir,
      ...terminalWithoutClipboard,
    })

    expect(exitCode).toBe(0)
    expect(lastLog).toBe(authTokenTexts(targetDir).notStarted)
    expect(output).not.toContain(token)
  })

  it.each([
    { label: "a local install", mode: "local", yes: false },
    { label: "a remote install", mode: "remote", yes: false },
    { label: "a local install with --yes", mode: "local", yes: true },
  ])("shows the saved token below the connect message with --show: $label", async (showCase) => {
    const { mode, yes } = showCase
    const targetDir = makeTargetDir()
    const vaultPath = makeVault()
    const { clipboard, copiedTexts } = createRecordingClipboard()
    const localQuestions: ScriptedAnswer[] = yes ? [] : [[]]

    const { exitCode, token, prints } = await initAndReadToken({
      answers: mode === "local" ? localQuestions : remoteAnswers,
      flags:
        mode === "local"
          ? { mode, vaultPath, dir: targetDir, yes, show: true }
          : { mode, dir: targetDir, show: true },
      targetDir,
      clipboard,
      outputIsTerminal: true,
    })

    expect(exitCode).toBe(0)
    expect(prints).toEqual([
      expect.stringContaining("Connect your MCP client:"),
      `Nothing copied. Your auth token:\n  ${token}`,
    ])
    expect(prints[0]).not.toContain(token)
    expect(copiedTexts).toEqual([])
  })

  it("refuses --show before it asks or writes anything when the output is redirected", async () => {
    const targetDir = makeTargetDir()
    const scripted = createScriptedPrompts()

    const exitCode = await runInit(
      { mode: "local", vaultPath: makeVault(), dir: targetDir, show: true },
      {
        prompts: scripted.prompts,
        docker: dockerDown,
        fetchFn: fetchNever,
        clipboard: noClipboard,
        outputIsTerminal: false,
      },
    )

    expect(exitCode).toBe(1)
    expect(scripted.errors).toEqual([showNeedsTerminal])
    expect(scripted.asked).toEqual([])
    expect(existsSync(join(targetDir, ".env"))).toBe(false)
  })
})

describe("the copy of the auth token when init has started the server", () => {
  /** Answers local init's questions with the defaults, up to the start offer. */
  const startOfferAnswers = (startNow: boolean): ScriptedAnswer[] => [[], startNow]

  /** Runs local init into a fresh folder with a running Docker, and returns what was copied and printed. */
  const initWithDocker = async (params: {
    startNow: boolean
    flags?: InitFlags
    outputIsTerminal?: boolean
    fetchFn?: typeof fetch
  }) => {
    const { startNow, flags = {}, outputIsTerminal = true, fetchFn = fetchOk } = params
    const targetDir = makeTargetDir()
    const scripted = createScriptedPrompts(startOfferAnswers(startNow))
    const printSpy = vi.spyOn(scripted.prompts, "print")
    const successSpy = vi.spyOn(scripted.prompts, "success")
    const { clipboard, copiedTexts } = createRecordingClipboard()
    const exitCode = await runInit(
      { mode: "local", vaultPath: makeVault(), dir: targetDir, ...flags },
      {
        prompts: scripted.prompts,
        clipboard,
        outputIsTerminal,
        docker: dockerReadyEmptyHost,
        fetchFn,
      },
    )
    return { exitCode, targetDir, copiedTexts, scripted, printSpy, successSpy }
  }

  /** Answers remote init's questions with no Sync token, then starts the server. */
  const remoteStartAnswers: ScriptedAnswer[] = [
    "https://vault.example.com", // public URL
    false, // don't generate the token now
    "MyVault", // vault name
    false, // no end-to-end encryption
    [], // no optional settings
    true, // start the server now
  ]

  it("copies the saved token and says so below the connect message", async () => {
    const { exitCode, targetDir, copiedTexts, scripted, printSpy, successSpy } =
      await initWithDocker({ startNow: true })

    expect(exitCode).toBe(0)
    const savedToken = readActiveLines(targetDir, "MCP_AUTH_TOKEN")[0]?.split("=")[1]
    expect(savedToken).toMatch(/^[0-9a-f]{64}$/)
    expect(copiedTexts).toEqual([savedToken])
    expect(scripted.successes).toEqual([authTokenTexts(targetDir).copied])
    expect(scripted.prints).toEqual([
      expect.stringContaining(
        `  Auth token: MCP_AUTH_TOKEN in ${targetDir}/.env\n\nAdd the URL above`,
      ),
    ])
    expect(scripted.prints[0]).not.toContain(savedToken)
    expect(successSpy).toHaveBeenCalledAfter(printSpy)
  })

  it("copies a remote install's saved token once its server answers", async () => {
    const targetDir = makeTargetDir()
    const scripted = createScriptedPrompts(remoteStartAnswers)
    const { clipboard, copiedTexts } = createRecordingClipboard()

    const exitCode = await runInit(
      { mode: "remote", dir: targetDir },
      {
        prompts: scripted.prompts,
        clipboard,
        outputIsTerminal: true,
        docker: dockerReadyEmptyHost,
        fetchFn: fetchOk,
      },
    )

    expect(exitCode).toBe(0)
    const savedToken = readActiveLines(targetDir, "MCP_AUTH_TOKEN")[0]?.split("=")[1]
    expect(savedToken).toMatch(/^[0-9a-f]{64}$/)
    expect(copiedTexts).toEqual([savedToken])
    expect(scripted.successes).toEqual([authTokenTexts(targetDir).copied])
  })

  it("shows the token of a running server with --show and leaves the clipboard alone", async () => {
    const { exitCode, targetDir, copiedTexts, scripted } = await initWithDocker({
      startNow: true,
      flags: { show: true },
    })

    expect(exitCode).toBe(0)
    const savedToken = readActiveLines(targetDir, "MCP_AUTH_TOKEN")[0]?.split("=")[1]
    expect(savedToken).toMatch(/^[0-9a-f]{64}$/)
    expect(scripted.prints[1]).toBe(`Nothing copied. Your auth token:\n  ${savedToken}`)
    expect(copiedTexts).toEqual([])
    expect(scripted.successes).toEqual([])
  })

  it("copies the token of a kept .env, not the one this run generated", async () => {
    const vaultDir = makeVault()
    const targetDir = makeTargetDir()
    mkdirSync(targetDir, { recursive: true })
    writeFileSync(
      join(targetDir, ".env"),
      `MCP_AUTH_TOKEN=existing\nVAULT_PATH=${vaultDir}\nPUBLIC_URL=http://localhost:8000\n`,
    )
    const scripted = createScriptedPrompts([
      true, // re-run setup anyway
      [], // no optional settings
      false, // keep the existing file
      true, // start the server now
    ])
    const { clipboard, copiedTexts } = createRecordingClipboard()

    const exitCode = await runInit(
      { mode: "local", vaultPath: vaultDir, dir: targetDir },
      {
        prompts: scripted.prompts,
        clipboard,
        outputIsTerminal: true,
        docker: dockerReadyEmptyHost,
        fetchFn: fetchOk,
      },
    )

    expect(exitCode).toBe(0)
    expect(copiedTexts).toEqual(["existing"])
    expect(scripted.prints).toEqual([
      expect.stringContaining(
        `  Auth token: MCP_AUTH_TOKEN in ${targetDir}/.env\n\nAdd the URL above`,
      ),
    ])
  })

  it("copies the token of a kept .env that lists a member and has data already, unlike start", async () => {
    const vaultDir = makeVault()
    const targetDir = makeTargetDir()
    const authToken = "f".repeat(64)
    mkdirSync(targetDir, { recursive: true })
    writeFileSync(
      join(targetDir, ".env"),
      `MCP_AUTH_TOKEN=${authToken}\nVAULT_PATH=${vaultDir}\nPUBLIC_URL=http://localhost:8000\n` +
        `MEMBER_SECRETS=alex:${"a".repeat(64)}\n`,
    )
    const scripted = createScriptedPrompts([
      true, // re-run setup anyway
      [], // no optional settings
      false, // keep the existing file
      true, // start the server now
    ])
    const { clipboard, copiedTexts } = createRecordingClipboard()

    const exitCode = await runInit(
      { mode: "local", vaultPath: vaultDir, dir: targetDir },
      {
        prompts: scripted.prompts,
        clipboard,
        outputIsTerminal: true,
        docker: { ...dockerReadyEmptyHost, listVolumeNames: () => ["vault-cortex_mcp_data"] },
        fetchFn: fetchOk,
      },
    )

    expect(exitCode).toBe(0)
    expect(copiedTexts).toEqual([authToken])
    expect(scripted.successes).toEqual([authTokenTexts(targetDir).copied])
  })

  it.each([
    { label: "when the start is declined", startNow: false, says: "notStarted" as const },
    {
      label: "with --no-clipboard",
      startNow: true,
      flags: { clipboard: false },
      says: "notCopied" as const,
    },
    {
      label: "when the output is not a terminal",
      startNow: true,
      outputIsTerminal: false,
      says: "notATerminal" as const,
    },
  ])("leaves the clipboard alone $label, and says so last", async (initCase) => {
    const { exitCode, targetDir, copiedTexts, scripted } = await initWithDocker(initCase)

    expect(exitCode).toBe(0)
    expect(copiedTexts).toEqual([])
    expect(scripted.successes).toEqual([])
    expect(scripted.logs.at(-1)).toBe(authTokenTexts(targetDir)[initCase.says])
  })

  it.each([
    { label: "no clipboard program is found", clipboard: noClipboard },
    { label: "the clipboard takes nothing", clipboard: failingClipboard },
  ])("asks when $label, and shows the saved token after a yes", async ({ clipboard }) => {
    const targetDir = makeTargetDir()
    const scripted = createScriptedPrompts([...startOfferAnswers(true), true])

    const exitCode = await runInit(
      { mode: "local", vaultPath: makeVault(), dir: targetDir },
      {
        prompts: scripted.prompts,
        clipboard,
        outputIsTerminal: true,
        docker: dockerReadyEmptyHost,
        fetchFn: fetchOk,
      },
    )

    expect(exitCode).toBe(0)
    expect(scripted.confirmCalls.at(-1)).toEqual({
      message: showAuthTokenQuestion,
      initialValue: false,
    })
    const token = /^MCP_AUTH_TOKEN=(.+)$/m.exec(readFileSync(join(targetDir, ".env"), "utf8"))?.[1]
    expect(token).toMatch(/^[0-9a-f]{64}$/)
    expect(scripted.prints).toEqual([
      expect.stringContaining("Connect your MCP client:"),
      `Nothing copied. Your auth token:\n  ${token}`,
    ])
    expect(scripted.outros).toEqual(["Done."])
  })

  it("shows no token after a no, and names get-auth-token --show", async () => {
    const targetDir = makeTargetDir()
    const scripted = createScriptedPrompts([...startOfferAnswers(true), false])

    const exitCode = await runInit(
      { mode: "local", vaultPath: makeVault(), dir: targetDir },
      {
        prompts: scripted.prompts,
        clipboard: noClipboard,
        outputIsTerminal: true,
        docker: dockerReadyEmptyHost,
        fetchFn: fetchOk,
      },
    )

    expect(exitCode).toBe(0)
    expect(scripted.successes).toEqual([])
    expect(scripted.logs.at(-1)).toBe(authTokenTexts(targetDir).declined)
    expect(scripted.prints).toEqual([expect.not.stringMatching(/[0-9a-f]{64}/)])
  })

  it("copies nothing when the server does not answer", async () => {
    const { exitCode, targetDir, copiedTexts, scripted } = await runOnFakeTimers(() => {
      return initWithDocker({
        startNow: true,
        fetchFn: async () => {
          throw new Error("connection refused")
        },
      })
    })

    expect(exitCode).toBe(0)
    expect(scripted.spinnerMessages).toContain(
      "stop: Server did not respond within 2 minutes — check: docker logs vault-cortex",
    )
    expect(copiedTexts).toEqual([])
    expect(scripted.successes).toEqual([])
    expect(scripted.logs.at(-1)).toBe(authTokenTexts(targetDir).notCopied)
  })

  it("names get-auth-token --show while a remote server without a clipboard waits at its sign-in page", async () => {
    const targetDir = makeTargetDir()
    const scripted = createScriptedPrompts(remoteStartAnswers)

    const exitCode = await runInit(
      { mode: "remote", dir: targetDir },
      {
        prompts: scripted.prompts,
        ...terminalWithoutClipboard,
        docker: dockerReadyEmptyHost,
        fetchFn: async () => Response.json({ ok: true, mode: "setup" }),
      },
    )

    expect(exitCode).toBe(0)
    expect(scripted.logs.at(-1)).toBe(authTokenTexts(targetDir).noClipboard)
  })

  it("copies nothing when the new container keeps restarting, and still names get-auth-token", async () => {
    const targetDir = makeTargetDir()
    const scripted = createScriptedPrompts(startOfferAnswers(true))
    const { clipboard, copiedTexts } = createRecordingClipboard()

    const exitCode = await runOnFakeTimers(() => {
      return runInit(
        { mode: "local", vaultPath: makeVault(), dir: targetDir },
        {
          prompts: scripted.prompts,
          clipboard,
          outputIsTerminal: true,
          docker: {
            ...dockerReadyEmptyHost,
            containerState: async () => ({
              running: false,
              restartCount: 2,
              startedAt: "2026-12-21T20:00:00Z",
              finishedAt: "2026-12-21T20:00:05Z",
            }),
            earlierRunLogLines: async () => ["boot failed"],
          },
          fetchFn: fetchNever,
        },
      )
    })

    expect(exitCode).toBe(0)
    expect(copiedTexts).toEqual([])
    expect(scripted.logs.at(-1)).toBe(authTokenTexts(targetDir).notCopied)
  })

  it("copies nothing while a remote server waits at its Obsidian Sync sign-in page", async () => {
    const targetDir = makeTargetDir()
    const scripted = createScriptedPrompts(remoteStartAnswers)
    const { clipboard, copiedTexts } = createRecordingClipboard()

    const exitCode = await runInit(
      { mode: "remote", dir: targetDir },
      {
        prompts: scripted.prompts,
        clipboard,
        outputIsTerminal: true,
        docker: dockerReadyEmptyHost,
        fetchFn: async () => Response.json({ ok: true, mode: "setup" }),
      },
    )

    expect(exitCode).toBe(0)
    expect(scripted.prints[0]).toContain("waiting at its Obsidian Sync sign-in page")
    expect(copiedTexts).toEqual([])
    expect(scripted.successes).toEqual([])
    expect(scripted.logs.at(-1)).toBe(authTokenTexts(targetDir).notCopied)
  })
})

describe("target directory tilde expansion", () => {
  it("expands a leading ~ in --dir to the home directory instead of a literal ~ folder", async () => {
    const vaultDir = makeVault()
    const fakeHome = makeTempDir("vault-cli-home-")
    const originalHome = process.env.HOME
    process.env.HOME = fakeHome
    onTestFinished(() => {
      process.env.HOME = originalHome
    })
    const scripted = createScriptedPrompts([])

    const exitCode = await runInit(
      { yes: true, vaultPath: vaultDir, dir: "~/vault-cortex" },
      {
        prompts: scripted.prompts,
        ...terminalWithoutClipboard,
        docker: dockerDown,
        fetchFn: fetchNever,
      },
    )

    expect(exitCode).toBe(0)
    // Files land under the expanded home, not a literal "~" directory.
    expect(existsSync(join(fakeHome, "vault-cortex", ".env"))).toBe(true)
    expect(existsSync(join(process.cwd(), "~"))).toBe(false)
  })
})

describe("remote connect message https routing", () => {
  const runRemoteInit = async (publicUrl: string) => {
    const scripted = createScriptedPrompts([
      publicUrl,
      false, // don't generate the token now (declined auto-capture)
      "MyVault",
      false, // no encryption
      [], // no optional settings
    ])

    const exitCode = await runInit(
      { mode: "remote", dir: makeTargetDir() },
      {
        prompts: scripted.prompts,
        ...terminalWithoutClipboard,
        docker: dockerDown,
        fetchFn: fetchNever,
      },
    )

    expect(exitCode).toBe(0)
    const connectMessage = scripted.prints.find((message) =>
      message.includes("Connect your MCP client"),
    )

    if (!connectMessage) throw new Error("connect message was not printed")
    return connectMessage
  }

  it("suggests an https address when it asks for PUBLIC_URL", async () => {
    const scripted = createScriptedPrompts([
      "https://vault.example.com",
      false, // don't generate the token now (declined auto-capture)
      "MyVault",
      false, // no encryption
      [], // no optional settings
    ])

    const exitCode = await runInit(
      { mode: "remote", dir: makeTargetDir() },
      {
        prompts: scripted.prompts,
        ...terminalWithoutClipboard,
        docker: dockerDown,
        fetchFn: fetchNever,
      },
    )

    expect(exitCode).toBe(0)
    expect(scripted.textCalls[0]).toEqual({
      message:
        "Public base URL clients will use to reach this server (no /mcp — it's added for you):",
      defaultValue: undefined,
      placeholder: "https://vault.example.com",
    })
  })

  it("warns and offers claude mcp add when PUBLIC_URL is http", async () => {
    const connectMessage = await runRemoteInit("http://localhost:8000")

    expect(connectMessage).toContain("only accept https URLs")
    expect(connectMessage).toContain(
      "claude mcp add --scope user --transport http vault-cortex http://localhost:8000/mcp",
    )
  })

  it("omits the http warning when PUBLIC_URL is https", async () => {
    const connectMessage = await runRemoteInit("https://vault.example.com")

    // The Claude Code walkthrough is shared by every variant, so the command
    // is present; what https omits is the http-only "set up HTTPS" caveat.
    expect(connectMessage).toContain("claude mcp add")
    expect(connectMessage).not.toContain("only accept https URLs")
    expect(connectMessage).not.toContain("set up HTTPS")
    expect(connectMessage).toContain("Reachable over https")
  })

  it("routes an uppercase HTTPS:// scheme to the https guidance", async () => {
    // PUBLIC_URL is stored as typed, so the https detection must be
    // case-insensitive — HTTPS:// is valid and must not fall to http guidance.
    const connectMessage = await runRemoteInit("HTTPS://vault.example.com")

    expect(connectMessage).toContain("Reachable over https")
    expect(connectMessage).not.toContain("only accept https URLs")
    expect(connectMessage).not.toContain("set up HTTPS")
  })

  it("rejects a trailing /mcp on PUBLIC_URL and re-prompts for the base origin", async () => {
    const targetDir = makeTargetDir()
    const scripted = createScriptedPrompts([
      "https://vault.example.com/mcp", // re-included the /mcp path — rejected
      "https://vault.example.com", // base origin — accepted on re-prompt
      false, // don't generate the token now (declined auto-capture)
      "MyVault",
      false, // no encryption
      [], // no optional settings
    ])

    const exitCode = await runInit(
      { mode: "remote", dir: targetDir },
      {
        prompts: scripted.prompts,
        ...terminalWithoutClipboard,
        docker: dockerDown,
        fetchFn: fetchNever,
      },
    )

    expect(exitCode).toBe(0)
    expect(scripted.errors).toEqual([
      "Leave /mcp off PUBLIC_URL — it's the base URL and the server adds /mcp itself (e.g. https://vault.example.com).",
    ])
    // The accepted base origin is stored verbatim — not silently rewritten —
    // and the connect URL appends /mcp exactly once.
    expect(readFileSync(join(targetDir, ".env"), "utf8")).toContain(
      "PUBLIC_URL=https://vault.example.com\n",
    )
    const connectMessage = scripted.prints[0]
    expect(connectMessage).toContain("https://vault.example.com/mcp")
    expect(connectMessage).not.toContain("https://vault.example.com/mcp/mcp")
  })

  it("trims a trailing slash on PUBLIC_URL so the connect URL is not //mcp", async () => {
    const targetDir = makeTargetDir()
    const scripted = createScriptedPrompts([
      "https://vault.example.com/", // trailing slash — trimmed, not rejected
      false, // don't generate the token now (declined auto-capture)
      "MyVault",
      false, // no encryption
      [], // no optional settings
    ])

    const exitCode = await runInit(
      { mode: "remote", dir: targetDir },
      {
        prompts: scripted.prompts,
        ...terminalWithoutClipboard,
        docker: dockerDown,
        fetchFn: fetchNever,
      },
    )

    expect(exitCode).toBe(0)
    expect(scripted.errors).toHaveLength(0)
    expect(readFileSync(join(targetDir, ".env"), "utf8")).toContain(
      "PUBLIC_URL=https://vault.example.com\n",
    )
    expect(scripted.prints[0]).toContain("https://vault.example.com/mcp")
    expect(scripted.prints[0]).not.toContain("https://vault.example.com//mcp")
  })
})

describe("runInit interactive local flow", () => {
  it("defaults the mode select to local", async () => {
    const vaultDir = makeVault()
    const scripted = createScriptedPrompts([
      "local",
      vaultDir,
      makeTargetDir(),
      [], // no optional settings
    ])

    await runInit(
      {},
      {
        prompts: scripted.prompts,
        ...terminalWithoutClipboard,
        docker: dockerDown,
        fetchFn: fetchNever,
      },
    )

    expect(scripted.selectCalls).toEqual([
      {
        message: "How do you want to run Vault Cortex?",
        options: [
          {
            value: "local",
            label: "Local",
            hint: "Docker on this machine, bind-mounted vault",
          },
          {
            value: "remote",
            label: "Remote",
            hint: "VPS + Obsidian Sync, access from anywhere",
          },
        ],
        initialValue: "local",
      },
    ])
  })

  it("re-prompts when the vault path does not exist, then succeeds", async () => {
    const vaultDir = makeVault()
    const targetDir = makeTargetDir()
    const missingPath = join(tmpdir(), "vault-cli-no-such-vault")
    const scripted = createScriptedPrompts([
      "local",
      missingPath,
      vaultDir,
      targetDir,
      [], // no optional settings
    ])

    const exitCode = await runInit(
      {},
      {
        prompts: scripted.prompts,
        ...terminalWithoutClipboard,
        docker: dockerDown,
        fetchFn: fetchNever,
      },
    )

    expect(exitCode).toBe(0)
    expect(scripted.errors).toEqual([`Path does not exist: ${missingPath}.`])
    expect(readActiveLines(targetDir, "VAULT_PATH")).toEqual([`VAULT_PATH=${vaultDir}`])
  })

  it("warns and skips the start offer when Docker is installed but the daemon is down", async () => {
    const vaultDir = makeVault()
    const targetDir = makeTargetDir()
    const scripted = createScriptedPrompts([
      "local",
      vaultDir,
      targetDir,
      [], // no optional settings
    ])
    const exitCode = await runInit(
      {},
      {
        prompts: scripted.prompts,
        ...terminalWithoutClipboard,
        docker: dockerDown,
        fetchFn: fetchNever,
      },
    )

    expect(exitCode).toBe(0)
    expect(scripted.asked).not.toContain("Start the server now?")
    expect(scripted.warnings).toEqual([
      nameCheckSkippedWarning("vault-cortex"),
      notRunningGuidance(`npx vault-cortex@latest start --dir '${targetDir}'`),
    ])
  })

  // Each platform's install line is pinned in messages.test.ts.
  it("warns with install guidance and skips the start offer when Docker is not installed", async () => {
    const vaultDir = makeVault()
    const targetDir = makeTargetDir()
    const scripted = createScriptedPrompts([
      "local",
      vaultDir,
      targetDir,
      [], // no optional settings
    ])
    const exitCode = await runInit(
      {},
      {
        prompts: scripted.prompts,
        ...terminalWithoutClipboard,
        docker: dockerNotInstalled,
        fetchFn: fetchNever,
      },
    )

    expect(exitCode).toBe(0)
    expect(scripted.asked).not.toContain("Start the server now?")
    expect(scripted.warnings).toEqual([
      nameCheckSkippedWarning("vault-cortex"),
      `${NO_RUNTIME_GUIDANCE}\nThen start the server with:\n` +
        `  npx vault-cortex@latest start --dir '${targetDir}'`,
    ])
  })

  it("asks for confirmation on a folder without .obsidian and proceeds on yes", async () => {
    const plainDir = makeTempDir("vault-cli-plain-")
    const targetDir = makeTargetDir()
    const scripted = createScriptedPrompts([
      "local",
      plainDir,
      true, // use the non-Obsidian folder anyway
      targetDir,
      [], // no optional settings
    ])

    const exitCode = await runInit(
      {},
      {
        prompts: scripted.prompts,
        ...terminalWithoutClipboard,
        docker: dockerDown,
        fetchFn: fetchNever,
      },
    )

    expect(exitCode).toBe(0)
    expect(scripted.asked).toEqual([
      "How do you want to run Vault Cortex?",
      "Path to your Obsidian vault:",
      `${plainDir} doesn't look like an Obsidian vault (no .obsidian folder). Use it anyway?`,
      "Where should I put the config files?",
      "Any optional settings to change? (press enter to skip)",
    ])
    expect(readActiveLines(targetDir, "VAULT_PATH")).toEqual([`VAULT_PATH=${plainDir}`])
  })
})

describe("runInit remote flow", () => {
  it("leaves OBSIDIAN_AUTH_TOKEN blank when auto-capture is declined", async () => {
    const targetDir = makeTargetDir()
    const scripted = createScriptedPrompts([
      "https://vault.example.com/", // public URL (trailing slash trimmed)
      false, // don't generate the token now (declined auto-capture)
      "MyVault", // vault name
      false, // no end-to-end encryption
      [], // no optional settings
      false, // don't start the server
    ])
    const exitCode = await runInit(
      { mode: "remote", dir: targetDir },
      {
        prompts: scripted.prompts,
        ...terminalWithoutClipboard,
        docker: dockerReadyEmptyHost,
        fetchFn: fetchNever,
      },
    )

    expect(exitCode).toBe(0)
    expect(scripted.asked).toEqual([
      "Public base URL clients will use to reach this server (no /mcp — it's added for you):",
      "Generate the token now?",
      "Exact name of your Obsidian vault (case-sensitive):",
      "Does your vault use end-to-end encryption?",
      "Any optional settings to change? (press enter to skip)",
      "Start the server now?",
    ])
    expect(existsSync(join(targetDir, "docker-compose.yml"))).toBe(false)
    const envContent = readFileSync(join(targetDir, ".env"), "utf8")
    expect(readActiveLines(targetDir, "PUBLIC_URL")).toEqual([
      "PUBLIC_URL=https://vault.example.com",
    ])
    expect(readActiveLines(targetDir, "VAULT_NAME")).toEqual(["VAULT_NAME=MyVault"])
    expect(envContent).toMatch(/^OBSIDIAN_AUTH_TOKEN=$/m)
    expect(scripted.logs).toEqual([
      "Your server needs an Obsidian Sync token to access your vault.\n" +
        "You can sign in to your Obsidian account now to generate one.",
      "No Sync token to save in .env — if the server asks for a sign-in, the steps printed at the end say how, or add a token with:\n" +
        `  npx vault-cortex@latest get-sync-token --dir '${targetDir}'`,
      `${targetDir}/.env — created`,
      "Generated MCP auth token (saved to .env).",
      authTokenTexts(targetDir).notStarted,
    ])
  })

  it("always offers token generation even without Docker", async () => {
    const targetDir = makeTargetDir()
    const scripted = createScriptedPrompts([
      "https://vault.example.com", // public URL
      false, // don't generate the token now (declined auto-capture)
      "MyVault", // vault name
      false, // no end-to-end encryption
      [], // no optional settings
    ])
    const exitCode = await runInit(
      { mode: "remote", dir: targetDir },
      {
        prompts: scripted.prompts,
        ...terminalWithoutClipboard,
        docker: dockerNotInstalled,
        fetchFn: fetchNever,
      },
    )

    // Token generation is always offered (uses the API, not Docker). Without
    // Docker installed, no start offer is shown.
    expect(exitCode).toBe(0)
    expect(scripted.asked).toEqual([
      "Public base URL clients will use to reach this server (no /mcp — it's added for you):",
      "Generate the token now?",
      "Exact name of your Obsidian vault (case-sensitive):",
      "Does your vault use end-to-end encryption?",
      "Any optional settings to change? (press enter to skip)",
    ])
  })

  it("probes the public URL after a confirmed start and reports success", async () => {
    const targetDir = makeTargetDir()
    const { fetchFn, fetchedUrls } = createObsidianAccountFetch("sync-token-xyz")
    const scripted = createScriptedPrompts([
      "https://vault.example.com", // public URL
      true, // generate the token now
      "user@example.com", // email
      "password", // password
      "0", // pick MyVault, the only listed vault
      [], // no optional settings
      true, // start the server now
    ])
    const exitCode = await runInit(
      { mode: "remote", dir: targetDir },
      {
        prompts: scripted.prompts,
        ...terminalWithClipboard,
        docker: dockerReadyEmptyHost,
        fetchFn,
      },
    )

    expect(exitCode).toBe(0)
    // Signin first (auto-capture), the vault listing, then health poll, then
    // public URL probe.
    expect(fetchedUrls).toEqual([
      "https://api.obsidian.md/user/signin",
      "https://api.obsidian.md/vault/list",
      "http://127.0.0.1:8000/healthz",
      "https://vault.example.com/healthz",
    ])
    expect(readActiveLines(targetDir, "VAULT_NAME")).toEqual(["VAULT_NAME=MyVault"])
    expect(scripted.spinnerMessages).toEqual([
      "start: Signing in to Obsidian...",
      "stop: Signed in as user@example.com.",
      "start: Looking up the vaults in your Obsidian account...",
      "stop: Found 1 vault.",
      "start: Waiting for the server to come up (first run may take a moment)",
      "stop: Server is up — health check passed.",
      "start: Checking the public URL (https://vault.example.com/healthz)",
      "stop: Public URL responds — https://vault.example.com/healthz answered from this machine.",
    ])
    expect(scripted.warnings).toEqual([])
  })

  it("starts the server without a Sync token and points at its sign-in page", async () => {
    const targetDir = makeTargetDir()
    const fetchedUrls: string[] = []
    const fetchRecorder: typeof fetch = async (input) => {
      fetchedUrls.push(String(input))
      // With no token anywhere, the :remote image serves its sign-in page.
      return Response.json({ ok: true, mode: "setup" })
    }
    const scripted = createScriptedPrompts([
      "https://vault.example.com", // public URL
      false, // don't generate the token now
      "MyVault", // vault name
      false, // no end-to-end encryption
      [], // no optional settings
      true, // start the server now
    ])
    const exitCode = await runInit(
      { mode: "remote", dir: targetDir },
      {
        prompts: scripted.prompts,
        ...terminalWithoutClipboard,
        docker: dockerReadyEmptyHost,
        fetchFn: fetchRecorder,
      },
    )

    expect(exitCode).toBe(0)
    // The health poll and the public URL probe only run after docker run.
    expect(fetchedUrls).toEqual([
      "http://127.0.0.1:8000/healthz",
      "https://vault.example.com/healthz",
    ])
    const connectMessage = scripted.prints.find((message) => {
      return message.includes("Connect your MCP client")
    })

    expect(connectMessage).toContain(
      "The server is running and waiting at its Obsidian Sync sign-in page.\n" +
        "Until it's signed in to Obsidian Sync, it shows a sign-in page instead of\n" +
        "syncing. Open the page:\n" +
        "  https://vault.example.com\n" +
        "It asks for the auth token (MCP_AUTH_TOKEN in .env) and your Obsidian password,\n" +
        "and the server restarts itself when you finish.\n" +
        "Or sign in from this terminal:\n" +
        `  npx vault-cortex@latest get-sync-token --dir '${targetDir}'\n\n`,
    )
  })

  it("keeps a successful start at exit 0 when the public URL does not answer", async () => {
    const targetDir = makeTargetDir()
    // Localhost (the container check) answers; the public URL is unreachable
    // — the state every remote init is in before HTTPS/ingress is set up.
    const { fetchFn, fetchedUrls } = createObsidianAccountFetch(
      "sync-token-xyz",
      async (requestUrl) => {
        if (requestUrl.includes("127.0.0.1")) return new Response(null, { status: 200 })
        throw new Error("ECONNREFUSED")
      },
    )
    const scripted = createScriptedPrompts([
      "https://vault.example.com", // public URL
      true, // generate the token now
      "user@example.com", // email
      "password", // password
      "0", // pick MyVault, the only listed vault
      [], // no optional settings
      true, // start the server now
    ])
    const exitCode = await runInit(
      { mode: "remote", dir: targetDir },
      {
        prompts: scripted.prompts,
        ...terminalWithClipboard,
        docker: dockerReadyEmptyHost,
        fetchFn,
      },
    )

    // Exit 0 with the probe provably fired — the probe is informational,
    // never a gate — and the connect message still reports the running server.
    expect(exitCode).toBe(0)
    expect(fetchedUrls).toEqual([
      "https://api.obsidian.md/user/signin",
      "https://api.obsidian.md/vault/list",
      "http://127.0.0.1:8000/healthz",
      "https://vault.example.com/healthz",
    ])
    // Signin spinner from auto-capture, the vault listing, then container
    // health, then URL probe.
    expect(scripted.spinnerMessages).toEqual([
      "start: Signing in to Obsidian...",
      "stop: Signed in as user@example.com.",
      "start: Looking up the vaults in your Obsidian account...",
      "stop: Found 1 vault.",
      "start: Waiting for the server to come up (first run may take a moment)",
      "stop: Server is up — health check passed.",
      "start: Checking the public URL (https://vault.example.com/healthz)",
      "stop: No answer from https://vault.example.com/healthz yet.",
    ])
    expect(scripted.warnings).toEqual([
      "The server is up, but its public URL didn't answer from this machine.\n" +
        "That's expected until HTTPS access is set up — and\n" +
        "some networks keep a server from reaching its own public address even\n" +
        "when other devices can. Once access is set up, check from any device:\n" +
        "  curl https://vault.example.com/healthz",
    ])
    expect(scripted.prints[0]).toContain("The server is running.")
  })

  it("fills OBSIDIAN_AUTH_TOKEN from auto-capture when accepted", async () => {
    const targetDir = makeTargetDir()
    const scripted = createScriptedPrompts([
      "https://vault.example.com",
      true, // generate the token now
      "user@example.com", // email
      "password", // password
      "0", // pick MyVault, the only listed vault
      [], // no optional settings
      false, // don't start the server
    ])
    const { fetchFn } = createObsidianAccountFetch("captured-token")

    const exitCode = await runInit(
      { mode: "remote", dir: targetDir },
      {
        prompts: scripted.prompts,
        ...terminalWithoutClipboard,
        docker: dockerReadyEmptyHost,
        fetchFn,
      },
    )

    expect(exitCode).toBe(0)
    const envContent = readFileSync(join(targetDir, ".env"), "utf8")
    // Exact line match — a substring check would also pass for a commented
    // or prefixed entry (e.g. "# OBSIDIAN_AUTH_TOKEN=captured-token").
    expect(envContent.split("\n")).toContain("OBSIDIAN_AUTH_TOKEN=captured-token")
  })

  it("warns and skips the start offer when the Docker daemon is down", async () => {
    const targetDir = makeTargetDir()
    const scripted = createScriptedPrompts([
      "https://vault.example.com",
      false, // don't generate the token now (declined auto-capture)
      "MyVault",
      false, // no encryption
      [], // no optional settings
    ])

    const exitCode = await runInit(
      { mode: "remote", dir: targetDir },
      {
        prompts: scripted.prompts,
        ...terminalWithoutClipboard,
        docker: dockerDown,
        fetchFn: fetchNever,
      },
    )

    expect(exitCode).toBe(0)
    expect(scripted.asked).not.toContain("Start the server now?")
    expect(scripted.warnings).toEqual([
      nameCheckSkippedWarning("vault-cortex"),
      notRunningGuidance(`npx vault-cortex@latest start --dir '${targetDir}'`),
    ])
  })

  it("preserves existing token and offers start when capture is declined on re-init", async () => {
    const targetDir = makeTargetDir()
    mkdirSync(targetDir, { recursive: true })
    writeFileSync(
      join(targetDir, ".env"),
      "MCP_AUTH_TOKEN=old\nOBSIDIAN_AUTH_TOKEN=existing-token\nPUBLIC_URL=https://vault.example.com\nVAULT_NAME=MyVault\n",
    )
    const { fetchFn, listingTokens } = createObsidianAccountFetch("unused-sign-in-token")
    const scripted = createScriptedPrompts([
      true, // re-run setup
      "https://vault.example.com",
      false, // don't generate the token now
      "0", // pick MyVault, the only listed vault
      [], // no optional settings
      true, // overwrite .env (content differs due to new MCP_AUTH_TOKEN)
      false, // don't start the server
    ])

    const exitCode = await runInit(
      { mode: "remote", dir: targetDir },
      {
        prompts: scripted.prompts,
        ...terminalWithoutClipboard,
        docker: dockerReadyEmptyHost,
        fetchFn,
      },
    )

    expect(exitCode).toBe(0)
    // The kept Sync token lists the vaults to pick from.
    expect(listingTokens).toEqual(["existing-token"])
    expect(scripted.asked).toEqual([
      "Re-run setup for this directory anyway?",
      "Public base URL clients will use to reach this server (no /mcp — it's added for you):",
      "Generate the token now?",
      "Which vault should this server sync?",
      "Any optional settings to change? (press enter to skip)",
      ".env already exists and differs — overwrite?",
      "Start the server now?",
    ])
    // The kept Sync token means no "No Sync token" guidance is logged.
    expect(scripted.logs).toEqual([
      `Found an existing deployment in ${targetDir}.`,
      "Your server needs an Obsidian Sync token to access your vault.\n" +
        "You can sign in to your Obsidian account now to generate one.",
      `${targetDir}/.env — overwritten`,
      "Generated MCP auth token (saved to .env).",
      authTokenTexts(targetDir).notStarted,
    ])
    const envContent = readFileSync(join(targetDir, ".env"), "utf8")
    expect(envContent).toMatch(/^OBSIDIAN_AUTH_TOKEN=existing-token$/m)
  })

  it("replaces the existing Sync token with the one captured on re-init", async () => {
    const targetDir = makeTargetDir()
    mkdirSync(targetDir, { recursive: true })
    writeFileSync(
      join(targetDir, ".env"),
      "MCP_AUTH_TOKEN=old\nOBSIDIAN_AUTH_TOKEN=existing-token\nPUBLIC_URL=https://vault.example.com\nVAULT_NAME=MyVault\n",
    )
    const scripted = createScriptedPrompts([
      true, // re-run setup
      "https://vault.example.com",
      true, // generate the token now
      "user@example.com", // email
      "password", // password
      "0", // pick MyVault, the only listed vault
      [], // no optional settings
      true, // overwrite the existing file
      false, // don't start the server
    ])

    const exitCode = await runInit(
      { mode: "remote", dir: targetDir },
      {
        prompts: scripted.prompts,
        ...terminalWithoutClipboard,
        docker: dockerReadyEmptyHost,
        fetchFn: createObsidianAccountFetch("captured-token").fetchFn,
      },
    )

    expect(exitCode).toBe(0)
    const syncTokenLines = readEnvLines(targetDir).filter((line) => {
      return line.startsWith("OBSIDIAN_AUTH_TOKEN=")
    })
    expect(syncTokenLines).toEqual(["OBSIDIAN_AUTH_TOKEN=captured-token"])
  })

  it("lists the vaults with the token captured on re-init, not the existing one", async () => {
    const targetDir = makeTargetDir()
    mkdirSync(targetDir, { recursive: true })
    writeFileSync(
      join(targetDir, ".env"),
      "MCP_AUTH_TOKEN=old\nOBSIDIAN_AUTH_TOKEN=existing-token\nPUBLIC_URL=https://vault.example.com\nVAULT_NAME=MyVault\n",
    )
    const { fetchFn, listingTokens } = createObsidianAccountFetch("captured-token")
    const scripted = createScriptedPrompts([
      true, // re-run setup
      "https://vault.example.com",
      true, // generate the token now
      "user@example.com", // email
      "password", // password
      "0", // pick MyVault, the only listed vault
      [], // no optional settings
      true, // overwrite the existing file
      false, // don't start the server
    ])

    const exitCode = await runInit(
      { mode: "remote", dir: targetDir },
      {
        prompts: scripted.prompts,
        ...terminalWithoutClipboard,
        docker: dockerReadyEmptyHost,
        fetchFn,
      },
    )

    expect(exitCode).toBe(0)
    expect(listingTokens).toEqual(["captured-token"])
  })

  it("asks the config dir first, then the mode-specific inputs", async () => {
    const configDir = makeTargetDir()
    const scripted = createScriptedPrompts([
      configDir, // config dir — prompted, not passed as a flag
      "https://vault.example.com", // public URL
      false, // don't generate the token now (declined auto-capture)
      "MyVault", // vault name
      false, // no encryption
      [], // no optional settings
    ])

    const exitCode = await runInit(
      { mode: "remote" },
      {
        prompts: scripted.prompts,
        ...terminalWithoutClipboard,
        docker: dockerDown,
        fetchFn: fetchNever,
      },
    )

    expect(exitCode).toBe(0)
    expect(scripted.asked).toEqual([
      "Where should I put the config files?",
      "Public base URL clients will use to reach this server (no /mcp — it's added for you):",
      "Generate the token now?",
      "Exact name of your Obsidian vault (case-sensitive):",
      "Does your vault use end-to-end encryption?",
      "Any optional settings to change? (press enter to skip)",
    ])
    expect(existsSync(join(configDir, ".env"))).toBe(true)
  })
})

describe("runInit re-init guard", () => {
  it("backs out of remote init before any mode-specific question when the dir already holds a deployment", async () => {
    const targetDir = makeTargetDir()
    mkdirSync(targetDir, { recursive: true })
    const existingEnv = "MCP_AUTH_TOKEN=existing\nOBSIDIAN_AUTH_TOKEN=\n"
    writeFileSync(join(targetDir, ".env"), existingEnv)
    const scripted = createScriptedPrompts([
      false, // existing deployment found — do not re-run setup (default)
    ])

    const exitCode = await runInit(
      { mode: "remote", dir: targetDir },
      {
        prompts: scripted.prompts,
        ...terminalWithoutClipboard,
        docker: dockerDown,
        fetchFn: fetchNever,
      },
    )

    expect(exitCode).toBe(0)
    // The guard must fire before the first mode-specific question — the
    // confirm is the only prompt the whole run asked.
    expect(scripted.asked).toEqual(["Re-run setup for this directory anyway?"])
    expect(scripted.confirmCalls).toEqual([
      {
        message: "Re-run setup for this directory anyway?",
        initialValue: false,
      },
    ])
    expect(scripted.logs).toEqual([
      `Found an existing deployment in ${targetDir}.`,
      `Nothing changed. To adjust settings instead: npx vault-cortex@latest configure --dir '${targetDir}'`,
    ])
    expect(scripted.outros).toEqual(["Done."])
    expect(readFileSync(join(targetDir, ".env"), "utf8")).toBe(existingEnv)
  })

  it("backs out of local init after the dir prompt when it already holds a deployment", async () => {
    const vaultDir = makeVault()
    const targetDir = makeTargetDir()
    mkdirSync(targetDir, { recursive: true })
    writeFileSync(join(targetDir, ".env"), "MCP_AUTH_TOKEN=existing\n")
    const scripted = createScriptedPrompts([
      "local",
      vaultDir,
      targetDir,
      false, // existing deployment found — do not re-run setup (default)
    ])

    const exitCode = await runInit(
      {},
      {
        prompts: scripted.prompts,
        ...terminalWithoutClipboard,
        docker: dockerDown,
        fetchFn: fetchNever,
      },
    )

    expect(exitCode).toBe(0)
    // The guard fires on the dir answer — no settings or start questions follow.
    expect(scripted.asked).toEqual([
      "How do you want to run Vault Cortex?",
      "Path to your Obsidian vault:",
      "Where should I put the config files?",
      "Re-run setup for this directory anyway?",
    ])
    expect(scripted.logs).toEqual([
      `Found an existing deployment in ${targetDir}.`,
      `Nothing changed. To adjust settings instead: npx vault-cortex@latest configure --dir '${targetDir}'`,
    ])
    expect(scripted.outros).toEqual(["Done."])
    expect(readFileSync(join(targetDir, ".env"), "utf8")).toBe("MCP_AUTH_TOKEN=existing\n")
  })

  it("stops local init on a folder that holds a remote install, before asking about the existing install", async () => {
    const vaultDir = makeVault()
    const targetDir = makeTargetDir()
    mkdirSync(targetDir, { recursive: true })
    const existingEnv = "MCP_AUTH_TOKEN=existing\nOBSIDIAN_AUTH_TOKEN=\nVAULT_NAME=Personal\n"
    writeFileSync(join(targetDir, ".env"), existingEnv)
    const dockerRun = vi.fn(() => true)
    const scripted = createScriptedPrompts([])

    const exitCode = await runInit(
      { mode: "local", vaultPath: vaultDir, dir: targetDir },
      {
        prompts: scripted.prompts,
        ...terminalWithoutClipboard,
        docker: { ...dockerReadyEmptyHost, dockerRun },
        fetchFn: fetchNever,
      },
    )

    expect(exitCode).toBe(1)
    expect(scripted.errors).toEqual([
      `${targetDir} holds a remote install, and this run sets up a local one.\n` +
        `To start the existing install: npx vault-cortex@latest start --dir '${targetDir}'\n` +
        "To set up a local install, run init again with another --dir.",
    ])
    expect(scripted.asked).toEqual([])
    expect(readFileSync(join(targetDir, ".env"), "utf8")).toBe(existingEnv)
    expect(dockerRun).not.toHaveBeenCalled()
  })

  it("asks the usual re-run question for a .env that init did not write", async () => {
    const targetDir = makeTargetDir()
    mkdirSync(targetDir, { recursive: true })
    const otherAppEnv = "DATABASE_URL=postgres://localhost/app\n"
    writeFileSync(join(targetDir, ".env"), otherAppEnv)
    const scripted = createScriptedPrompts([
      false, // do not re-run setup
    ])

    const exitCode = await runInit(
      { mode: "remote", dir: targetDir },
      {
        prompts: scripted.prompts,
        ...terminalWithoutClipboard,
        docker: dockerReadyEmptyHost,
        fetchFn: fetchNever,
      },
    )

    expect(exitCode).toBe(0)
    expect(scripted.errors).toEqual([])
    expect(scripted.asked).toEqual(["Re-run setup for this directory anyway?"])
    expect(readFileSync(join(targetDir, ".env"), "utf8")).toBe(otherAppEnv)
  })

  it("stops remote init on a folder that holds a local install, before asking about the existing install", async () => {
    const targetDir = makeTargetDir()
    mkdirSync(targetDir, { recursive: true })
    const existingEnv = `MCP_AUTH_TOKEN=existing\nVAULT_PATH=${makeVault()}\n`
    writeFileSync(join(targetDir, ".env"), existingEnv)
    const dockerRun = vi.fn(() => true)
    const scripted = createScriptedPrompts([])

    const exitCode = await runInit(
      { mode: "remote", dir: targetDir },
      {
        prompts: scripted.prompts,
        ...terminalWithoutClipboard,
        docker: { ...dockerReadyEmptyHost, dockerRun },
        fetchFn: fetchNever,
      },
    )

    expect(exitCode).toBe(1)
    expect(scripted.errors).toEqual([
      `${targetDir} holds a local install, and this run sets up a remote one.\n` +
        `To start the existing install: npx vault-cortex@latest start --dir '${targetDir}'\n` +
        "To set up a remote install, run init again with another --dir.",
    ])
    expect(scripted.asked).toEqual([])
    expect(readFileSync(join(targetDir, ".env"), "utf8")).toBe(existingEnv)
    expect(dockerRun).not.toHaveBeenCalled()
  })

  it.each([
    {
      label: "local",
      flags: (vaultDir: string) => ({ mode: "local" as const, vaultPath: vaultDir }),
    },
    { label: "remote", flags: () => ({ mode: "remote" as const }) },
  ])("stops $label init on an install folder every user can change", async ({ flags }) => {
    const targetDir = makeTargetDir()
    mkdirSync(targetDir)
    chmodSync(targetDir, 0o777)
    const scripted = createScriptedPrompts([])

    const exitCode = await runInit(
      { ...flags(makeVault()), dir: targetDir },
      {
        prompts: scripted.prompts,
        ...terminalWithoutClipboard,
        docker: dockerReadyEmptyHost,
        fetchFn: fetchNever,
      },
    )

    expect(exitCode).toBe(1)
    expect(scripted.errors).toEqual([
      `Every user on this machine can change ${targetDir}, so the CLI won't use it. Remove other users' write permission from it, or choose another folder with --dir.`,
    ])
    expect(scripted.asked).toEqual([])
    expect(existsSync(join(targetDir, ".env"))).toBe(false)
  })

  it.each([
    {
      label: "local",
      flags: (vaultDir: string) => ({ mode: "local" as const, vaultPath: vaultDir }),
    },
    { label: "remote", flags: () => ({ mode: "remote" as const }) },
  ])(
    "stops $label init on an install folder whose path holds a control character",
    async ({ flags }) => {
      const targetDir = `${makeTargetDir()}\r-notes`
      const scripted = createScriptedPrompts([])

      const exitCode = await runInit(
        { ...flags(makeVault()), dir: targetDir },
        {
          prompts: scripted.prompts,
          ...terminalWithoutClipboard,
          docker: dockerReadyEmptyHost,
          fetchFn: fetchNever,
        },
      )

      expect(exitCode).toBe(1)
      expect(scripted.errors).toEqual([
        "The install folder's path contains a control character, which a terminal cannot show. Choose another folder with --dir.",
      ])
      expect(scripted.asked).toEqual([])
      expect(existsSync(targetDir)).toBe(false)
    },
  )
})

describe("runInit with a kept existing .env", () => {
  const keepEnvAnswers = (vaultDir: string, targetDir: string) => [
    "local",
    vaultDir,
    targetDir,
    true, // existing deployment found — re-run setup anyway
    [], // settings chooser — consented re-runs get the full setup
    false, // .env differs — keep the existing file
  ]

  it("exits 1 without starting when the kept .env names a vault folder that moved", async () => {
    const vaultDir = makeVault()
    const targetDir = makeTargetDir()
    mkdirSync(targetDir, { recursive: true })
    const movedVaultDir = join(vaultDir, "moved-away")
    writeFileSync(
      join(targetDir, ".env"),
      `MCP_AUTH_TOKEN=existing\nVAULT_PATH=${movedVaultDir}\nPUBLIC_URL=http://localhost:8000\n`,
    )
    const recording = createRecordingDocker()
    const scripted = createScriptedPrompts(keepEnvAnswers(vaultDir, targetDir))

    const exitCode = await runInit(
      {},
      {
        prompts: scripted.prompts,
        ...terminalWithoutClipboard,
        docker: recording.docker,
        fetchFn: fetchNever,
      },
    )

    expect(exitCode).toBe(1)
    expect(scripted.errors).toEqual([
      `VAULT_PATH can't be used: Path does not exist: ${movedVaultDir}. Fix it in ${targetDir}/.env.`,
    ])
    expect(recording.runParams).toEqual([])
  })

  it("prints no token and claims to have generated none", async () => {
    const vaultDir = makeVault()
    const targetDir = makeTargetDir()
    mkdirSync(targetDir, { recursive: true })
    writeFileSync(
      join(targetDir, ".env"),
      `MCP_AUTH_TOKEN=existing\nVAULT_PATH=${vaultDir}\nPUBLIC_URL=http://localhost:8000\n`,
    )
    const scripted = createScriptedPrompts(keepEnvAnswers(vaultDir, targetDir))

    const exitCode = await runInit(
      {},
      {
        prompts: scripted.prompts,
        ...terminalWithoutClipboard,
        docker: dockerDown,
        fetchFn: fetchNever,
      },
    )

    expect(exitCode).toBe(0)
    expect(scripted.prints).toHaveLength(1)
    // The freshly generated (never saved) token must not appear anywhere.
    expect(scripted.prints[0]).not.toMatch(/[0-9a-f]{64}/)
    expect(scripted.logs).not.toContain("Generated MCP auth token (saved to .env).")
  })

  it("shows no token with --show when the kept .env has none", async () => {
    const vaultDir = makeVault()
    const targetDir = makeTargetDir()
    mkdirSync(targetDir, { recursive: true })
    writeFileSync(
      join(targetDir, ".env"),
      `VAULT_PATH=${vaultDir}\nPUBLIC_URL=http://localhost:8000\n`,
    )
    const scripted = createScriptedPrompts(keepEnvAnswers(vaultDir, targetDir))

    const exitCode = await runInit(
      { show: true },
      {
        prompts: scripted.prompts,
        ...terminalWithoutClipboard,
        docker: dockerDown,
        fetchFn: fetchNever,
      },
    )

    expect(exitCode).toBe(0)
    expect(scripted.prints).toEqual([expect.not.stringMatching(/[0-9a-f]{64}/)])
    expect(scripted.logs.at(-1)).toBe(authTokenTexts(targetDir).notStarted)
  })

  it("shows the kept .env's token with --show, not the one this run generated", async () => {
    const vaultDir = makeVault()
    const targetDir = makeTargetDir()
    mkdirSync(targetDir, { recursive: true })
    writeFileSync(
      join(targetDir, ".env"),
      `MCP_AUTH_TOKEN=existing\nVAULT_PATH=${vaultDir}\nPUBLIC_URL=http://localhost:8000\n`,
    )
    const scripted = createScriptedPrompts(keepEnvAnswers(vaultDir, targetDir))

    const exitCode = await runInit(
      { show: true },
      {
        prompts: scripted.prompts,
        ...terminalWithoutClipboard,
        docker: dockerDown,
        fetchFn: fetchNever,
      },
    )

    expect(exitCode).toBe(0)
    expect(scripted.prints).toEqual([
      expect.not.stringMatching(/[0-9a-f]{64}/),
      "Nothing copied. Your auth token:\n  existing",
    ])
  })

  it("gives no PUBLIC_URL warning for a picked port that was not written", async () => {
    const vaultDir = makeVault()
    const targetDir = makeTargetDir()
    mkdirSync(targetDir, { recursive: true })
    const existingEnv = `MCP_AUTH_TOKEN=existing\nVAULT_PATH=${vaultDir}\nPUBLIC_URL=https://vault.example.com\n`
    writeFileSync(join(targetDir, ".env"), existingEnv)
    const scripted = createScriptedPrompts([
      true, // re-run setup anyway
      ["PORT"], // change the host port
      "9000",
      false, // keep the existing file
      false, // don't start now
    ])

    const exitCode = await runInit(
      { mode: "local", vaultPath: vaultDir, dir: targetDir },
      {
        prompts: scripted.prompts,
        ...terminalWithoutClipboard,
        docker: dockerReadyEmptyHost,
        fetchFn: fetchNever,
      },
    )

    expect(exitCode).toBe(0)
    expect(scripted.asked).toContain(PORT_QUESTION)
    expect(readFileSync(join(targetDir, ".env"), "utf8")).toBe(existingEnv)
    expect(scripted.warnings).toEqual([])
  })

  it("polls health and prints URLs on the PORT from the .env on disk", async () => {
    const vaultDir = makeVault()
    const targetDir = makeTargetDir()
    mkdirSync(targetDir, { recursive: true })
    writeFileSync(
      join(targetDir, ".env"),
      `MCP_AUTH_TOKEN=existing\nVAULT_PATH=${vaultDir}\nPORT=9000\nPUBLIC_URL=http://localhost:9000\n`,
    )
    const scripted = createScriptedPrompts([
      ...keepEnvAnswers(vaultDir, targetDir),
      true, // start the server now
    ])
    const fetchedUrls: string[] = []
    const fetchRecorder: typeof fetch = async (url) => {
      fetchedUrls.push(String(url))
      return new Response(null, { status: 200 })
    }

    const exitCode = await runInit(
      {},
      {
        prompts: scripted.prompts,
        ...terminalWithClipboard,
        docker: dockerReadyEmptyHost,
        fetchFn: fetchRecorder,
      },
    )

    expect(exitCode).toBe(0)
    expect(fetchedUrls).toEqual(["http://127.0.0.1:9000/healthz"])
    expect(scripted.prints[0]).toContain("http://localhost:9000/mcp")
  })

  it("stops instead of starting a kept .env with no PUBLIC_URL, as start does", async () => {
    const vaultDir = makeVault()
    const targetDir = makeTargetDir()
    mkdirSync(targetDir, { recursive: true })
    writeFileSync(join(targetDir, ".env"), `MCP_AUTH_TOKEN=existing\nVAULT_PATH=${vaultDir}\n`)
    const scripted = createScriptedPrompts(keepEnvAnswers(vaultDir, targetDir))
    const recording = createRecordingDocker()

    const exitCode = await runInit(
      {},
      {
        prompts: scripted.prompts,
        ...terminalWithoutClipboard,
        docker: recording.docker,
        fetchFn: fetchNever,
      },
    )

    expect(exitCode).toBe(1)
    expect(scripted.errors).toEqual([
      `PUBLIC_URL is empty or missing — the server requires it. Fix it in ${targetDir}/.env.\n` +
        "Set this line:\n  PUBLIC_URL=http://localhost:8000",
    ])
    expect(recording.runParams).toEqual([])
    expect(scripted.prints).toEqual([])
  })

  it("mounts the kept file's vault folder, not this run's, as start does", async () => {
    const promptedVaultDir = makeVault()
    const keptVaultDir = makeVault()
    const targetDir = makeTargetDir()
    mkdirSync(targetDir, { recursive: true })
    writeFileSync(
      join(targetDir, ".env"),
      `MCP_AUTH_TOKEN=existing\nVAULT_PATH=${keptVaultDir}\nPUBLIC_URL=http://localhost:8000\n`,
    )
    const scripted = createScriptedPrompts([
      ...keepEnvAnswers(promptedVaultDir, targetDir),
      true, // start the server now
    ])
    const recording = createRecordingDocker()
    const fetchHealthy: typeof fetch = async () => {
      return new Response(null, { status: 200 })
    }

    const exitCode = await runInit(
      {},
      {
        prompts: scripted.prompts,
        ...terminalWithClipboard,
        docker: recording.docker,
        fetchFn: fetchHealthy,
      },
    )

    expect(exitCode).toBe(0)
    expect(recording.runParams.map(mountedVaultPath)).toEqual([keptVaultDir])
  })

  it("starts the mode the kept file holds, as start does", async () => {
    // No MCP_AUTH_TOKEN line, so the file is not one init wrote and the
    // local-over-remote guard lets the run continue.
    const vaultDir = makeVault()
    const targetDir = makeTargetDir()
    mkdirSync(targetDir, { recursive: true })
    writeFileSync(
      join(targetDir, ".env"),
      "OBSIDIAN_AUTH_TOKEN=t\nPUBLIC_URL=https://vault.example.com\n",
    )
    const scripted = createScriptedPrompts([
      ...keepEnvAnswers(vaultDir, targetDir),
      true, // start the server now
    ])
    const recording = createRecordingDocker()
    const fetchHealthy: typeof fetch = async () => {
      return new Response(null, { status: 200 })
    }

    const exitCode = await runInit(
      {},
      {
        prompts: scripted.prompts,
        ...terminalWithoutClipboard,
        docker: recording.docker,
        fetchFn: fetchHealthy,
      },
    )

    expect(exitCode).toBe(0)
    expect(
      recording.runParams.map((params) => ({
        mode: params.mode,
        hasVaultPath: Object.hasOwn(params, "vaultPath"),
      })),
    ).toEqual([{ mode: "remote", hasVaultPath: false }])
  })

  it("publishes on the kept file's BIND_ADDRESS and polls health there, as start does", async () => {
    const vaultDir = makeVault()
    const targetDir = makeTargetDir()
    mkdirSync(targetDir, { recursive: true })
    writeFileSync(
      join(targetDir, ".env"),
      `MCP_AUTH_TOKEN=existing\nVAULT_PATH=${vaultDir}\nBIND_ADDRESS=192.168.1.20\nPUBLIC_URL=https://vault.home.example\n`,
    )
    const scripted = createScriptedPrompts([
      ...keepEnvAnswers(vaultDir, targetDir),
      true, // start the server now
    ])
    const recording = createRecordingDocker()
    const fetchedUrls: string[] = []
    const fetchRecorder: typeof fetch = async (url) => {
      fetchedUrls.push(String(url))
      return new Response(null, { status: 200 })
    }

    const exitCode = await runInit(
      {},
      {
        prompts: scripted.prompts,
        ...terminalWithClipboard,
        docker: recording.docker,
        fetchFn: fetchRecorder,
      },
    )

    expect(exitCode).toBe(0)
    expect(recording.runParams.map((params) => params.bindAddress)).toEqual(["192.168.1.20"])
    expect(fetchedUrls).toEqual(["http://192.168.1.20:8000/healthz"])
  })

  it("prints the connect URLs from a kept file's https PUBLIC_URL, not localhost", async () => {
    const vaultDir = makeVault()
    const targetDir = makeTargetDir()
    mkdirSync(targetDir, { recursive: true })
    writeFileSync(
      join(targetDir, ".env"),
      `MCP_AUTH_TOKEN=existing\nVAULT_PATH=${vaultDir}\nBIND_ADDRESS=0.0.0.0\nPUBLIC_URL=https://vault.home.example\n`,
    )
    const scripted = createScriptedPrompts([
      ...keepEnvAnswers(vaultDir, targetDir),
      true, // start the server now
    ])
    const fetchHealthy: typeof fetch = async () => {
      return new Response(null, { status: 200 })
    }

    const exitCode = await runInit(
      {},
      {
        prompts: scripted.prompts,
        ...terminalWithClipboard,
        docker: dockerReadyEmptyHost,
        fetchFn: fetchHealthy,
      },
    )

    expect(exitCode).toBe(0)
    expect(scripted.prints[0]).toContain(
      "claude mcp add --scope user --transport http vault-cortex https://vault.home.example/mcp\n",
    )
    expect(scripted.prints[0]).not.toContain("localhost:8000")
  })
})

describe("runInit --vault-path flag in interactive mode", () => {
  it("surfaces an invalid flag path before falling back to the prompt", async () => {
    const vaultDir = makeVault()
    const targetDir = makeTargetDir()
    const missingPath = join(tmpdir(), "vault-cli-no-such-vault")
    const scripted = createScriptedPrompts([
      "local",
      vaultDir,
      targetDir,
      [], // no optional settings
    ])

    const exitCode = await runInit(
      { vaultPath: missingPath },
      {
        prompts: scripted.prompts,
        ...terminalWithoutClipboard,
        docker: dockerDown,
        fetchFn: fetchNever,
      },
    )

    expect(exitCode).toBe(0)
    expect(scripted.errors).toEqual([`--vault-path: Path does not exist: ${missingPath}.`])
    expect(scripted.asked).toEqual([
      "How do you want to run Vault Cortex?",
      "Path to your Obsidian vault:",
      "Where should I put the config files?",
      "Any optional settings to change? (press enter to skip)",
    ])
  })

  it("accepts a flag path without an .obsidian folder, asking nothing about it", async () => {
    const plainDir = makeTempDir("vault-cli-plain-")
    const targetDir = makeTargetDir()
    const scripted = createScriptedPrompts([
      "local",
      targetDir,
      [], // no optional settings
    ])

    const exitCode = await runInit(
      { vaultPath: plainDir },
      {
        prompts: scripted.prompts,
        ...terminalWithoutClipboard,
        docker: dockerDown,
        fetchFn: fetchNever,
      },
    )

    expect(exitCode).toBe(0)
    expect(scripted.errors).toEqual([])
    expect(scripted.asked).toEqual([
      "How do you want to run Vault Cortex?",
      "Where should I put the config files?",
      "Any optional settings to change? (press enter to skip)",
    ])
    expect(readActiveLines(targetDir, "VAULT_PATH")).toEqual([`VAULT_PATH=${plainDir}`])
  })
})

describe("runInit remote encryption password", () => {
  it("collects the vault password via the masked password prompt", async () => {
    const targetDir = makeTargetDir()
    const scripted = createScriptedPrompts([
      "https://vault.example.com",
      false, // decline auto-capture
      "MyVault",
      true, // vault uses end-to-end encryption
      "hunter2", // password (masked prompt)
      [], // no optional settings
      false, // don't start the server
    ])
    const exitCode = await runInit(
      { mode: "remote", dir: targetDir },
      {
        prompts: scripted.prompts,
        ...terminalWithoutClipboard,
        docker: dockerReadyEmptyHost,
        fetchFn: fetchNever,
      },
    )

    expect(exitCode).toBe(0)
    expect(scripted.asked).toEqual([
      "Public base URL clients will use to reach this server (no /mcp — it's added for you):",
      "Generate the token now?",
      "Exact name of your Obsidian vault (case-sensitive):",
      "Does your vault use end-to-end encryption?",
      "Vault encryption password:",
      "Any optional settings to change? (press enter to skip)",
      "Start the server now?",
    ])
    expect(readFileSync(join(targetDir, ".env"), "utf8")).toContain("VAULT_PASSWORD=hunter2\n")
  })
})

describe("runInit remote with a kept existing .env", () => {
  it("probes and displays the persisted PUBLIC_URL, not the prompted one", async () => {
    const targetDir = makeTargetDir()
    mkdirSync(targetDir, { recursive: true })
    // The kept file is what the server reads — its URL must win over the
    // prompt for both the probe and the connect message (mirrors PORT).
    writeFileSync(
      join(targetDir, ".env"),
      "MCP_AUTH_TOKEN=existing\n" +
        "OBSIDIAN_AUTH_TOKEN=persisted-tok\n" +
        "VAULT_NAME=MyVault\n" +
        "PUBLIC_URL=https://persisted.example.com\n",
    )
    const { fetchFn, fetchedUrls } = createObsidianAccountFetch("sync-token-xyz")
    const scripted = createScriptedPrompts([
      true, // existing deployment found — re-run setup anyway
      "https://prompted.example.com", // public URL prompt — differs from disk
      true, // generate the token now
      "user@example.com", // email
      "password", // password
      "0", // pick MyVault, the only listed vault
      [], // settings chooser — consented re-runs get the full setup
      false, // .env differs — keep the existing file
      true, // start the server now
    ])

    const exitCode = await runInit(
      { mode: "remote", dir: targetDir },
      {
        prompts: scripted.prompts,
        ...terminalWithClipboard,
        docker: dockerReadyEmptyHost,
        fetchFn,
      },
    )

    expect(exitCode).toBe(0)
    // The signin URL is first (auto-capture), then the vault listing, then
    // health + public URL probe.
    expect(fetchedUrls).toEqual([
      "https://api.obsidian.md/user/signin",
      "https://api.obsidian.md/vault/list",
      "http://127.0.0.1:8000/healthz",
      "https://persisted.example.com/healthz",
    ])
    expect(scripted.prints[0]).toContain("https://persisted.example.com/mcp")
    expect(scripted.prints[0]).not.toContain("prompted.example.com")
  })

  it("stops instead of starting a kept .env with no PUBLIC_URL, as start does", async () => {
    const targetDir = makeTargetDir()
    mkdirSync(targetDir, { recursive: true })
    writeFileSync(
      join(targetDir, ".env"),
      "MCP_AUTH_TOKEN=existing\nOBSIDIAN_AUTH_TOKEN=persisted-tok\nVAULT_NAME=MyVault\n",
    )
    const { fetchFn } = createObsidianAccountFetch("sync-token-xyz")
    const scripted = createScriptedPrompts([
      true, // existing deployment found — re-run setup anyway
      "https://prompted.example.com", // public URL
      true, // generate the token now
      "user@example.com", // email
      "password", // password
      "0", // pick MyVault, the only listed vault
      [], // no optional settings
      false, // .env differs — keep the existing file
      true, // start the server now
    ])
    const recording = createRecordingDocker()

    const exitCode = await runInit(
      { mode: "remote", dir: targetDir },
      { prompts: scripted.prompts, ...terminalWithoutClipboard, docker: recording.docker, fetchFn },
    )

    expect(exitCode).toBe(1)
    expect(scripted.errors).toEqual([
      `PUBLIC_URL is empty or missing — the server requires it. Fix it in ${targetDir}/.env.\n` +
        "Set it to the address your MCP clients reach this server at, for example:\n" +
        "  PUBLIC_URL=https://vault.example.com",
    ])
    expect(recording.runParams).toEqual([])
    expect(scripted.prints).toEqual([])
  })

  it("gives no PUBLIC_URL warning for a picked port that was not written", async () => {
    const targetDir = makeTargetDir()
    mkdirSync(targetDir, { recursive: true })
    const existingEnv =
      "MCP_AUTH_TOKEN=existing\nOBSIDIAN_AUTH_TOKEN=sync-token\nVAULT_NAME=MyVault\nPUBLIC_URL=https://vault.example.com\n"
    writeFileSync(join(targetDir, ".env"), existingEnv)
    const scripted = createScriptedPrompts([
      true, // re-run setup anyway
      "https://vault.example.com", // public URL
      false, // don't generate a new token
      "0", // pick MyVault, the only listed vault
      ["PORT"], // change the host port
      "9000",
      false, // keep the existing file
      false, // don't start now
    ])

    const exitCode = await runInit(
      { mode: "remote", dir: targetDir },
      {
        prompts: scripted.prompts,
        ...terminalWithoutClipboard,
        docker: dockerReadyEmptyHost,
        fetchFn: createObsidianAccountFetch("unused-sign-in-token").fetchFn,
      },
    )

    expect(exitCode).toBe(0)
    expect(scripted.asked).toContain(PORT_QUESTION)
    expect(readFileSync(join(targetDir, ".env"), "utf8")).toBe(existingEnv)
    expect(scripted.warnings).toEqual([])
  })

  /** Captures a Sync token this run, then keeps an existing .env that has none, and starts or not. */
  const runInitCapturingTokenThenKeepingEnv = async (params: {
    targetDir: string
    startsServer: boolean
  }): Promise<{ exitCode: number; scripted: ReturnType<typeof createScriptedPrompts> }> => {
    const { targetDir, startsServer } = params
    mkdirSync(targetDir, { recursive: true })
    writeFileSync(
      join(targetDir, ".env"),
      "MCP_AUTH_TOKEN=existing\n" +
        "OBSIDIAN_AUTH_TOKEN=\n" +
        "VAULT_NAME=MyVault\n" +
        "PUBLIC_URL=https://persisted.example.com\n",
    )
    // The kept .env has no token, so the :remote image serves its sign-in page.
    const { fetchFn } = createObsidianAccountFetch("sync-token-xyz", async () => {
      return Response.json({ ok: true, mode: "setup" })
    })
    const scripted = createScriptedPrompts([
      true, // existing deployment found — re-run setup anyway
      "https://prompted.example.com", // public URL
      true, // generate the token now
      "user@example.com", // email
      "password", // password
      "0", // pick MyVault, the only listed vault
      [], // no optional settings
      false, // .env differs — keep the existing file
      startsServer, // start the server now
    ])
    const exitCode = await runInit(
      { mode: "remote", dir: targetDir },
      {
        prompts: scripted.prompts,
        ...terminalWithoutClipboard,
        docker: dockerReadyEmptyHost,
        fetchFn,
      },
    )
    return { exitCode, scripted }
  }

  it("warns that this run's Sync token wasn't saved when the existing .env is kept", async () => {
    const targetDir = makeTargetDir()

    const { exitCode, scripted } = await runInitCapturingTokenThenKeepingEnv({
      targetDir,
      startsServer: true,
    })

    expect(exitCode).toBe(0)
    expect(scripted.warnings).toEqual([
      `The Sync token from this sign-in wasn't saved, because ${targetDir}/.env was kept. To add it, run:\n` +
        `  npx vault-cortex@latest get-sync-token --dir '${targetDir}'`,
    ])
  })

  it("points at the sign-in page when the kept file has no Sync token, despite this run's capture", async () => {
    const targetDir = makeTargetDir()

    const { exitCode, scripted } = await runInitCapturingTokenThenKeepingEnv({
      targetDir,
      startsServer: true,
    })

    expect(exitCode).toBe(0)
    expect(readFileSync(join(targetDir, ".env"), "utf8").split("\n")).toContain(
      "OBSIDIAN_AUTH_TOKEN=",
    )
    expect(scripted.prints[0]).toContain(
      "The server is running and waiting at its Obsidian Sync sign-in page.\n" +
        "Until it's signed in to Obsidian Sync, it shows a sign-in page instead of\n" +
        "syncing. Open the page:\n" +
        "  https://persisted.example.com\n" +
        "It asks for the auth token (MCP_AUTH_TOKEN in .env) and your Obsidian password,\n" +
        "and the server restarts itself when you finish.\n" +
        "Or sign in from this terminal:\n" +
        `  npx vault-cortex@latest get-sync-token --dir '${targetDir}'\n\n`,
    )
  })

  it("follows the start command with the sign-in steps when the kept file has no Sync token, despite this run's capture", async () => {
    const targetDir = makeTargetDir()

    const { exitCode, scripted } = await runInitCapturingTokenThenKeepingEnv({
      targetDir,
      startsServer: false,
    })

    expect(exitCode).toBe(0)
    expect(scripted.prints).toEqual([
      expect.stringContaining(
        `Start the server:\n  npx vault-cortex@latest start --dir '${targetDir}'\n` +
          "Until it's signed in to Obsidian Sync, it shows a sign-in page instead of\n",
      ),
    ])
  })

  it("gives the start command without sign-in steps when the kept file has a Sync token", async () => {
    const targetDir = makeTargetDir()
    mkdirSync(targetDir, { recursive: true })
    writeFileSync(
      join(targetDir, ".env"),
      "MCP_AUTH_TOKEN=existing\nOBSIDIAN_AUTH_TOKEN=sync-token\nVAULT_NAME=MyVault\nPUBLIC_URL=https://vault.example.com\n",
    )
    const scripted = createScriptedPrompts([
      true, // re-run setup anyway
      "https://vault.example.com", // public URL
      false, // don't generate a new token
      "0", // pick MyVault, the only listed vault
      [], // no optional settings
      false, // keep the existing file
      false, // don't start now
    ])

    const exitCode = await runInit(
      { mode: "remote", dir: targetDir },
      {
        prompts: scripted.prompts,
        ...terminalWithoutClipboard,
        docker: dockerReadyEmptyHost,
        fetchFn: createObsidianAccountFetch("unused-sign-in-token").fetchFn,
      },
    )

    expect(exitCode).toBe(0)
    expect(scripted.prints).toEqual([
      expect.stringContaining(
        `Start the server:\n  npx vault-cortex@latest start --dir '${targetDir}'\n\n`,
      ),
    ])
  })

  it("keeps the unwritten token of this run out of the connect message", async () => {
    const targetDir = makeTargetDir()

    const { exitCode, scripted } = await runInitCapturingTokenThenKeepingEnv({
      targetDir,
      startsServer: false,
    })

    expect(exitCode).toBe(0)
    expect(scripted.prints).toEqual([
      expect.stringContaining(
        `  Auth token: MCP_AUTH_TOKEN in ${targetDir}/.env\n\nAdd the URL above`,
      ),
    ])
    // The token this run made was never saved, so it must not appear.
    expect(scripted.prints).toEqual([expect.not.stringMatching(/[0-9a-f]{64}/)])
  })
})

describe("runInit sync-token auto-capture fallback", () => {
  it("logs get-sync-token guidance when capture fails", async () => {
    const targetDir = makeTargetDir()
    const fetchSigninError: typeof fetch = async () =>
      new Response(JSON.stringify({ error: "Invalid email or password" }), {
        status: 200,
        headers: { "Content-Type": "application/json" },
      })
    const scripted = createScriptedPrompts([
      "https://vault.example.com",
      true, // try to generate the token
      "user@example.com", // email
      "bad-password", // password
      "MyVault",
      false, // no encryption
      [], // no optional settings
      false, // don't start the server
    ])
    await runInit(
      { mode: "remote", dir: targetDir },
      {
        prompts: scripted.prompts,
        ...terminalWithoutClipboard,
        docker: dockerReadyEmptyHost,
        fetchFn: fetchSigninError,
      },
    )

    expect(scripted.warnings).toEqual(["Could not sign in: Invalid email or password"])
    expect(readFileSync(join(targetDir, ".env"), "utf8")).toMatch(/^OBSIDIAN_AUTH_TOKEN=$/m)
    expect(scripted.logs).toEqual([
      "Your server needs an Obsidian Sync token to access your vault.\n" +
        "You can sign in to your Obsidian account now to generate one.",
      "No Sync token to save in .env — if the server asks for a sign-in, the steps printed at the end say how, or add a token with:\n" +
        `  npx vault-cortex@latest get-sync-token --dir '${targetDir}'`,
      `${targetDir}/.env — created`,
      "Generated MCP auth token (saved to .env).",
      authTokenTexts(targetDir).notStarted,
    ])
  })
})

describe("runInit guided optional settings", () => {
  it("applies picked settings to the written .env (toggle off + port change)", async () => {
    const vaultDir = makeVault()
    const targetDir = makeTargetDir()
    const scripted = createScriptedPrompts([
      "local",
      vaultDir,
      targetDir,
      ["MEMORY_ENABLED", "PORT"], // picked in the chooser
      false, // disable the memory layer
      "9000", // host port
    ])

    const exitCode = await runInit(
      {},
      {
        prompts: scripted.prompts,
        ...terminalWithoutClipboard,
        docker: dockerDown,
        fetchFn: fetchNever,
      },
    )

    expect(exitCode).toBe(0)
    const envLines = readFileSync(join(targetDir, ".env"), "utf8").split("\n")
    expect(envLines).toContain("MEMORY_ENABLED=false")
    // The default line must be replaced, not left behind next to an append.
    expect(envLines).not.toContain("MEMORY_ENABLED=true")
    expect(envLines).toContain("PORT=9000")
    // The derived PUBLIC_URL (the OAuth issuer) follows the port change —
    // otherwise discovery metadata would point at a dead port.
    expect(envLines).toContain("PUBLIC_URL=http://localhost:9000")
    expect(envLines).not.toContain("PUBLIC_URL=http://localhost:8000")
    // The connect message reads PORT from the .env on disk, so the chosen
    // port must flow through to the printed URLs.
    expect(scripted.prints[0]).toContain("http://localhost:9000/mcp")
  })

  it("turns upload links on in the generated .env, replacing the default line", async () => {
    const vaultDir = makeVault()
    const targetDir = makeTargetDir()
    const scripted = createScriptedPrompts([
      "local",
      vaultDir,
      targetDir,
      ["UPLOAD_LINKS_ENABLED"], // picked in the chooser
      true, // enable upload links
    ])

    const exitCode = await runInit(
      {},
      {
        prompts: scripted.prompts,
        ...terminalWithoutClipboard,
        docker: dockerDown,
        fetchFn: fetchNever,
      },
    )

    expect(exitCode).toBe(0)
    expect(readActiveLines(targetDir, "UPLOAD_LINKS_ENABLED")).toEqual([
      "UPLOAD_LINKS_ENABLED=true",
    ])
  })

  it("uncomments the TZ line when the timezone is picked", async () => {
    const vaultDir = makeVault()
    const targetDir = makeTargetDir()
    const scripted = createScriptedPrompts([
      "local",
      vaultDir,
      targetDir,
      ["TZ"],
      "America/Toronto",
    ])

    const exitCode = await runInit(
      {},
      {
        prompts: scripted.prompts,
        ...terminalWithoutClipboard,
        docker: dockerDown,
        fetchFn: fetchNever,
      },
    )

    expect(exitCode).toBe(0)
    const envLines = readFileSync(join(targetDir, ".env"), "utf8").split("\n")
    expect(envLines).toContain("TZ=America/Toronto")
    expect(envLines).not.toContain("# TZ=America/New_York")
  })

  it("re-prompts on an invalid port until a valid one is given", async () => {
    const vaultDir = makeVault()
    const targetDir = makeTargetDir()
    const scripted = createScriptedPrompts([
      "local",
      vaultDir,
      targetDir,
      ["PORT"],
      "not-a-port", // rejected
      "70000", // out of range — rejected
      "9000", // accepted
    ])

    const exitCode = await runInit(
      {},
      {
        prompts: scripted.prompts,
        ...terminalWithoutClipboard,
        docker: dockerDown,
        fetchFn: fetchNever,
      },
    )

    expect(exitCode).toBe(0)
    expect(scripted.errors).toEqual([
      "PORT must be a whole number between 1 and 65535, with no leading zero.",
      "PORT must be a whole number between 1 and 65535, with no leading zero.",
    ])
    expect(readFileSync(join(targetDir, ".env"), "utf8").split("\n")).toContain("PORT=9000")
  })

  it("offers the settings chooser on a consented re-init over an existing .env", async () => {
    const vaultDir = makeVault()
    const targetDir = makeTargetDir()
    mkdirSync(targetDir, { recursive: true })
    const existingEnv = `MCP_AUTH_TOKEN=existing\nVAULT_PATH=${vaultDir}\nPUBLIC_URL=http://localhost:8000\n`
    writeFileSync(join(targetDir, ".env"), existingEnv)
    const scripted = createScriptedPrompts([
      "local",
      vaultDir,
      targetDir,
      true, // existing deployment found — re-run setup anyway
      [], // settings chooser — offered because the re-run was consented
      false, // .env differs — keep the existing file
    ])

    const exitCode = await runInit(
      {},
      {
        prompts: scripted.prompts,
        ...terminalWithoutClipboard,
        docker: dockerDown,
        fetchFn: fetchNever,
      },
    )

    expect(exitCode).toBe(0)
    // "Yes, re-run setup" means the full setup — the chooser included, in
    // its usual position, with no extra questions around it.
    expect(scripted.asked).toEqual([
      "How do you want to run Vault Cortex?",
      "Path to your Obsidian vault:",
      "Where should I put the config files?",
      "Re-run setup for this directory anyway?",
      "Any optional settings to change? (press enter to skip)",
      ".env already exists and differs — overwrite?",
    ])
    // Keeping at the conflict prompt still protects the file (the write
    // report states the discard); no configure-pointer log remains.
    expect(readFileSync(join(targetDir, ".env"), "utf8")).toBe(existingEnv)
  })

  it("applies chooser answers when a consented re-init overwrites the existing .env", async () => {
    const vaultDir = makeVault()
    const targetDir = makeTargetDir()
    mkdirSync(targetDir, { recursive: true })
    writeFileSync(join(targetDir, ".env"), "MCP_AUTH_TOKEN=existing\n")
    const scripted = createScriptedPrompts([
      "local",
      vaultDir,
      targetDir,
      true, // existing deployment found — re-run setup anyway
      ["TZ"], // pick the timezone setting in the chooser
      "America/Toronto", // its value
      true, // .env differs — overwrite with the regenerated file
    ])

    const exitCode = await runInit(
      {},
      {
        prompts: scripted.prompts,
        ...terminalWithoutClipboard,
        docker: dockerDown,
        fetchFn: fetchNever,
      },
    )

    expect(exitCode).toBe(0)
    const envContent = readFileSync(join(targetDir, ".env"), "utf8")
    // The chooser's answer landed in the overwritten file as a live line
    // (line-exact: a commented-out `# TZ=...` must not pass) — the
    // motivation for offering the chooser on consented re-inits.
    expect(envContent.split("\n")).toContain("TZ=America/Toronto")
    expect(envContent).not.toContain("MCP_AUTH_TOKEN=existing")
  })

  it("warns when a port picked in the remote flow leaves the typed PUBLIC_URL as it was", async () => {
    const targetDir = makeTargetDir()
    const scripted = createScriptedPrompts([
      "https://vault.example.com", // public URL
      false, // don't generate the token now
      "MyVault", // vault name
      false, // no end-to-end encryption
      ["PORT"], // change the host port
      "9000",
      false, // don't start now
    ])

    const exitCode = await runInit(
      { mode: "remote", dir: targetDir },
      {
        prompts: scripted.prompts,
        ...terminalWithoutClipboard,
        docker: dockerReadyEmptyHost,
        fetchFn: fetchNever,
      },
    )

    expect(exitCode).toBe(0)
    expect(readIdentityLines(targetDir)).toEqual([
      "PUBLIC_URL=https://vault.example.com",
      "INSTANCE_NAME=vault-cortex",
      "PORT=9000",
      "DEVICE_NAME=vault-cortex",
    ])
    expect(scripted.warnings).toEqual([
      "PORT changed — make sure PUBLIC_URL (https://vault.example.com) still reaches the server.",
    ])
  })

  it("writes the chosen SYNC_MODE in the remote flow", async () => {
    const targetDir = makeTargetDir()
    const scripted = createScriptedPrompts([
      "https://vault.example.com",
      false, // don't generate the token now (declined auto-capture)
      "MyVault",
      false, // no encryption
      ["SYNC_MODE"],
      "pull-only",
    ])

    const exitCode = await runInit(
      { mode: "remote", dir: targetDir },
      {
        prompts: scripted.prompts,
        ...terminalWithoutClipboard,
        docker: dockerDown,
        fetchFn: fetchNever,
      },
    )

    expect(exitCode).toBe(0)
    // --mode remote skips the mode select, so this is the flow's only select.
    // The option list itself is pinned in optional-settings.test.ts.
    const selectsAsked = scripted.selectCalls.map(({ message, initialValue }) => ({
      message,
      initialValue,
    }))
    expect(selectsAsked).toEqual([
      {
        message: "Obsidian Sync direction:",
        initialValue: "bidirectional",
      },
    ])
    expect(readFileSync(join(targetDir, ".env"), "utf8").split("\n")).toContain(
      "SYNC_MODE=pull-only",
    )
  })
})

describe("runInit health-timeout returns starting status", () => {
  it("shows 'starting in the background' when the local health check times out", async () => {
    const vaultDir = makeVault()
    const targetDir = makeTargetDir()
    const scripted = createScriptedPrompts([
      "local",
      vaultDir,
      targetDir,
      [], // no optional settings
      true, // start the server now
    ])

    const exitCode = await runOnFakeTimers(() => {
      return runInit(
        {},
        {
          prompts: scripted.prompts,
          ...terminalWithoutClipboard,
          docker: dockerReadyEmptyHost,
          fetchFn: fetchNever,
        },
      )
    })

    expect(exitCode).toBe(0)
    // The connect message must show the "starting" copy, not "Start the server:".
    expect(scripted.prints[0]).toContain("starting in the background")
    expect(scripted.prints[0]).not.toContain("Start the server:")
  })

  it("skips the public URL probe when the remote health check times out", async () => {
    const targetDir = makeTargetDir()
    const fetchedUrls: string[] = []
    const { fetchFn } = createObsidianAccountFetch("sync-token-xyz", async (requestUrl) => {
      // The server never answers, so the health wait runs out.
      fetchedUrls.push(requestUrl)
      throw new Error("ECONNREFUSED")
    })
    const scripted = createScriptedPrompts([
      "https://vault.example.com", // public URL
      true, // generate the token now
      "user@example.com", // email
      "password", // password
      "0", // pick MyVault, the only listed vault
      [], // no optional settings
      true, // start the server now
    ])

    const exitCode = await runOnFakeTimers(() => {
      return runInit(
        { mode: "remote", dir: targetDir },
        {
          prompts: scripted.prompts,
          ...terminalWithoutClipboard,
          docker: dockerReadyEmptyHost,
          fetchFn,
        },
      )
    })

    expect(exitCode).toBe(0)
    // The public URL probe only runs once the server answers, so every
    // request after the Obsidian API calls went to the local health URL.
    expect([...new Set(fetchedUrls)]).toEqual(["http://127.0.0.1:8000/healthz"])
    // The connect message must show "starting", not the running or not-started copy.
    expect(scripted.prints[0]).toContain("starting in the background")
    expect(scripted.prints[0]).not.toContain("Start the server:")
    expect(scripted.prints[0]).not.toContain("The server is running.")
  })
})

// ── Instance names ────────────────────────────────────────────────────────────

/** A running daemon on a host where these container and volume names already exist. */
const dockerWithExisting = (existingNames: ReadonlyArray<string>): DockerRunner => {
  return {
    ...dockerDaemonOnly,
    lookUpInstallContainer: (instanceName) => {
      return existingNames.includes(instanceName)
        ? { kind: "found", container: cliContainer(instanceName, { id: instanceName }) }
        : { kind: "none" }
    },
    lookUpComposeProjectReading: () => "none",
    publishedHostPorts: () => [],
    listVolumeNames: () => existingNames,
  }
}

/** dockerWithExisting, plus host ports other containers publish. */
const dockerWithPorts = (params: {
  existingNames: ReadonlyArray<string>
  publishedPorts: ReadonlyArray<readonly [number, string]>
}): DockerRunner => {
  return {
    ...dockerWithExisting(params.existingNames),
    publishedHostPorts: () => {
      return params.publishedPorts.map(([hostPort, containerName]) => {
        return { hostPort, containerName, hostAddress: "", protocol: "tcp", running: true }
      })
    },
  }
}

/** One container publishing every host port from 8000 to 65535, so no port from the default up is free. */
const everyPortFromDefaultTaken = (): Array<readonly [number, string]> => {
  return Array.from({ length: 65535 - 8000 + 1 }, (_, offset) => [8000 + offset, "ranged"] as const)
}

const IDENTITY_KEYS = ["PUBLIC_URL", "INSTANCE_NAME", "PORT", "DEVICE_NAME"]

/**
 * Every active identity line in the written .env, in file order. The file also
 * holds a random token, so these lines stand in for the whole file; listing
 * them all catches a duplicate or leftover default line.
 */
const readIdentityLines = (targetDir: string): string[] => {
  return readEnvLines(targetDir).filter((line) => {
    return IDENTITY_KEYS.some((key) => line.startsWith(`${key}=`))
  })
}

const IN_USE_QUESTION =
  'An install named "vault-cortex" already exists on this machine (its container or data volumes are here).\n' +
  "To use that install instead, press Ctrl-C and use its folder: --dir for a CLI install, docker compose there for a Compose install.\n" +
  "A CLI install's folder is where its .env is: by default vault-cortex inside the folder you first ran init from.\n" +
  "What should this install do?"
const NAME_QUESTION = "Name for this install (lowercase letters, digits, - and _):"
const PORT_QUESTION = "Host port for the server:"
const nameCheckSkippedWarning = (instanceName: string): string => {
  return (
    `Docker didn't answer, so init couldn't check whether another install on this machine already uses the name "${instanceName}".\n` +
    "If one does, give this install its own INSTANCE_NAME and PORT in its .env before you start it."
  )
}
const REPLACE_START_QUESTION =
  'Start the server now? This stops and replaces the existing "vault-cortex" container. Its data volumes are kept.'

describe("runInit when the instance name is already in use", () => {
  it("gives a local install its own name and port, with PUBLIC_URL on that port", async () => {
    const vaultDir = makeVault()
    const targetDir = makeTargetDir()
    const scripted = createScriptedPrompts([
      "own-name",
      "work",
      "8001",
      [], // no optional settings
      false, // don't start now
    ])

    const exitCode = await runInit(
      { mode: "local", vaultPath: vaultDir, dir: targetDir },
      {
        prompts: scripted.prompts,
        ...terminalWithoutClipboard,
        docker: dockerWithPorts({
          existingNames: ["vault-cortex"],
          publishedPorts: [[8000, "vault-cortex"]],
        }),
        fetchFn: fetchNever,
      },
    )

    expect(exitCode).toBe(0)
    expect(scripted.asked).toEqual([
      IN_USE_QUESTION,
      NAME_QUESTION,
      PORT_QUESTION,
      "Any optional settings to change? (press enter to skip)",
      "Start the server now?",
    ])
    // The install using the default name publishes port 8000.
    expect(scripted.textCalls[1]).toEqual({
      message: PORT_QUESTION,
      defaultValue: "8001",
      placeholder: "8001",
    })
    expect(readIdentityLines(targetDir)).toEqual([
      "PUBLIC_URL=http://localhost:8001",
      "INSTANCE_NAME=work",
      "PORT=8001",
    ])
    // The chooser reads the identity, so a picked Host port starts from 8001.
    const portOption = scripted.multiselectCalls[0].options.find(
      (option) => option.value === "PORT",
    )
    expect(portOption?.hint).toBe("PORT · currently 8001")
    expect(scripted.prints[0]).toContain(
      "claude mcp add --scope user --transport http work http://localhost:8001/mcp\n",
    )
  })

  it("gives a remote install its own name, port and device name before asking the URL", async () => {
    const targetDir = makeTargetDir()
    const scripted = createScriptedPrompts([
      "own-name",
      "work",
      "8001",
      "https://work.example.com", // public URL
      false, // don't generate the token now
      "Work", // vault name
      false, // no encryption
      [], // no optional settings
      false, // don't start the server
    ])

    const exitCode = await runInit(
      { mode: "remote", dir: targetDir },
      {
        prompts: scripted.prompts,
        ...terminalWithoutClipboard,
        docker: dockerWithExisting(["vault-cortex"]),
        fetchFn: fetchNever,
      },
    )

    expect(exitCode).toBe(0)
    expect(scripted.asked.slice(0, 4)).toEqual([
      IN_USE_QUESTION,
      NAME_QUESTION,
      PORT_QUESTION,
      "Public base URL clients will use to reach this server (no /mcp — it's added for you):",
    ])
    expect(readIdentityLines(targetDir)).toEqual([
      "PUBLIC_URL=https://work.example.com",
      "INSTANCE_NAME=work",
      "PORT=8001",
      "DEVICE_NAME=work",
    ])
  })

  it("gives a remote install the device name of a free --instance-name", async () => {
    const targetDir = makeTargetDir()
    const scripted = createScriptedPrompts([
      "https://work.example.com", // public URL
      false, // don't generate the token now
      "Work", // vault name
      false, // no encryption
      [], // no optional settings
      false, // don't start the server
    ])

    const exitCode = await runInit(
      { mode: "remote", dir: targetDir, instanceName: "work", port: "8001" },
      {
        prompts: scripted.prompts,
        ...terminalWithoutClipboard,
        docker: dockerWithExisting(["vault-cortex"]),
        fetchFn: fetchNever,
      },
    )

    expect(exitCode).toBe(0)
    expect(scripted.asked).toEqual([
      "Public base URL clients will use to reach this server (no /mcp — it's added for you):",
      "Generate the token now?",
      "Exact name of your Obsidian vault (case-sensitive):",
      "Does your vault use end-to-end encryption?",
      "Any optional settings to change? (press enter to skip)",
      "Start the server now?",
    ])
    expect(readIdentityLines(targetDir)).toEqual([
      "PUBLIC_URL=https://work.example.com",
      "INSTANCE_NAME=work",
      "PORT=8001",
      "DEVICE_NAME=work",
    ])
  })

  it("offers the first free port and asks again for one another container publishes", async () => {
    const vaultDir = makeVault()
    const targetDir = makeTargetDir()
    const scripted = createScriptedPrompts([
      "own-name",
      "second",
      "8001", // taken by the "work" container
      "8003",
      [], // no optional settings
      false, // don't start now
    ])

    const exitCode = await runInit(
      { mode: "local", vaultPath: vaultDir, dir: targetDir },
      {
        prompts: scripted.prompts,
        ...terminalWithoutClipboard,
        docker: dockerWithPorts({
          existingNames: ["vault-cortex"],
          publishedPorts: [
            [8000, "vault-cortex"],
            [8001, "work"],
          ],
        }),
        fetchFn: fetchNever,
      },
    )

    expect(exitCode).toBe(0)
    expect(scripted.textCalls[1]).toEqual({
      message: PORT_QUESTION,
      defaultValue: "8002",
      placeholder: "8002",
    })
    expect(scripted.errors).toEqual([
      'Port 8001 is already used by the "work" container on this machine. Pick another port.',
    ])
    expect(readIdentityLines(targetDir)).toEqual([
      "PUBLIC_URL=http://localhost:8003",
      "INSTANCE_NAME=second",
      "PORT=8003",
    ])
  })

  it("suggests a free port after the answer is one another container publishes", async () => {
    const vaultDir = makeVault()
    const targetDir = makeTargetDir()
    const scripted = createScriptedPrompts([
      "own-name",
      "second",
      "9000", // the --port suggestion, taken by "other-app"
      "8001",
      [], // no optional settings
      false, // don't start now
    ])

    const exitCode = await runInit(
      { mode: "local", vaultPath: vaultDir, dir: targetDir, port: "9000" },
      {
        prompts: scripted.prompts,
        ...terminalWithoutClipboard,
        docker: dockerWithPorts({
          existingNames: ["vault-cortex"],
          publishedPorts: [
            [8000, "vault-cortex"],
            [9000, "other-app"],
          ],
        }),
        fetchFn: fetchNever,
      },
    )

    expect(exitCode).toBe(0)
    expect(scripted.textCalls.slice(1)).toEqual([
      { message: PORT_QUESTION, defaultValue: "9000", placeholder: "9000" },
      { message: PORT_QUESTION, defaultValue: "8001", placeholder: "8001" },
    ])
    expect(scripted.errors).toEqual([
      'Port 9000 is already used by the "other-app" container on this machine. Pick another port.',
    ])
  })

  it("suggests the first free port for a reuse when another container publishes the default port", async () => {
    const vaultDir = makeVault()
    const targetDir = makeTargetDir()
    const scripted = createScriptedPrompts(["reuse", "8001", [], false])

    const exitCode = await runInit(
      { mode: "local", vaultPath: vaultDir, dir: targetDir },
      {
        prompts: scripted.prompts,
        ...terminalWithoutClipboard,
        docker: dockerWithPorts({
          existingNames: ["vault-cortex"],
          publishedPorts: [[8000, "other-app"]],
        }),
        fetchFn: fetchNever,
      },
    )

    expect(exitCode).toBe(0)
    expect(scripted.textCalls).toEqual([
      { message: PORT_QUESTION, defaultValue: "8001", placeholder: "8001" },
    ])
    expect(scripted.errors).toEqual([])
  })

  it("asks again when a re-run's --port is one another container publishes", async () => {
    const vaultDir = makeVault()
    const targetDir = makeTargetDir()
    mkdirSync(targetDir, { recursive: true })
    writeFileSync(
      join(targetDir, ".env"),
      `MCP_AUTH_TOKEN=old\nVAULT_PATH=${vaultDir}\nINSTANCE_NAME=work\nPORT=8001\n`,
    )
    const scripted = createScriptedPrompts([
      true, // re-run setup
      "8001", // the install's own port
      [], // no optional settings
      true, // overwrite .env
      false, // don't start now
    ])

    const exitCode = await runInit(
      { mode: "local", vaultPath: vaultDir, dir: targetDir, port: "9000" },
      {
        prompts: scripted.prompts,
        ...terminalWithoutClipboard,
        docker: dockerWithPorts({
          existingNames: ["work"],
          publishedPorts: [
            [8001, "work"],
            [9000, "other-app"],
          ],
        }),
        fetchFn: fetchNever,
      },
    )

    expect(exitCode).toBe(0)
    expect(scripted.warnings).toEqual([
      'Port 9000 is already used by the "other-app" container on this machine.',
    ])
    expect(scripted.textCalls).toEqual([
      { message: PORT_QUESTION, defaultValue: "8000", placeholder: "8000" },
    ])
    expect(readIdentityLines(targetDir)).toEqual([
      "PUBLIC_URL=http://localhost:8001",
      "INSTANCE_NAME=work",
      "PORT=8001",
    ])
  })

  it("stops --yes on a re-run whose --port another container publishes, before writing", async () => {
    const vaultDir = makeVault()
    const targetDir = makeTargetDir()
    mkdirSync(targetDir, { recursive: true })
    const existingEnv = `MCP_AUTH_TOKEN=old\nVAULT_PATH=${vaultDir}\nINSTANCE_NAME=work\nPORT=8001\n`
    writeFileSync(join(targetDir, ".env"), existingEnv)
    const scripted = createScriptedPrompts([])

    const exitCode = await runInit(
      { vaultPath: vaultDir, dir: targetDir, port: "9000", yes: true },
      {
        prompts: scripted.prompts,
        ...terminalWithoutClipboard,
        docker: dockerWithPorts({
          existingNames: ["work"],
          publishedPorts: [[9000, "other-app"]],
        }),
        fetchFn: fetchNever,
      },
    )

    expect(exitCode).toBe(1)
    expect(scripted.errors).toEqual([
      'Port 9000 is already used by the "other-app" container on this machine. Re-run with a free port, such as --port 8000.',
    ])
    expect(readFileSync(join(targetDir, ".env"), "utf8")).toBe(existingEnv)
  })

  it("asks again when the port picked in the optional settings is one another container publishes", async () => {
    const vaultDir = makeVault()
    const targetDir = makeTargetDir()
    const scripted = createScriptedPrompts([
      ["PORT"],
      "9000", // taken by "other-app"
      "8001",
      false, // don't start now
    ])

    const exitCode = await runInit(
      { mode: "local", vaultPath: vaultDir, dir: targetDir },
      {
        prompts: scripted.prompts,
        ...terminalWithoutClipboard,
        docker: dockerWithPorts({ existingNames: [], publishedPorts: [[9000, "other-app"]] }),
        fetchFn: fetchNever,
      },
    )

    expect(exitCode).toBe(0)
    expect(scripted.textCalls).toEqual([
      { message: PORT_QUESTION, defaultValue: "8000", placeholder: "8000" },
      { message: PORT_QUESTION, defaultValue: "8000", placeholder: "8000" },
    ])
    expect(scripted.errors).toEqual([
      'Port 9000 is already used by the "other-app" container on this machine. Pick another port.',
    ])
    expect(readIdentityLines(targetDir)).toEqual([
      "PUBLIC_URL=http://localhost:8001",
      "INSTANCE_NAME=vault-cortex",
      "PORT=8001",
    ])
  })

  it("lets a reuse keep the port the reused install's own container publishes", async () => {
    const vaultDir = makeVault()
    const targetDir = makeTargetDir()
    const scripted = createScriptedPrompts(["reuse", "8001", [], false])

    const exitCode = await runInit(
      { mode: "local", vaultPath: vaultDir, dir: targetDir },
      {
        prompts: scripted.prompts,
        ...terminalWithoutClipboard,
        docker: dockerWithPorts({
          existingNames: ["vault-cortex"],
          publishedPorts: [[8001, "vault-cortex"]],
        }),
        fetchFn: fetchNever,
      },
    )

    expect(exitCode).toBe(0)
    expect(scripted.errors).toEqual([])
    expect(readIdentityLines(targetDir)).toEqual([
      "PUBLIC_URL=http://localhost:8001",
      "INSTANCE_NAME=vault-cortex",
      "PORT=8001",
    ])
  })

  it.each([
    { label: "the default port", port: "8000" },
    { label: "another port", port: "8001" },
  ])("asks the port of the install whose data is reused, and writes $label", async ({ port }) => {
    const vaultDir = makeVault()
    const targetDir = makeTargetDir()
    const scripted = createScriptedPrompts(["reuse", port, [], false])

    const exitCode = await runInit(
      { mode: "local", vaultPath: vaultDir, dir: targetDir },
      {
        prompts: scripted.prompts,
        ...terminalWithoutClipboard,
        docker: dockerWithExisting(["vault-cortex"]),
        fetchFn: fetchNever,
      },
    )

    expect(exitCode).toBe(0)
    expect(scripted.asked).toEqual([
      IN_USE_QUESTION,
      PORT_QUESTION,
      "Any optional settings to change? (press enter to skip)",
      REPLACE_START_QUESTION,
    ])
    expect(readIdentityLines(targetDir)).toEqual([
      `PUBLIC_URL=http://localhost:${port}`,
      "INSTANCE_NAME=vault-cortex",
      `PORT=${port}`,
    ])
  })

  it("logs no --instance-name reuse line when the user picks reuse at the prompt", async () => {
    const vaultDir = makeVault()
    const targetDir = makeTargetDir()
    const scripted = createScriptedPrompts(["reuse", "8000", [], false])

    const exitCode = await runInit(
      { mode: "local", vaultPath: vaultDir, dir: targetDir },
      {
        prompts: scripted.prompts,
        ...terminalWithoutClipboard,
        docker: dockerWithExisting(["vault-cortex"]),
        fetchFn: fetchNever,
      },
    )

    expect(exitCode).toBe(0)
    expect(scripted.logs).toEqual([
      `${targetDir}/.env — created`,
      "Generated MCP auth token (saved to .env).",
      authTokenTexts(targetDir).notStarted,
    ])
  })

  it("asks the port when --instance-name reuses an install without --yes or --port", async () => {
    const vaultDir = makeVault()
    const targetDir = makeTargetDir()
    const scripted = createScriptedPrompts(["8002", [], false])

    const exitCode = await runInit(
      { mode: "local", vaultPath: vaultDir, dir: targetDir, instanceName: "work" },
      {
        prompts: scripted.prompts,
        ...terminalWithoutClipboard,
        docker: dockerWithExisting(["work"]),
        fetchFn: fetchNever,
      },
    )

    expect(exitCode).toBe(0)
    expect(scripted.asked).toEqual([
      PORT_QUESTION,
      "Any optional settings to change? (press enter to skip)",
      'Start the server now? This stops and replaces the existing "work" container. Its data volumes are kept.',
    ])
    expect(readIdentityLines(targetDir)).toEqual([
      "PUBLIC_URL=http://localhost:8002",
      "INSTANCE_NAME=work",
      "PORT=8002",
    ])
  })

  it("replaces the existing container when the user reuses its data and starts now", async () => {
    const vaultDir = makeVault()
    const targetDir = makeTargetDir()
    const scripted = createScriptedPrompts(["reuse", "8000", [], true])
    const recording = createRecordingDocker()

    const exitCode = await runInit(
      { mode: "local", vaultPath: vaultDir, dir: targetDir },
      {
        prompts: scripted.prompts,
        ...terminalWithClipboard,
        docker: recording.docker,
        fetchFn: fetchOk,
      },
    )

    expect(exitCode).toBe(0)
    expect(scripted.asked.at(-1)).toBe(REPLACE_START_QUESTION)
    expect(recording.calls).toEqual([
      "inspect:vault-cortex",
      "inspect:vault-cortex",
      "rm:vault-cortex",
      "run:vault-cortex",
    ])
  })

  it("starts nothing when the existing container can't be removed", async () => {
    const vaultDir = makeVault()
    const targetDir = makeTargetDir()
    const scripted = createScriptedPrompts(["reuse", "8000", [], true])
    const recording = createRecordingDocker()
    const docker: DockerRunner = { ...recording.docker, stopAndRemoveContainer: () => false }

    const exitCode = await runInit(
      { mode: "local", vaultPath: vaultDir, dir: targetDir },
      { prompts: scripted.prompts, ...terminalWithoutClipboard, docker, fetchFn: fetchNever },
    )

    expect(exitCode).toBe(0)
    expect(scripted.errors).toEqual([
      "Could not remove the container — check: docker rm -f vault-cortex",
    ])
    expect(recording.calls).toEqual(["inspect:vault-cortex", "inspect:vault-cortex"])
  })

  it("asks for a new name, without offering reuse, when another app's container holds the default name", async () => {
    const vaultDir = makeVault()
    const targetDir = makeTargetDir()
    const scripted = createScriptedPrompts([
      "work",
      "8001",
      [], // no optional settings
      false, // don't start now
    ])
    const docker: DockerRunner = {
      ...dockerWithExisting([]),
      lookUpInstallContainer: (instanceName) => {
        return instanceName === "vault-cortex"
          ? { kind: "found", container: cliContainer(instanceName, { image: "postgres:16" }) }
          : { kind: "none" }
      },
    }

    const exitCode = await runInit(
      { mode: "local", vaultPath: vaultDir, dir: targetDir },
      { prompts: scripted.prompts, ...terminalWithoutClipboard, docker, fetchFn: fetchNever },
    )

    expect(exitCode).toBe(0)
    expect(scripted.asked).toEqual([
      NAME_QUESTION,
      PORT_QUESTION,
      "Any optional settings to change? (press enter to skip)",
      "Start the server now?",
    ])
    expect(scripted.warnings).toEqual([
      'A container named "vault-cortex" runs postgres:16, not Vault Cortex, so this install needs another name.',
    ])
    expect(readIdentityLines(targetDir)).toEqual([
      "PUBLIC_URL=http://localhost:8001",
      "INSTANCE_NAME=work",
      "PORT=8001",
    ])
  })

  it("stops --instance-name when another app's container holds that name", async () => {
    const vaultDir = makeVault()
    const targetDir = makeTargetDir()
    const scripted = createScriptedPrompts()
    const docker: DockerRunner = {
      ...dockerWithExisting([]),
      lookUpInstallContainer: (instanceName) => {
        return instanceName === "work"
          ? { kind: "found", container: cliContainer(instanceName, { image: "postgres:16" }) }
          : { kind: "none" }
      },
    }

    const exitCode = await runInit(
      { mode: "local", vaultPath: vaultDir, dir: targetDir, yes: true, instanceName: "work" },
      { prompts: scripted.prompts, ...terminalWithoutClipboard, docker, fetchFn: fetchNever },
    )

    expect(exitCode).toBe(1)
    expect(scripted.errors).toEqual([
      'A container named "work" runs postgres:16, not Vault Cortex, so this install needs another name. Re-run with --instance-name and a name no other container uses.',
    ])
    expect(existsSync(join(targetDir, ".env"))).toBe(false)
  })

  it("leaves a re-run's container that runs another image in place and does not offer to start", async () => {
    const vaultDir = makeVault()
    const targetDir = makeTargetDir()
    mkdirSync(targetDir, { recursive: true })
    writeFileSync(
      join(targetDir, ".env"),
      `MCP_AUTH_TOKEN=old\nVAULT_PATH=${vaultDir}\nPUBLIC_URL=http://localhost:8001\nINSTANCE_NAME=work\nPORT=8001\n`,
    )
    // No answer for a start question: asking one fails the test.
    const scripted = createScriptedPrompts([
      true, // re-run setup anyway
      [], // no optional settings
      true, // overwrite the existing file
    ])
    const recording = createRecordingDocker()
    const docker: DockerRunner = {
      ...recording.docker,
      lookUpInstallContainer: (instanceName) => {
        recording.calls.push(`inspect:${instanceName}`)
        return { kind: "found", container: cliContainer(instanceName, { image: "postgres:16" }) }
      },
    }

    const exitCode = await runInit(
      { mode: "local", vaultPath: vaultDir, dir: targetDir },
      { prompts: scripted.prompts, ...terminalWithoutClipboard, docker, fetchFn: fetchNever },
    )

    expect(exitCode).toBe(0)
    expect(scripted.errors).toEqual([
      `A container named "work" runs postgres:16, not Vault Cortex, so this command leaves it alone.\n` +
        "To keep this install's data, rename that container: docker rename work <new-name>\n" +
        `Or change INSTANCE_NAME in ${targetDir}/.env: the install then starts on new, empty volumes.`,
    ])
    expect(recording.calls).toEqual(["inspect:work"])
  })

  it("counts a remote install as in use when only its vault volume is left", async () => {
    const targetDir = makeTargetDir()
    const scripted = createScriptedPrompts([
      "reuse",
      "8000",
      "https://vault.example.com",
      false,
      "MyVault",
      false,
      [],
      false,
    ])

    const exitCode = await runInit(
      { mode: "remote", dir: targetDir },
      {
        prompts: scripted.prompts,
        ...terminalWithoutClipboard,
        docker: dockerWithExisting(["vault-cortex_vault_data"]),
        fetchFn: fetchNever,
      },
    )

    expect(exitCode).toBe(0)
    expect(scripted.asked).toEqual([
      IN_USE_QUESTION,
      PORT_QUESTION,
      "Public base URL clients will use to reach this server (no /mcp — it's added for you):",
      "Generate the token now?",
      "Exact name of your Obsidian vault (case-sensitive):",
      "Does your vault use end-to-end encryption?",
      "Any optional settings to change? (press enter to skip)",
      "Start the server now?",
    ])
  })

  it("suggests the folder name and re-asks for an invalid or in-use name", async () => {
    const vaultDir = makeVault()
    const targetDir = makeTargetDir()
    const scripted = createScriptedPrompts([
      "own-name",
      "Work Vault", // invalid
      "out-taken", // in use
      "work",
      "8001",
      [],
      false,
    ])

    const exitCode = await runInit(
      { mode: "local", vaultPath: vaultDir, dir: targetDir },
      {
        prompts: scripted.prompts,
        ...terminalWithoutClipboard,
        docker: dockerWithExisting(["vault-cortex", "out-taken"]),
        fetchFn: fetchNever,
      },
    )

    expect(exitCode).toBe(0)
    expect(scripted.textCalls[0]).toEqual({
      message: NAME_QUESTION,
      defaultValue: "out",
      placeholder: "out",
    })
    expect(scripted.errors).toEqual([
      '"Work Vault" is not a valid instance name — use at least two lowercase letters, digits, hyphens or underscores, starting with a letter or digit.',
      '"out-taken" is already in use on this machine — pick another name.',
    ])
    expect(readIdentityLines(targetDir)).toEqual([
      "PUBLIC_URL=http://localhost:8001",
      "INSTANCE_NAME=work",
      "PORT=8001",
    ])
  })

  it("suggests no name when the folder's name is the one in use", async () => {
    const vaultDir = makeVault()
    const targetDir = join(makeTargetDir(), "vault-cortex")
    const scripted = createScriptedPrompts(["own-name", "work", "8001", [], false])

    const exitCode = await runInit(
      { mode: "local", vaultPath: vaultDir, dir: targetDir },
      {
        prompts: scripted.prompts,
        ...terminalWithoutClipboard,
        docker: dockerWithExisting(["vault-cortex"]),
        fetchFn: fetchNever,
      },
    )

    expect(exitCode).toBe(0)
    expect(scripted.textCalls[0]).toEqual({
      message: NAME_QUESTION,
      defaultValue: undefined,
      placeholder: "work",
    })
  })

  it("skips the check when the Docker daemon is not running", async () => {
    const vaultDir = makeVault()
    const targetDir = makeTargetDir()
    const scripted = createScriptedPrompts([[]])

    const exitCode = await runInit(
      { mode: "local", vaultPath: vaultDir, dir: targetDir },
      {
        prompts: scripted.prompts,
        ...terminalWithoutClipboard,
        docker: { ...dockerWithExisting(["vault-cortex"]), daemonStatus: () => "not-running" },
        fetchFn: fetchNever,
      },
    )

    expect(exitCode).toBe(0)
    expect(scripted.asked).toEqual(["Any optional settings to change? (press enter to skip)"])
  })
})

describe("runInit when another container publishes the new install's port", () => {
  it("stops --yes on a --port another container publishes, before writing anything", async () => {
    const vaultDir = makeVault()
    const targetDir = makeTargetDir()
    const scripted = createScriptedPrompts()

    const exitCode = await runInit(
      { mode: "local", vaultPath: vaultDir, dir: targetDir, yes: true, port: "9000" },
      {
        prompts: scripted.prompts,
        ...terminalWithoutClipboard,
        docker: dockerWithPorts({ existingNames: [], publishedPorts: [[9000, "other-app"]] }),
        fetchFn: fetchNever,
      },
    )

    expect(exitCode).toBe(1)
    expect(scripted.errors).toEqual([
      'Port 9000 is already used by the "other-app" container on this machine. Re-run with a free port, such as --port 8000.',
    ])
    expect(existsSync(join(targetDir, ".env"))).toBe(false)
  })

  it("stops --yes when the default port is taken, naming the first free one", async () => {
    const vaultDir = makeVault()
    const targetDir = makeTargetDir()
    const scripted = createScriptedPrompts()

    const exitCode = await runInit(
      { mode: "local", vaultPath: vaultDir, dir: targetDir, yes: true },
      {
        prompts: scripted.prompts,
        ...terminalWithoutClipboard,
        docker: dockerWithPorts({ existingNames: [], publishedPorts: [[8000, "other-app"]] }),
        fetchFn: fetchNever,
      },
    )

    expect(exitCode).toBe(1)
    expect(scripted.errors).toEqual([
      'Port 8000 is already used by the "other-app" container on this machine. Re-run with a free port, such as --port 8001.',
    ])
    expect(existsSync(join(targetDir, ".env"))).toBe(false)
  })

  it("stops --yes without naming a port when every port from 8000 to 65535 is taken", async () => {
    const vaultDir = makeVault()
    const targetDir = makeTargetDir()
    const scripted = createScriptedPrompts()

    const exitCode = await runInit(
      { mode: "local", vaultPath: vaultDir, dir: targetDir, yes: true },
      {
        prompts: scripted.prompts,
        ...terminalWithoutClipboard,
        docker: dockerWithPorts({ existingNames: [], publishedPorts: everyPortFromDefaultTaken() }),
        fetchFn: fetchNever,
      },
    )

    expect(exitCode).toBe(1)
    expect(scripted.errors).toEqual([
      'Port 8000 is already used by the "ranged" container on this machine. Re-run with a free port.',
    ])
    expect(existsSync(join(targetDir, ".env"))).toBe(false)
  })

  it("asks with no default port when every port from 8000 to 65535 is taken", async () => {
    const vaultDir = makeVault()
    const targetDir = makeTargetDir()
    const scripted = createScriptedPrompts(["7000", [], false])

    const exitCode = await runInit(
      { mode: "local", vaultPath: vaultDir, dir: targetDir },
      {
        prompts: scripted.prompts,
        ...terminalWithoutClipboard,
        docker: dockerWithPorts({ existingNames: [], publishedPorts: everyPortFromDefaultTaken() }),
        fetchFn: fetchNever,
      },
    )

    expect(exitCode).toBe(0)
    expect(scripted.textCalls).toEqual([
      { message: PORT_QUESTION, defaultValue: undefined, placeholder: undefined },
    ])
    expect(readIdentityLines(targetDir)).toEqual([
      "PUBLIC_URL=http://localhost:7000",
      "INSTANCE_NAME=vault-cortex",
      "PORT=7000",
    ])
  })

  it("warns and asks for another port when the default one is taken", async () => {
    const vaultDir = makeVault()
    const targetDir = makeTargetDir()
    const scripted = createScriptedPrompts(["", [], false]) // accept the suggested port

    const exitCode = await runInit(
      { mode: "local", vaultPath: vaultDir, dir: targetDir },
      {
        prompts: scripted.prompts,
        ...terminalWithoutClipboard,
        docker: dockerWithPorts({ existingNames: [], publishedPorts: [[8000, "other-app"]] }),
        fetchFn: fetchNever,
      },
    )

    expect(exitCode).toBe(0)
    expect(scripted.warnings).toEqual([
      'Port 8000 is already used by the "other-app" container on this machine.',
    ])
    expect(scripted.textCalls).toEqual([
      { message: PORT_QUESTION, defaultValue: "8001", placeholder: "8001" },
    ])
    expect(readIdentityLines(targetDir)).toEqual([
      "PUBLIC_URL=http://localhost:8001",
      "INSTANCE_NAME=vault-cortex",
      "PORT=8001",
    ])
  })
})

describe("runInit --yes when the instance name is already in use", () => {
  it("exits 1 without --instance-name, writes nothing, and points to --dir and list before a new name or reuse", async () => {
    const vaultDir = makeVault()
    const targetDir = makeTargetDir()
    const scripted = createScriptedPrompts([])

    const exitCode = await runInit(
      { yes: true, vaultPath: vaultDir, dir: targetDir },
      {
        prompts: scripted.prompts,
        ...terminalWithoutClipboard,
        docker: dockerWithExisting(["vault-cortex"]),
        fetchFn: fetchNever,
      },
    )

    expect(exitCode).toBe(1)
    expect(existsSync(targetDir)).toBe(false)
    expect(scripted.errors).toEqual([
      'An install named "vault-cortex" already exists on this machine (its container or data volumes are here).\n' +
        `${OTHER_FOLDER_HINT_TEXT}\n` +
        "Otherwise, re-run with --instance-name <name> (and --port <port> if vault-cortex's port is taken) to give this install its own name,\n" +
        "or with --instance-name vault-cortex (and --port <port> unless that install uses 8000) to reuse its data for the same vault.",
    ])
  })

  it("gives the install the free name from --instance-name, with --port and PUBLIC_URL on it", async () => {
    const vaultDir = makeVault()
    const targetDir = makeTargetDir()
    const scripted = createScriptedPrompts([])

    const exitCode = await runInit(
      { yes: true, vaultPath: vaultDir, dir: targetDir, instanceName: "work", port: "8001" },
      {
        prompts: scripted.prompts,
        ...terminalWithoutClipboard,
        docker: dockerWithExisting(["vault-cortex"]),
        fetchFn: fetchNever,
      },
    )

    expect(exitCode).toBe(0)
    expect(scripted.logs).toEqual([
      `${targetDir}/.env — created`,
      "Generated MCP auth token (saved to .env).",
      authTokenTexts(targetDir).notStarted,
    ])
    expect(readIdentityLines(targetDir)).toEqual([
      "PUBLIC_URL=http://localhost:8001",
      "INSTANCE_NAME=work",
      "PORT=8001",
    ])
  })

  it.each([
    { label: "the default name", instanceName: "vault-cortex" },
    { label: "a custom name", instanceName: "work" },
  ])("reuses an occupied $label named by --instance-name", async ({ instanceName }) => {
    const vaultDir = makeVault()
    const targetDir = makeTargetDir()
    const scripted = createScriptedPrompts([])

    const exitCode = await runInit(
      { yes: true, vaultPath: vaultDir, dir: targetDir, instanceName },
      {
        prompts: scripted.prompts,
        ...terminalWithoutClipboard,
        docker: dockerWithExisting([instanceName]),
        fetchFn: fetchNever,
      },
    )

    expect(exitCode).toBe(0)
    expect(scripted.logs).toEqual([
      `Reusing the data of the existing "${instanceName}" install.`,
      `${targetDir}/.env — created`,
      "Generated MCP auth token (saved to .env).",
      authTokenTexts(targetDir).notStarted,
    ])
    const envValues = parseEnvValues(readFileSync(join(targetDir, ".env"), "utf8"))

    expect(readEnvInstanceName(envValues)).toEqual({ kind: "ok", instanceName })
  })

  it("gives a remote install reusing a name from --instance-name that name as its device name", async () => {
    const targetDir = makeTargetDir()
    const scripted = createScriptedPrompts([
      "https://work.example.com", // public URL
      false, // don't generate the token now
      "Work", // vault name
      false, // no encryption
      [], // no optional settings
      false, // don't start the server
    ])

    const exitCode = await runInit(
      { mode: "remote", dir: targetDir, instanceName: "work", port: "8001" },
      {
        prompts: scripted.prompts,
        ...terminalWithoutClipboard,
        docker: dockerWithExisting(["work"]),
        fetchFn: fetchNever,
      },
    )

    expect(exitCode).toBe(0)
    expect(scripted.logs).toEqual([
      'Reusing the data of the existing "work" install.',
      "Your server needs an Obsidian Sync token to access your vault.\n" +
        "You can sign in to your Obsidian account now to generate one.",
      "No Sync token to save in .env — if the server asks for a sign-in, the steps printed at the end say how, or add a token with:\n" +
        `  npx vault-cortex@latest get-sync-token --dir '${targetDir}'`,
      `${targetDir}/.env — created`,
      "Generated MCP auth token (saved to .env).",
      authTokenTexts(targetDir).notStarted,
    ])
    expect(readIdentityLines(targetDir)).toEqual([
      "PUBLIC_URL=https://work.example.com",
      "INSTANCE_NAME=work",
      "PORT=8001",
      "DEVICE_NAME=work",
    ])
  })

  it.each([
    {
      label: "an invalid --instance-name",
      flags: { instanceName: "Work" },
      expectedError:
        '--instance-name: "Work" is not a valid instance name — use at least two lowercase letters, digits, hyphens or underscores, starting with a letter or digit.',
    },
    {
      label: "an empty --instance-name",
      flags: { instanceName: "" },
      expectedError:
        '--instance-name: "" is not a valid instance name — use at least two lowercase letters, digits, hyphens or underscores, starting with a letter or digit.',
    },
    {
      label: "an invalid --port",
      flags: { port: "80a" },
      expectedError: "--port must be a whole number between 1 and 65535, with no leading zero.",
    },
    {
      label: "an empty --port",
      flags: { port: "" },
      expectedError: "--port must be a whole number between 1 and 65535, with no leading zero.",
    },
  ])("exits 1 on $label", async ({ flags, expectedError }) => {
    const scripted = createScriptedPrompts([])

    const exitCode = await runInit(
      { yes: true, vaultPath: makeVault(), dir: makeTargetDir(), ...flags },
      {
        prompts: scripted.prompts,
        ...terminalWithoutClipboard,
        docker: dockerReadyEmptyHost,
        fetchFn: fetchNever,
      },
    )

    expect(exitCode).toBe(1)
    expect(scripted.errors).toEqual([expectedError])
  })
})

describe("runInit re-run keeps the instance identity", () => {
  const writeExistingLocalEnv = (targetDir: string, vaultDir: string): void => {
    mkdirSync(targetDir, { recursive: true })
    writeFileSync(
      join(targetDir, ".env"),
      `MCP_AUTH_TOKEN=old\nVAULT_PATH=${vaultDir}\nINSTANCE_NAME=work\nPORT=8001\nPUBLIC_URL=http://localhost:8001\n`,
    )
  }

  it("keeps the name, port and URL of a local install when the new file overwrites it", async () => {
    const vaultDir = makeVault()
    const targetDir = makeTargetDir()
    writeExistingLocalEnv(targetDir, vaultDir)
    const scripted = createScriptedPrompts([
      true, // re-run setup anyway
      [], // no optional settings
      true, // overwrite the existing file
      false, // don't start now
    ])

    const exitCode = await runInit(
      { mode: "local", vaultPath: vaultDir, dir: targetDir },
      {
        prompts: scripted.prompts,
        ...terminalWithoutClipboard,
        docker: dockerWithExisting(["vault-cortex", "work"]),
        fetchFn: fetchNever,
      },
    )

    expect(exitCode).toBe(0)
    expect(scripted.asked).not.toContain(IN_USE_QUESTION)
    expect(readIdentityLines(targetDir)).toEqual([
      "PUBLIC_URL=http://localhost:8001",
      "INSTANCE_NAME=work",
      "PORT=8001",
    ])
    expect(readEnvLines(targetDir)).not.toContain("MCP_AUTH_TOKEN=old")
  })

  it("points a generated PUBLIC_URL at the carried port when the old file has none", async () => {
    const vaultDir = makeVault()
    const targetDir = makeTargetDir()
    mkdirSync(targetDir, { recursive: true })
    writeFileSync(
      join(targetDir, ".env"),
      `MCP_AUTH_TOKEN=old\nVAULT_PATH=${vaultDir}\nINSTANCE_NAME=work\nPORT=8001\n`,
    )
    const scripted = createScriptedPrompts([
      true, // re-run setup anyway
      [], // no optional settings
      true, // overwrite the existing file
      false, // don't start now
    ])

    const exitCode = await runInit(
      { mode: "local", vaultPath: vaultDir, dir: targetDir },
      {
        prompts: scripted.prompts,
        ...terminalWithoutClipboard,
        docker: dockerWithExisting(["vault-cortex", "work"]),
        fetchFn: fetchNever,
      },
    )

    expect(exitCode).toBe(0)
    expect(readIdentityLines(targetDir)).toEqual([
      "PUBLIC_URL=http://localhost:8001",
      "INSTANCE_NAME=work",
      "PORT=8001",
    ])
  })

  it("points a generated PUBLIC_URL at a quoted carried port without its quotes", async () => {
    const vaultDir = makeVault()
    const targetDir = makeTargetDir()
    mkdirSync(targetDir, { recursive: true })
    writeFileSync(
      join(targetDir, ".env"),
      `MCP_AUTH_TOKEN=old\nVAULT_PATH=${vaultDir}\nINSTANCE_NAME=work\nPORT="8001"\n`,
    )
    const scripted = createScriptedPrompts([true, [], true, false])

    const exitCode = await runInit(
      { mode: "local", vaultPath: vaultDir, dir: targetDir },
      {
        prompts: scripted.prompts,
        ...terminalWithoutClipboard,
        docker: dockerWithExisting(["vault-cortex", "work"]),
        fetchFn: fetchNever,
      },
    )

    expect(exitCode).toBe(0)
    expect(readIdentityLines(targetDir)).toEqual([
      "PUBLIC_URL=http://localhost:8001",
      "INSTANCE_NAME=work",
      "PORT=8001",
    ])
  })

  it("warns when a re-run's chosen port leaves a custom PUBLIC_URL as it was", async () => {
    const vaultDir = makeVault()
    const targetDir = makeTargetDir()
    mkdirSync(targetDir, { recursive: true })
    writeFileSync(
      join(targetDir, ".env"),
      `MCP_AUTH_TOKEN=old\nVAULT_PATH=${vaultDir}\nINSTANCE_NAME=work\nPORT=8001\nPUBLIC_URL=https://vault.example.com\n`,
    )
    const scripted = createScriptedPrompts([
      true, // re-run setup anyway
      ["PORT"], // change the host port
      "9001",
      true, // overwrite the existing file
      false, // don't start now
    ])

    const exitCode = await runInit(
      { mode: "local", vaultPath: vaultDir, dir: targetDir },
      {
        prompts: scripted.prompts,
        ...terminalWithoutClipboard,
        docker: dockerWithExisting(["vault-cortex", "work"]),
        fetchFn: fetchNever,
      },
    )

    expect(exitCode).toBe(0)
    expect(readIdentityLines(targetDir)).toEqual([
      "PUBLIC_URL=https://vault.example.com",
      "INSTANCE_NAME=work",
      "PORT=9001",
    ])
    expect(scripted.warnings).toEqual([
      "PORT changed — make sure PUBLIC_URL (https://vault.example.com) still reaches the server.",
    ])
  })

  it("stays quiet when the chosen port is the one a re-run's localhost PUBLIC_URL names", async () => {
    const vaultDir = makeVault()
    const targetDir = makeTargetDir()
    mkdirSync(targetDir, { recursive: true })
    // Without a PORT line the install runs on 8000, which PUBLIC_URL does not name.
    writeFileSync(
      join(targetDir, ".env"),
      `MCP_AUTH_TOKEN=old\nVAULT_PATH=${vaultDir}\nINSTANCE_NAME=work\nPUBLIC_URL=http://localhost:9001\n`,
    )
    const scripted = createScriptedPrompts([
      true, // re-run setup anyway
      ["PORT"], // change the host port
      "9001",
      true, // overwrite the existing file
      false, // don't start now
    ])

    const exitCode = await runInit(
      { mode: "local", vaultPath: vaultDir, dir: targetDir },
      {
        prompts: scripted.prompts,
        ...terminalWithoutClipboard,
        docker: dockerWithExisting(["vault-cortex", "work"]),
        fetchFn: fetchNever,
      },
    )

    expect(exitCode).toBe(0)
    expect(readIdentityLines(targetDir)).toEqual([
      "PUBLIC_URL=http://localhost:9001",
      "INSTANCE_NAME=work",
      "PORT=9001",
    ])
    expect(scripted.warnings).toEqual([])
  })

  it("warns when a re-run's localhost PUBLIC_URL names another port and the current port is picked again", async () => {
    const vaultDir = makeVault()
    const targetDir = makeTargetDir()
    mkdirSync(targetDir, { recursive: true })
    // Without a PORT line the install runs on 8000, which PUBLIC_URL does not name.
    writeFileSync(
      join(targetDir, ".env"),
      `MCP_AUTH_TOKEN=old\nVAULT_PATH=${vaultDir}\nINSTANCE_NAME=work\nPUBLIC_URL=http://localhost:9001\n`,
    )
    const scripted = createScriptedPrompts([
      true, // re-run setup anyway
      ["PORT"], // open the host port setting
      "8000", // and keep the current port
      true, // overwrite the existing file
      false, // don't start now
    ])

    const exitCode = await runInit(
      { mode: "local", vaultPath: vaultDir, dir: targetDir },
      {
        prompts: scripted.prompts,
        ...terminalWithoutClipboard,
        docker: dockerWithExisting(["vault-cortex", "work"]),
        fetchFn: fetchNever,
      },
    )

    expect(exitCode).toBe(0)
    expect(readIdentityLines(targetDir)).toEqual([
      "PUBLIC_URL=http://localhost:9001",
      "INSTANCE_NAME=work",
      "PORT=8000",
    ])
    expect(scripted.warnings).toEqual([
      "PUBLIC_URL (http://localhost:9001) names port 9001, but this install uses port 8000 — make sure it still reaches the server.",
    ])
  })

  it("keeps a custom PUBLIC_URL carried beside a changed port", async () => {
    const vaultDir = makeVault()
    const targetDir = makeTargetDir()
    mkdirSync(targetDir, { recursive: true })
    writeFileSync(
      join(targetDir, ".env"),
      `MCP_AUTH_TOKEN=old\nVAULT_PATH=${vaultDir}\nINSTANCE_NAME=work\nPORT=8001\nPUBLIC_URL=https://vault.example.com\n`,
    )
    const scripted = createScriptedPrompts([true, [], true, false])

    const exitCode = await runInit(
      { mode: "local", vaultPath: vaultDir, dir: targetDir },
      {
        prompts: scripted.prompts,
        ...terminalWithoutClipboard,
        docker: dockerWithExisting(["vault-cortex", "work"]),
        fetchFn: fetchNever,
      },
    )

    expect(exitCode).toBe(0)
    expect(readIdentityLines(targetDir)).toEqual([
      "PUBLIC_URL=https://vault.example.com",
      "INSTANCE_NAME=work",
      "PORT=8001",
    ])
  })

  it("keeps a carried BIND_ADDRESS beside a carried PUBLIC_URL", async () => {
    const vaultDir = makeVault()
    const targetDir = makeTargetDir()
    mkdirSync(targetDir, { recursive: true })
    writeFileSync(
      join(targetDir, ".env"),
      `MCP_AUTH_TOKEN=old\nVAULT_PATH=${vaultDir}\nBIND_ADDRESS=0.0.0.0\nPUBLIC_URL=https://vault.home.example\n`,
    )
    const scripted = createScriptedPrompts([true, [], true, false])

    const exitCode = await runInit(
      { mode: "local", vaultPath: vaultDir, dir: targetDir },
      {
        prompts: scripted.prompts,
        ...terminalWithoutClipboard,
        docker: dockerWithExisting(["vault-cortex"]),
        fetchFn: fetchNever,
      },
    )

    expect(exitCode).toBe(0)
    const addressLines = readEnvLines(targetDir).filter((line) => {
      return line.startsWith("PUBLIC_URL=") || line.startsWith("BIND_ADDRESS=")
    })
    expect(addressLines).toEqual(["PUBLIC_URL=https://vault.home.example", "BIND_ADDRESS=0.0.0.0"])
  })

  it("refuses a re-run whose --instance-name renames the install, and keeps its file", async () => {
    const vaultDir = makeVault()
    const targetDir = makeTargetDir()
    writeExistingLocalEnv(targetDir, vaultDir)
    const existingEnv = readFileSync(join(targetDir, ".env"), "utf8")
    const scripted = createScriptedPrompts([true]) // re-run setup anyway

    const exitCode = await runInit(
      { mode: "local", vaultPath: vaultDir, dir: targetDir, instanceName: "other" },
      {
        prompts: scripted.prompts,
        ...terminalWithoutClipboard,
        docker: dockerWithExisting(["vault-cortex", "work"]),
        fetchFn: fetchNever,
      },
    )

    expect(exitCode).toBe(1)
    expect(scripted.errors).toEqual([
      `--instance-name: the install in ${targetDir} is named "work", and init keeps that name.\n` +
        `To rename it, stop it first (npx vault-cortex@latest down --dir '${targetDir}'), then change INSTANCE_NAME in its .env\n` +
        "to a name no other install uses: it starts on new, empty volumes under the new name.",
    ])
    expect(readFileSync(join(targetDir, ".env"), "utf8")).toBe(existingEnv)
  })

  it("reports an invalid kept name instead of the rename steps when --instance-name differs", async () => {
    const vaultDir = makeVault()
    const targetDir = makeTargetDir()
    mkdirSync(targetDir, { recursive: true })
    writeFileSync(
      join(targetDir, ".env"),
      `MCP_AUTH_TOKEN=old\nVAULT_PATH=${vaultDir}\nINSTANCE_NAME=Work Vault\n`,
    )
    const scripted = createScriptedPrompts([true]) // re-run setup anyway

    const exitCode = await runInit(
      { mode: "local", vaultPath: vaultDir, dir: targetDir, instanceName: "work" },
      {
        prompts: scripted.prompts,
        ...terminalWithoutClipboard,
        docker: dockerWithExisting([]),
        fetchFn: fetchNever,
      },
    )

    expect(exitCode).toBe(1)
    expect(scripted.errors).toEqual([
      `INSTANCE_NAME "Work Vault" is not a valid instance name — use at least two lowercase letters, digits, hyphens or underscores, starting with a letter or digit. Fix it in ${targetDir}/.env.`,
    ])
  })

  it("stops a re-run whose kept PORT is not a port, before asking anything more", async () => {
    const vaultDir = makeVault()
    const targetDir = makeTargetDir()
    mkdirSync(targetDir, { recursive: true })
    const existingEnv = `MCP_AUTH_TOKEN=old\nVAULT_PATH=${vaultDir}\nPORT=80a\n`
    writeFileSync(join(targetDir, ".env"), existingEnv)
    const scripted = createScriptedPrompts([true]) // re-run setup anyway

    const exitCode = await runInit(
      { mode: "local", vaultPath: vaultDir, dir: targetDir },
      {
        prompts: scripted.prompts,
        ...terminalWithoutClipboard,
        docker: dockerWithExisting([]),
        fetchFn: fetchNever,
      },
    )

    expect(exitCode).toBe(1)
    expect(scripted.errors).toEqual([
      `PORT "80a" is not a valid port — use a whole number between 1 and 65535, with no leading zero. Fix it in ${targetDir}/.env.`,
    ])
    expect(scripted.asked).toEqual(["Re-run setup for this directory anyway?"])
    expect(readFileSync(join(targetDir, ".env"), "utf8")).toBe(existingEnv)
  })

  it("stops a re-run whose kept BIND_ADDRESS is not an address, before writing .env", async () => {
    const vaultDir = makeVault()
    const targetDir = makeTargetDir()
    mkdirSync(targetDir, { recursive: true })
    const existingEnv = `MCP_AUTH_TOKEN=old\nVAULT_PATH=${vaultDir}\nBIND_ADDRESS=localhost\nPUBLIC_URL=http://localhost:8000\n`
    writeFileSync(join(targetDir, ".env"), existingEnv)
    const dockerRun = vi.fn(() => true)
    const scripted = createScriptedPrompts([true]) // re-run setup anyway

    const exitCode = await runInit(
      { mode: "local", vaultPath: vaultDir, dir: targetDir },
      {
        prompts: scripted.prompts,
        ...terminalWithoutClipboard,
        docker: { ...dockerReadyEmptyHost, dockerRun },
        fetchFn: fetchNever,
      },
    )

    expect(exitCode).toBe(1)
    expect(scripted.errors).toEqual([
      `BIND_ADDRESS "localhost" is not an address Docker can publish on — use an IPv4 address such as 127.0.0.1 or 0.0.0.0, or an IPv6 address in brackets such as [::1]. Fix it in ${targetDir}/.env.`,
    ])
    expect(scripted.asked).toEqual(["Re-run setup for this directory anyway?"])
    expect(readFileSync(join(targetDir, ".env"), "utf8")).toBe(existingEnv)
    expect(dockerRun).not.toHaveBeenCalled()
  })

  it("stops a re-run whose kept PUBLIC_URL is not a bare origin, before writing .env", async () => {
    const vaultDir = makeVault()
    const targetDir = makeTargetDir()
    mkdirSync(targetDir, { recursive: true })
    const existingEnv = `MCP_AUTH_TOKEN=old\nVAULT_PATH=${vaultDir}\nPUBLIC_URL=http://localhost:8000/vault\n`
    writeFileSync(join(targetDir, ".env"), existingEnv)
    const dockerRun = vi.fn(() => true)
    const scripted = createScriptedPrompts([true]) // re-run setup anyway

    const exitCode = await runInit(
      { mode: "local", vaultPath: vaultDir, dir: targetDir },
      {
        prompts: scripted.prompts,
        ...terminalWithoutClipboard,
        docker: { ...dockerReadyEmptyHost, dockerRun },
        fetchFn: fetchNever,
      },
    )

    expect(exitCode).toBe(1)
    expect(scripted.errors).toEqual([
      `PUBLIC_URL must be a bare origin — no path (e.g. https://vault.example.com, not https://vault.example.com/vault/). Fix it in ${targetDir}/.env.`,
    ])
    expect(scripted.asked).toEqual(["Re-run setup for this directory anyway?"])
    expect(readFileSync(join(targetDir, ".env"), "utf8")).toBe(existingEnv)
    expect(dockerRun).not.toHaveBeenCalled()
  })

  it("warns when --port moves a re-run off the port its custom PUBLIC_URL serves", async () => {
    const vaultDir = makeVault()
    const targetDir = makeTargetDir()
    mkdirSync(targetDir, { recursive: true })
    writeFileSync(
      join(targetDir, ".env"),
      `MCP_AUTH_TOKEN=old\nVAULT_PATH=${vaultDir}\nPUBLIC_URL=https://vault.example.com\n`,
    )
    // re-run anyway, no optional settings, overwrite .env, don't start
    const scripted = createScriptedPrompts([true, [], true, false])

    const exitCode = await runInit(
      { mode: "local", vaultPath: vaultDir, dir: targetDir, port: "9000" },
      {
        prompts: scripted.prompts,
        ...terminalWithoutClipboard,
        docker: dockerWithExisting([]),
        fetchFn: fetchNever,
      },
    )

    expect(exitCode).toBe(0)
    expect(scripted.warnings).toEqual([
      "PORT changed — make sure PUBLIC_URL (https://vault.example.com) still reaches the server.",
    ])
    expect(readIdentityLines(targetDir)).toEqual([
      "PUBLIC_URL=https://vault.example.com",
      "INSTANCE_NAME=vault-cortex",
      "PORT=9000",
    ])
  })

  it("lets --port replace a kept PORT that is not a port, moving the localhost PUBLIC_URL with it", async () => {
    const vaultDir = makeVault()
    const targetDir = makeTargetDir()
    mkdirSync(targetDir, { recursive: true })
    writeFileSync(
      join(targetDir, ".env"),
      `MCP_AUTH_TOKEN=old\nVAULT_PATH=${vaultDir}\nPORT=80a\nPUBLIC_URL=http://localhost:80a\n`,
    )
    // re-run anyway, no optional settings, overwrite .env, don't start
    const scripted = createScriptedPrompts([true, [], true, false])

    const exitCode = await runInit(
      { mode: "local", vaultPath: vaultDir, dir: targetDir, port: "9000" },
      {
        prompts: scripted.prompts,
        ...terminalWithoutClipboard,
        docker: dockerWithExisting([]),
        fetchFn: fetchNever,
      },
    )

    expect(exitCode).toBe(0)
    expect(scripted.errors).toEqual([])
    expect(readIdentityLines(targetDir)).toEqual([
      "PUBLIC_URL=http://localhost:9000",
      "INSTANCE_NAME=vault-cortex",
      "PORT=9000",
    ])
  })

  it("accepts a re-run whose --instance-name repeats the install's name", async () => {
    const vaultDir = makeVault()
    const targetDir = makeTargetDir()
    writeExistingLocalEnv(targetDir, vaultDir)
    const scripted = createScriptedPrompts([true, [], true, false])

    const exitCode = await runInit(
      { mode: "local", vaultPath: vaultDir, dir: targetDir, instanceName: "work" },
      {
        prompts: scripted.prompts,
        ...terminalWithoutClipboard,
        docker: dockerWithExisting(["vault-cortex", "work"]),
        fetchFn: fetchNever,
      },
    )

    expect(exitCode).toBe(0)
    expect(scripted.errors).toEqual([])
    expect(readIdentityLines(targetDir)).toEqual([
      "PUBLIC_URL=http://localhost:8001",
      "INSTANCE_NAME=work",
      "PORT=8001",
    ])
  })

  it("prints commands for the kept file's port, not this run's --port", async () => {
    const vaultDir = makeVault()
    const targetDir = makeTargetDir()
    writeExistingLocalEnv(targetDir, vaultDir)
    const scripted = createScriptedPrompts([
      true, // re-run setup anyway
      [], // no optional settings
      false, // keep the existing file
      false, // don't start now
    ])

    // --port makes this run's generated .env differ from the kept one, so the
    // printed commands show which file they were read from.
    const exitCode = await runInit(
      { mode: "local", vaultPath: vaultDir, dir: targetDir, port: "8002" },
      {
        prompts: scripted.prompts,
        ...terminalWithoutClipboard,
        docker: dockerWithExisting(["vault-cortex", "work"]),
        fetchFn: fetchNever,
      },
    )

    expect(exitCode).toBe(0)
    expect(readEnvLines(targetDir)).toContain("MCP_AUTH_TOKEN=old")
    expect(scripted.prints[0]).toContain(
      "claude mcp add --scope user --transport http work http://localhost:8001/mcp\n",
    )
  })

  it("keeps the name, port and device name of a remote install", async () => {
    const targetDir = makeTargetDir()
    mkdirSync(targetDir, { recursive: true })
    writeFileSync(
      join(targetDir, ".env"),
      "MCP_AUTH_TOKEN=old\nOBSIDIAN_AUTH_TOKEN=sync-token\nVAULT_NAME=Work\nPUBLIC_URL=https://work.example.com\nINSTANCE_NAME=work\nPORT=8001\nDEVICE_NAME=work-sync\n",
    )
    const scripted = createScriptedPrompts([
      true, // re-run setup anyway
      "https://new.example.com", // a remote PUBLIC_URL is asked again, not carried
      false, // don't generate a new token
      "Work",
      false, // no encryption
      [], // no optional settings
      true, // overwrite the existing file
      false, // don't start now
    ])

    const exitCode = await runInit(
      { mode: "remote", dir: targetDir },
      {
        prompts: scripted.prompts,
        ...terminalWithoutClipboard,
        docker: dockerWithExisting(["vault-cortex", "work"]),
        fetchFn: fetchNever,
      },
    )

    expect(exitCode).toBe(0)
    expect(scripted.asked).not.toContain(IN_USE_QUESTION)
    expect(readIdentityLines(targetDir)).toEqual([
      "PUBLIC_URL=https://new.example.com",
      "INSTANCE_NAME=work",
      "PORT=8001",
      "DEVICE_NAME=work-sync",
    ])
  })

  it("keeps a remote install's loopback BIND_ADDRESS instead of the template's every-address default", async () => {
    const targetDir = makeTargetDir()
    mkdirSync(targetDir, { recursive: true })
    writeFileSync(
      join(targetDir, ".env"),
      "MCP_AUTH_TOKEN=old\nOBSIDIAN_AUTH_TOKEN=sync-token\nVAULT_NAME=Work\nPUBLIC_URL=https://work.example.com\nBIND_ADDRESS=127.0.0.1\n",
    )
    const scripted = createScriptedPrompts([
      true, // re-run setup anyway
      "https://work.example.com",
      false, // don't generate a new token
      "Work",
      false, // no encryption
      [], // no optional settings
      true, // overwrite the existing file
      false, // don't start now
    ])

    const exitCode = await runInit(
      { mode: "remote", dir: targetDir },
      {
        prompts: scripted.prompts,
        ...terminalWithoutClipboard,
        docker: dockerWithExisting(["vault-cortex"]),
        fetchFn: fetchNever,
      },
    )

    expect(exitCode).toBe(0)
    expect(readEnvLines(targetDir).filter((line) => line.startsWith("BIND_ADDRESS="))).toEqual([
      "BIND_ADDRESS=127.0.0.1",
    ])
  })

  it("stops before asking anything more when the kept file's INSTANCE_NAME is invalid", async () => {
    const vaultDir = makeVault()
    const targetDir = makeTargetDir()
    mkdirSync(targetDir, { recursive: true })
    const existingEnv = `MCP_AUTH_TOKEN=old\nVAULT_PATH=${vaultDir}\nINSTANCE_NAME=Work Vault\n`
    writeFileSync(join(targetDir, ".env"), existingEnv)
    const dockerRun = vi.fn(() => true)
    const scripted = createScriptedPrompts([true]) // re-run setup anyway

    const exitCode = await runInit(
      { mode: "local", vaultPath: vaultDir, dir: targetDir },
      {
        prompts: scripted.prompts,
        ...terminalWithoutClipboard,
        docker: { ...dockerReadyEmptyHost, dockerRun },
        fetchFn: fetchNever,
      },
    )

    expect(exitCode).toBe(1)
    expect(scripted.errors).toEqual([
      `INSTANCE_NAME "Work Vault" is not a valid instance name — use at least two lowercase letters, digits, hyphens or underscores, starting with a letter or digit. Fix it in ${targetDir}/.env.`,
    ])
    expect(scripted.asked).toEqual(["Re-run setup for this directory anyway?"])
    expect(readFileSync(join(targetDir, ".env"), "utf8")).toBe(existingEnv)
    expect(scripted.prints).toEqual([])
    expect(dockerRun).not.toHaveBeenCalled()
  })
})

describe("runInit names the installs already on the machine", () => {
  /** The default-named local install, with the folder its labels record. */
  const localInstallContainer = (installFolder: InstallFolder | undefined): InstallContainer => {
    return cliContainer("vault-cortex", {
      installFolder,
      mounts: [
        { type: "bind", name: "", destination: "/vault" },
        { type: "volume", name: "vault-cortex_mcp_data", destination: "/data" },
      ],
    })
  }

  const listingOneInstall = (
    installFolder: InstallFolder | undefined,
  ): DockerRunner["listContainers"] => {
    return () => [localInstallContainer(installFolder)]
  }

  /** A host whose default name that install's container holds, and where every other name is free. */
  const dockerHoldingDefaultName = (installFolder: InstallFolder | undefined): DockerRunner => {
    return {
      ...dockerReadyEmptyHost,
      lookUpInstallContainer: (instanceName) => {
        return instanceName === "vault-cortex"
          ? { kind: "found", container: localInstallContainer(installFolder) }
          : { kind: "none" }
      },
    }
  }

  it("names the existing install's manager and folder in the name-in-use question", async () => {
    const scripted = createScriptedPrompts(["own-name", "work", "8001", [], false])

    const exitCode = await runInit(
      { mode: "local", vaultPath: makeVault(), dir: makeTargetDir() },
      {
        prompts: scripted.prompts,
        ...terminalWithoutClipboard,
        docker: dockerHoldingDefaultName({ managedBy: "cli", path: "/home/jane/vault-cortex" }),
        fetchFn: fetchNever,
      },
    )

    expect(exitCode).toBe(0)
    expect(scripted.asked[0]).toBe(
      'An install named "vault-cortex" already exists on this machine, as a CLI install in /home/jane/vault-cortex.\n' +
        "To use that install instead, press Ctrl-C and pass that folder with --dir.\n" +
        "What should this install do?",
    )
  })

  it("says where a CLI install's folder usually is when Docker knows no folder", async () => {
    const scripted = createScriptedPrompts(["own-name", "work", "8001", [], false])

    await runInit(
      { mode: "local", vaultPath: makeVault(), dir: makeTargetDir() },
      {
        prompts: scripted.prompts,
        ...terminalWithoutClipboard,
        docker: dockerHoldingDefaultName(undefined),
        fetchFn: fetchNever,
      },
    )

    expect(scripted.asked[0]).toBe(IN_USE_QUESTION)
  })

  it("offers no reuse of a name a Compose container holds", async () => {
    const targetDir = makeTargetDir()
    const scripted = createScriptedPrompts(["work", "8001", [], false])

    const exitCode = await runInit(
      { mode: "local", vaultPath: makeVault(), dir: targetDir },
      {
        prompts: scripted.prompts,
        ...terminalWithoutClipboard,
        docker: dockerHoldingDefaultName({ managedBy: "compose", path: "/srv/vault-cortex" }),
        fetchFn: fetchNever,
      },
    )

    expect(exitCode).toBe(0)
    expect(scripted.warnings).toEqual([
      "An install named \"vault-cortex\" already exists on this machine, and init can't reuse its data: Docker Compose runs its container, or the container isn't on the volumes this setup would use.\n" +
        "To use that install instead, press Ctrl-C. Otherwise, give this one its own name.",
    ])
    expect(scripted.asked).toEqual([
      NAME_QUESTION,
      PORT_QUESTION,
      "Any optional settings to change? (press enter to skip)",
      "Start the server now?",
    ])
    expect(readIdentityLines(targetDir)).toEqual([
      "PUBLIC_URL=http://localhost:8001",
      "INSTANCE_NAME=work",
      "PORT=8001",
    ])
  })

  it("offers no reuse of a name a container on other storage holds", async () => {
    const scripted = createScriptedPrompts(["work", "8001", [], false])

    const exitCode = await runInit(
      { mode: "local", vaultPath: makeVault(), dir: makeTargetDir() },
      {
        prompts: scripted.prompts,
        ...terminalWithoutClipboard,
        docker: {
          ...dockerReadyEmptyHost,
          lookUpInstallContainer: (instanceName) => {
            return instanceName === "vault-cortex"
              ? { kind: "found", container: cliContainer(instanceName, { mounts: [] }) }
              : { kind: "none" }
          },
        },
        fetchFn: fetchNever,
      },
    )

    expect(exitCode).toBe(0)
    expect(scripted.warnings).toEqual([
      "An install named \"vault-cortex\" already exists on this machine, and init can't reuse its data: Docker Compose runs its container, or the container isn't on the volumes this setup would use.\n" +
        "To use that install instead, press Ctrl-C. Otherwise, give this one its own name.",
    ])
    expect(scripted.asked[0]).toBe(NAME_QUESTION)
  })

  it("offers a remote setup no reuse of a name a local CLI install holds", async () => {
    const targetDir = makeTargetDir()
    const scripted = createScriptedPrompts([
      "work",
      "8001",
      "https://work.example.com", // public URL
      false, // don't generate the token now
      "Work", // vault name
      false, // no encryption
      [], // no optional settings
      false, // don't start the server
    ])

    const exitCode = await runInit(
      { mode: "remote", dir: targetDir },
      {
        prompts: scripted.prompts,
        ...terminalWithoutClipboard,
        docker: dockerHoldingDefaultName({ managedBy: "cli", path: "/home/jane/vault-cortex" }),
        fetchFn: fetchNever,
      },
    )

    expect(exitCode).toBe(0)
    // The CLI runs this container on its own volumes, which are a local install's.
    expect(scripted.warnings).toEqual([
      "An install named \"vault-cortex\" already exists on this machine, and init can't reuse its data: Docker Compose runs its container, or the container isn't on the volumes this setup would use.\n" +
        "To use that install instead, press Ctrl-C. Otherwise, give this one its own name.",
    ])
    expect(scripted.asked[0]).toBe(NAME_QUESTION)
  })

  it("names the other installs before setting up a new one under a free name", async () => {
    const targetDir = makeTargetDir()
    const scripted = createScriptedPrompts([[], false])

    const exitCode = await runInit(
      { mode: "local", vaultPath: makeVault(), dir: targetDir, instanceName: "work" },
      {
        prompts: scripted.prompts,
        ...terminalWithoutClipboard,
        docker: {
          ...dockerReadyEmptyHost,
          listContainers: listingOneInstall({ managedBy: "compose", path: "/srv/vault-cortex" }),
        },
        fetchFn: fetchNever,
      },
    )

    expect(exitCode).toBe(0)
    expect(scripted.logs).toEqual([
      "This machine already has Vault Cortex installs: vault-cortex (a Compose install in /srv/vault-cortex).\n" +
        "To manage one of them instead, press Ctrl-C and use its folder: --dir for a CLI install, docker compose there for a Compose install.\n" +
        COMPOSE_MANAGEMENT_LEAD +
        LOCAL_GUIDE_LINE,
      `${join(targetDir, ".env")} — created`,
      "Generated MCP auth token (saved to .env).",
      authTokenTexts(targetDir).notStarted,
    ])
  })

  it("names no other installs on a machine that has none", async () => {
    const targetDir = makeTargetDir()
    const scripted = createScriptedPrompts([[], false])

    await runInit(
      { mode: "local", vaultPath: makeVault(), dir: targetDir, instanceName: "work" },
      {
        prompts: scripted.prompts,
        ...terminalWithoutClipboard,
        docker: dockerReadyEmptyHost,
        fetchFn: fetchNever,
      },
    )

    expect(scripted.logs).toEqual([
      `${join(targetDir, ".env")} — created`,
      "Generated MCP auth token (saved to .env).",
      authTokenTexts(targetDir).notStarted,
    ])
  })

  it("asks Docker about the name once, and names no install for another name's leftover volumes", async () => {
    const targetDir = makeTargetDir()
    const lookUpInstallContainer = vi.fn(dockerReadyEmptyHost.lookUpInstallContainer)
    const listVolumeNames = vi.fn(() => ["old_mcp_data"])
    const listContainers = vi.fn(() => [])
    const scripted = createScriptedPrompts()

    // --yes starts nothing, so every read here belongs to the identity step.
    await runInit(
      { mode: "local", vaultPath: makeVault(), dir: targetDir, instanceName: "work", yes: true },
      {
        prompts: scripted.prompts,
        ...terminalWithoutClipboard,
        docker: {
          ...dockerReadyEmptyHost,
          lookUpInstallContainer,
          listVolumeNames,
          listContainers,
        },
        fetchFn: fetchNever,
      },
    )

    expect(lookUpInstallContainer.mock.calls).toEqual([["work"]])
    expect(listVolumeNames).toHaveBeenCalledTimes(1)
    expect(listContainers).toHaveBeenCalledTimes(1)
    expect(scripted.logs).toEqual([
      `${join(targetDir, ".env")} — created`,
      "Generated MCP auth token (saved to .env).",
      authTokenTexts(targetDir).notStarted,
    ])
  })

  it("reads no install list when Docker is not running", async () => {
    const listContainers = vi.fn(
      listingOneInstall({ managedBy: "cli", path: "/home/jane/vault-cortex" }),
    )
    const scripted = createScriptedPrompts([[], false])

    const exitCode = await runInit(
      { mode: "local", vaultPath: makeVault(), dir: makeTargetDir(), instanceName: "work" },
      {
        prompts: scripted.prompts,
        ...terminalWithoutClipboard,
        docker: { ...dockerDown, listContainers },
        fetchFn: fetchNever,
      },
    )

    expect(exitCode).toBe(0)
    expect(listContainers).not.toHaveBeenCalled()
  })
})

describe("runInit when Docker can't say whether the name is taken", () => {
  const uncheckedStartWarning = (instanceName: string, targetDir: string): string => {
    return (
      `Nothing was started, because Docker didn't answer when init checked the name "${instanceName}", and a start replaces a container that already has it.\n` +
      "Check that no other install uses the name, then start the server:\n" +
      "  npx vault-cortex@latest list\n" +
      `  npx vault-cortex@latest start --dir '${targetDir}'`
    )
  }

  it.each([
    {
      label: "the container lookup can't be read",
      unread: { lookUpInstallContainer: () => ({ kind: "unknown" as const }) },
    },
    { label: "the volumes can't be listed", unread: { listVolumeNames: () => undefined } },
  ])("saves the name with a warning and starts nothing when $label", async ({ unread }) => {
    const targetDir = makeTargetDir()
    const dockerRun = vi.fn(() => true)
    const stopAndRemoveContainer = vi.fn(() => true)
    // No answer for a start question: asking one fails the test.
    const scripted = createScriptedPrompts([[]])

    const exitCode = await runInit(
      { mode: "local", vaultPath: makeVault(), dir: targetDir, instanceName: "work" },
      {
        prompts: scripted.prompts,
        ...terminalWithoutClipboard,
        docker: { ...dockerReadyEmptyHost, dockerRun, stopAndRemoveContainer, ...unread },
        fetchFn: fetchNever,
      },
    )

    expect(exitCode).toBe(0)
    expect(scripted.warnings).toEqual([
      nameCheckSkippedWarning("work"),
      uncheckedStartWarning("work", targetDir),
    ])
    expect(readIdentityLines(targetDir)).toEqual([
      "PUBLIC_URL=http://localhost:8000",
      "INSTANCE_NAME=work",
      "PORT=8000",
    ])
    expect(dockerRun).not.toHaveBeenCalled()
    expect(stopAndRemoveContainer).not.toHaveBeenCalled()
  })

  it("starts nothing though Docker answers again by the start offer", async () => {
    const targetDir = makeTargetDir()
    const recording = createRecordingDocker()
    const lookUpInstallContainer = vi
      .fn(recording.docker.lookUpInstallContainer)
      .mockReturnValueOnce({ kind: "unknown" })
    const scripted = createScriptedPrompts([[]])

    const exitCode = await runInit(
      { mode: "local", vaultPath: makeVault(), dir: targetDir },
      {
        prompts: scripted.prompts,
        ...terminalWithoutClipboard,
        docker: { ...recording.docker, lookUpInstallContainer },
        fetchFn: fetchNever,
      },
    )

    expect(exitCode).toBe(0)
    expect(recording.calls).toEqual([])
    expect(scripted.warnings).toEqual([
      nameCheckSkippedWarning("vault-cortex"),
      uncheckedStartWarning("vault-cortex", targetDir),
    ])
  })

  it("accepts a typed name it can't check, with the warning, and starts nothing", async () => {
    const targetDir = makeTargetDir()
    const scripted = createScriptedPrompts(["own-name", "work", "8001", []])
    const lookUpInstallContainer: DockerRunner["lookUpInstallContainer"] = (instanceName) => {
      return instanceName === "work"
        ? { kind: "unknown" }
        : dockerWithExisting(["vault-cortex"]).lookUpInstallContainer(instanceName)
    }

    const exitCode = await runInit(
      { mode: "local", vaultPath: makeVault(), dir: targetDir },
      {
        prompts: scripted.prompts,
        ...terminalWithoutClipboard,
        docker: { ...dockerReadyEmptyHost, lookUpInstallContainer },
        fetchFn: fetchNever,
      },
    )

    expect(exitCode).toBe(0)
    expect(scripted.warnings).toEqual([
      nameCheckSkippedWarning("work"),
      uncheckedStartWarning("work", targetDir),
    ])
    expect(readIdentityLines(targetDir)).toEqual([
      "PUBLIC_URL=http://localhost:8001",
      "INSTANCE_NAME=work",
      "PORT=8001",
    ])
  })
})

describe("runInit's start offer on an install the CLI does not run", () => {
  /** A local install's .env and an answer script that re-runs setup over it. */
  const writeExistingInstall = (): { vaultDir: string; targetDir: string } => {
    const vaultDir = makeVault()
    const targetDir = makeTargetDir()
    mkdirSync(targetDir, { recursive: true })
    writeFileSync(
      join(targetDir, ".env"),
      `MCP_AUTH_TOKEN=old\nVAULT_PATH=${vaultDir}\nPUBLIC_URL=http://localhost:8000\n`,
    )
    return { vaultDir, targetDir }
  }

  const RERUN_ANSWERS = [
    true, // re-run setup anyway
    [], // no optional settings
    true, // overwrite the existing file
  ]

  it("writes the .env, then starts nothing when Docker doesn't give its port list", async () => {
    const { vaultDir, targetDir } = writeExistingInstall()
    const recording = createRecordingDocker()
    const scripted = createScriptedPrompts([...RERUN_ANSWERS, true]) // start the server now

    const exitCode = await runInit(
      { mode: "local", vaultPath: vaultDir, dir: targetDir },
      {
        prompts: scripted.prompts,
        ...terminalWithoutClipboard,
        docker: { ...recording.docker, publishedHostPorts: () => undefined },
        fetchFn: fetchNever,
      },
    )

    expect(exitCode).toBe(0)
    expect(scripted.logs).toContain(`${join(targetDir, ".env")} — overwritten`)
    expect(scripted.errors).toEqual([
      "Docker did not say which ports its containers publish, so the CLI can't tell whether port 8000 is free.\n" +
        "Your current server, if any, is still running.\n" +
        "Check that Docker is working, then run:\n" +
        `  npx vault-cortex@latest restart --dir '${targetDir}'`,
    ])
    expect(recording.calls.filter((call) => !call.startsWith("inspect:"))).toEqual([])
  })

  it("prints Compose's way to start in place of the offer, and the connect message points to it", async () => {
    const { vaultDir, targetDir } = writeExistingInstall()
    const recording = createRecordingDocker()
    const scripted = createScriptedPrompts(RERUN_ANSWERS)

    const exitCode = await runInit(
      { mode: "local", vaultPath: vaultDir, dir: targetDir },
      {
        prompts: scripted.prompts,
        ...terminalWithoutClipboard,
        docker: {
          ...recording.docker,
          lookUpInstallContainer: (instanceName) => ({
            kind: "found",
            container: cliContainer(instanceName, {
              installFolder: { managedBy: "compose", path: targetDir },
            }),
          }),
        },
        fetchFn: fetchNever,
      },
    )

    expect(exitCode).toBe(0)
    expect(scripted.errors).toEqual([
      `Docker Compose runs this install from ${targetDir}, so the CLI leaves the server to Compose. Run these with the Compose files and options you started it with:\n` +
        "  docker compose up -d   start the server, or apply a changed .env\n" +
        "  docker compose pull    run this first to upgrade\n" +
        "  docker compose logs    show the server's logs\n" +
        "  docker compose down    stop the server\n" +
        `Setup guide: https://github.com/aliasunder/vault-cortex/blob/main/deploy/local/README.md#updating\n` +
        "To have the CLI run it instead: https://github.com/aliasunder/vault-cortex/blob/main/cli/README.md#compose-installs",
    ])
    expect(recording.calls).toEqual([])
    expect(scripted.prints[0]).toContain(
      "The server was not started — the lines above say how to go on.\n",
    )
    // Not the "start" text: the CLI's start would refuse this install too.
    expect(scripted.logs.at(-1)).toBe(authTokenTexts(targetDir).noClipboard)
  })

  it("points the connect message at the refusal for a container on other storage", async () => {
    const { vaultDir, targetDir } = writeExistingInstall()
    const recording = createRecordingDocker()
    const scripted = createScriptedPrompts(RERUN_ANSWERS)

    const exitCode = await runInit(
      { mode: "local", vaultPath: vaultDir, dir: targetDir },
      {
        prompts: scripted.prompts,
        ...terminalWithoutClipboard,
        docker: {
          ...recording.docker,
          lookUpInstallContainer: (instanceName) => ({
            kind: "found",
            container: cliContainer(instanceName, { mounts: [] }),
          }),
        },
        fetchFn: fetchNever,
      },
    )

    expect(exitCode).toBe(0)
    expect(recording.calls).toEqual([])
    // The answers above overwrote .env, so the refusal speaks only of the server.
    expect(scripted.logs).toContain(`${join(targetDir, ".env")} — overwritten`)
    expect(scripted.errors).toEqual([
      'The container named "vault-cortex" keeps its data somewhere other than the volumes the CLI uses. Re-creating it on those volumes would start the server without that data. The server was not changed.\n' +
        `To start or restart it as it is, use docker start or docker restart. To change a setting or a member, edit ${targetDir}/.env yourself; to apply that or a new image, remove the container and create it again with the command you first used.\n` +
        "Setup guide: https://github.com/aliasunder/vault-cortex/blob/main/deploy/local/README.md",
    ])
    expect(scripted.prints[0]).toContain(
      "\nThe server was not started — the lines above say how to go on.\n",
    )
  })

  it("warns beside a Compose file, and its question defaults to no", async () => {
    const targetDir = makeTargetDir()
    mkdirSync(targetDir, { recursive: true })
    writeFileSync(join(targetDir, "docker-compose.yml"), "services: {}\n")
    const scripted = createScriptedPrompts([[], false])

    const exitCode = await runInit(
      { mode: "local", vaultPath: makeVault(), dir: targetDir },
      {
        prompts: scripted.prompts,
        ...terminalWithoutClipboard,
        docker: dockerReadyEmptyHost,
        fetchFn: fetchNever,
      },
    )

    expect(exitCode).toBe(0)
    expect(scripted.warnings).toEqual([
      `${targetDir} holds a Docker Compose file. Starting here makes the CLI run this install, and docker compose up then fails on the container's name or its port.\n` +
        "To go back to Compose, stop the CLI's container first:\n" +
        `  npx vault-cortex@latest down --dir '${targetDir}'`,
    ])
    expect(scripted.confirmCalls).toEqual([
      { message: "Start the server now with the CLI?", initialValue: false },
    ])
  })
})
