// CLI interactive integration tests — drives the real binary in a PTY via
// node-pty. Complements the unit tests (which use createScriptedPrompts DI)
// by verifying actual terminal rendering, keystroke processing, and end-to-end
// entry point wiring.

import { createServer, type Server } from "node:http"
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs"
import { join } from "node:path"
import { describe, expect, it, onTestFinished } from "vitest"

import {
  createPtyWorkDir,
  drivePty,
  findFreePort,
  killHealthServer,
  seedEnv,
  type PtyPrompt,
} from "./pty-harness.js"

// Down arrow in terminal escape sequences
const DOWN = "\x1b[B"

/** Reads a value that the CLI generated from the install's .env. */
const readSavedSecret = (configDir: string, secretLine: RegExp): string => {
  const secret = secretLine.exec(readFileSync(join(configDir, ".env"), "utf8"))?.[1]

  if (!secret) throw new Error(`no line in .env matches ${secretLine}`)
  return secret
}

const AUTH_TOKEN_LINE = /^MCP_AUTH_TOKEN=([0-9a-f]{64})$/m
const ALEX_SECRET_LINE = /^MEMBER_SECRETS=alex:([0-9a-f]{64})$/m

/** Matches an active .env line that sets a local install's name, port or URL. */
const LOCAL_IDENTITY_LINE = /^(PUBLIC_URL|INSTANCE_NAME|PORT)=/

describe("init local", () => {
  it("completes the happy path (decline start)", async () => {
    const { vaultDir, configDir } = createPtyWorkDir()
    const pidFile = join(configDir, "health-server.pid")
    onTestFinished(() => killHealthServer(pidFile))

    const prompts: PtyPrompt[] = [
      { match: "How do you want to run", send: "\r", label: "mode → local" },
      {
        match: "Path to your Obsidian vault",
        send: `${vaultDir}\r`,
        label: "vault path",
      },
      {
        match: "Where should I put the config",
        send: `${configDir}\r`,
        label: "config dir",
      },
      {
        match: "Any optional settings",
        send: "\r",
        label: "optional settings → skip",
      },
      { match: "Start the server now", send: "n\r", label: "start → no" },
    ]

    const result = await drivePty({
      args: ["init"],
      workDir: vaultDir,
      prompts,
      env: { DOCKER_SHIM_PID_FILE: pidFile },
    })

    expect(result.exitCode).toBe(0)
    expect(result.promptsAnswered).toBe(result.totalPrompts)
    expect(result.transcript).toContain("Done.")
    expect(existsSync(pidFile)).toBe(false)

    const envContent = readFileSync(join(configDir, ".env"), "utf8")
    expect(envContent.split("\n")).toContain(`VAULT_PATH=${vaultDir}`)
    const token = readSavedSecret(configDir, AUTH_TOKEN_LINE)
    expect(result.transcript).toMatch(new RegExp(`Paste your auth token there:\\s+${token}\\s`))
  })

  it("starts nothing beside a Compose file when enter answers the start offer", async () => {
    const { vaultDir, configDir } = createPtyWorkDir()
    const pidFile = join(configDir, "health-server.pid")
    onTestFinished(() => killHealthServer(pidFile))
    mkdirSync(configDir, { recursive: true })
    writeFileSync(join(configDir, "docker-compose.yml"), "services: {}\n")

    const prompts: PtyPrompt[] = [
      { match: "Any optional settings", send: "\r", label: "optional settings → skip" },
      { match: "Start the server now with the CLI", send: "\r", label: "start → enter" },
    ]

    const result = await drivePty({
      args: ["init", "--mode", "local", "--vault-path", vaultDir, "--dir", configDir],
      workDir: vaultDir,
      prompts,
      env: { DOCKER_SHIM_PID_FILE: pidFile },
    })

    expect(result.exitCode).toBe(0)
    expect(result.promptsAnswered).toBe(result.totalPrompts)
    expect(result.transcript).toContain("holds a Docker Compose file")
    expect(existsSync(pidFile)).toBe(false)
  })

  it("gives a second install its own name and port when the default name is in use", async () => {
    const { vaultDir, configDir } = createPtyWorkDir()

    const prompts: PtyPrompt[] = [
      { match: "How do you want to run", send: "\r", label: "mode → local" },
      {
        match: "Path to your Obsidian vault",
        send: `${vaultDir}\r`,
        label: "vault path",
      },
      {
        match: "Where should I put the config",
        send: `${configDir}\r`,
        label: "config dir",
      },
      {
        match: 'An install named "vault-cortex" already exists',
        send: "\r",
        label: "name in use → own name",
      },
      { match: "Name for this install", send: "work\r", label: "name → work" },
      { match: "Host port", send: "8001\r", label: "port → 8001" },
      {
        match: "Any optional settings",
        send: "\r",
        label: "optional settings → skip",
      },
      { match: "Start the server now", send: "n\r", label: "start → no" },
    ]

    const result = await drivePty({
      args: ["init"],
      workDir: vaultDir,
      prompts,
      env: { DOCKER_SHIM_PRESENT: "vault-cortex vault-cortex_mcp_data" },
    })

    expect(result.exitCode).toBe(0)
    expect(result.promptsAnswered).toBe(result.totalPrompts)
    expect(result.transcript).toContain("--transport http work http://localhost:8001/mcp")

    // The .env also holds a random token, so every active identity line
    // stands in for the whole file.
    const identityLines = readFileSync(join(configDir, ".env"), "utf8")
      .split("\n")
      .filter((line) => LOCAL_IDENTITY_LINE.test(line))
    expect(identityLines).toEqual([
      "PUBLIC_URL=http://localhost:8001",
      "INSTANCE_NAME=work",
      "PORT=8001",
    ])
  })

  it("accepts start and passes health check", async () => {
    const { vaultDir, configDir } = createPtyWorkDir()
    // init tests the host port before it starts, so the scenario takes its own.
    const port = await findFreePort()
    const pidFile = join(configDir, "health-server.pid")
    onTestFinished(() => killHealthServer(pidFile))

    const prompts: PtyPrompt[] = [
      { match: "How do you want to run", send: "\r", label: "mode → local" },
      {
        match: "Path to your Obsidian vault",
        send: `${vaultDir}\r`,
        label: "vault path",
      },
      {
        match: "Where should I put the config",
        send: `${configDir}\r`,
        label: "config dir",
      },
      {
        match: "Any optional settings",
        send: "\r",
        label: "optional settings → skip",
      },
      { match: "Start the server now", send: "y\r", label: "start → yes" },
    ]

    const result = await drivePty({
      args: ["init", "--port", String(port)],
      workDir: vaultDir,
      prompts,
      timeoutMs: 45_000,
      env: { DOCKER_SHIM_PID_FILE: pidFile, DOCKER_SHIM_HEALTH_PORT: String(port) },
    })

    expect(result.exitCode).toBe(0)
    expect(result.promptsAnswered).toBe(result.totalPrompts)
    expect(result.transcript).toContain("health check passed")
  })

  it("navigates optional settings with selections", async () => {
    const { vaultDir, configDir } = createPtyWorkDir()

    // PORT is index 8, TZ is index 9 in the settings list.
    // Navigate: 8× down to PORT, space to select, 1× down to TZ, space to select, enter.
    const downToPort = DOWN.repeat(8)
    const selectPortDownToTz = " " + DOWN
    const selectTzAndSubmit = " \r"

    const prompts: PtyPrompt[] = [
      { match: "How do you want to run", send: "\r", label: "mode → local" },
      {
        match: "Path to your Obsidian vault",
        send: `${vaultDir}\r`,
        label: "vault path",
      },
      {
        match: "Where should I put the config",
        send: `${configDir}\r`,
        label: "config dir",
      },
      {
        match: "Any optional settings",
        send: `${downToPort}${selectPortDownToTz}${selectTzAndSubmit}`,
        label: "select PORT + TZ",
      },
      { match: "Host port", send: "9999\r", label: "port → 9999" },
      { match: "IANA timezone", send: "America/Toronto\r", label: "timezone" },
      { match: "Start the server now", send: "n\r", label: "start → no" },
    ]

    const result = await drivePty({
      args: ["init"],
      workDir: vaultDir,
      prompts,
    })

    expect(result.exitCode).toBe(0)
    expect(result.promptsAnswered).toBe(result.totalPrompts)

    const envContent = readFileSync(join(configDir, ".env"), "utf8")
    expect(envContent).toMatch(/^PORT=9999$/m)
    expect(envContent).toMatch(/^TZ=America\/Toronto$/m)
  })
})

describe("init remote", () => {
  it("completes the happy path (decline start)", async () => {
    const { vaultDir, configDir } = createPtyWorkDir()

    const prompts: PtyPrompt[] = [
      {
        match: "How do you want to run",
        send: `${DOWN}\r`,
        label: "mode → remote",
      },
      {
        match: "Where should I put the config",
        send: `${configDir}\r`,
        label: "config dir",
      },
      {
        match: "Public base URL",
        send: "https://vault.example.com\r",
        label: "public URL",
      },
      {
        match: "Generate the token now",
        send: "n\r",
        label: "auto-capture → no",
      },
      {
        match: "Exact name of your Obsidian vault",
        send: "MyVault\r",
        label: "vault name",
      },
      { match: "end-to-end encryption", send: "n\r", label: "E2E → no" },
      {
        match: "Any optional settings",
        send: "\r",
        label: "optional settings → skip",
      },
      { match: "Start the server now", send: "n\r", label: "start → no" },
    ]

    const result = await drivePty({
      args: ["init"],
      workDir: vaultDir,
      prompts,
    })

    expect(result.exitCode).toBe(0)
    expect(result.promptsAnswered).toBe(result.totalPrompts)
    expect(result.transcript).toContain("Done.")
    expect(result.transcript).toContain("No Sync token to save in .env")

    const envContent = readFileSync(join(configDir, ".env"), "utf8")
    expect(envContent).toMatch(/^PUBLIC_URL=https:\/\/vault\.example\.com$/m)
    expect(envContent).toMatch(/^VAULT_NAME=MyVault$/m)
    expect(envContent).toMatch(/^OBSIDIAN_AUTH_TOKEN=$/m)
  })

  it("signs in, picks an encrypted vault and asks again after a rejected password", async () => {
    const { vaultDir, configDir } = createPtyWorkDir()
    const { url, server } = await startObsidianApiServer("pty-remote-token")
    onTestFinished(() => {
      server.close()
    })

    const prompts: PtyPrompt[] = [
      { match: "How do you want to run", send: `${DOWN}\r`, label: "mode → remote" },
      { match: "Where should I put the config", send: `${configDir}\r`, label: "config dir" },
      { match: "Public base URL", send: "https://vault.example.com\r", label: "public URL" },
      { match: "Generate the token now", send: "y\r", label: "auto-capture → yes" },
      { match: "Obsidian account email", send: "user@example.com\r", label: "email" },
      { match: "Password", send: "secret123\r", label: "account password" },
      { match: "Which vault should this server sync", send: "\r", label: "pick Private" },
      {
        match: "Vault encryption password",
        send: "wrong horse battery\r",
        label: "vault password → wrong",
      },
      {
        match: "did not accept that password",
        send: `${VAULT_PASSWORD}\r`,
        label: "vault password → right",
      },
      { match: "Any optional settings", send: "\r", label: "optional settings → skip" },
      { match: "Start the server now", send: "n\r", label: "start → no" },
    ]

    const result = await drivePty({
      args: ["init"],
      workDir: vaultDir,
      prompts,
      env: { OBSIDIAN_API_URL: url },
    })

    expect(result.exitCode).toBe(0)
    expect(result.promptsAnswered).toBe(result.totalPrompts)
    expect(result.transcript).toContain(
      "Obsidian did not accept that password: Invalid encryption password",
    )
    expect(result.transcript).toContain("Password accepted.")

    const envContent = readFileSync(join(configDir, ".env"), "utf8")
    expect(envContent).toMatch(/^VAULT_NAME=Private$/m)
    expect(envContent).toMatch(new RegExp(`^VAULT_PASSWORD=${VAULT_PASSWORD}$`, "m"))
    expect(envContent).toMatch(/^OBSIDIAN_AUTH_TOKEN=pty-remote-token$/m)
  })
})

describe("configure", () => {
  it("toggles READONLY_MODE and writes .env", async () => {
    const { vaultDir, configDir } = createPtyWorkDir()
    seedEnv({ configDir, vaultDir })

    // READONLY_MODE is index 6 in the settings list: 6× down, space, enter
    const navigateToReadonly = DOWN.repeat(6) + " \r"

    const prompts: PtyPrompt[] = [
      {
        match: "Any optional settings",
        send: navigateToReadonly,
        label: "select READONLY_MODE",
      },
      { match: "read-only mode", send: "y\r", label: "readonly → yes" },
      { match: "Restart the container", send: "n\r", label: "restart → no" },
    ]

    const result = await drivePty({
      args: ["configure", "--dir", configDir],
      workDir: vaultDir,
      prompts,
    })

    expect(result.exitCode).toBe(0)
    expect(result.promptsAnswered).toBe(result.totalPrompts)
    expect(result.transcript).toContain("Updated")

    const envContent = readFileSync(join(configDir, ".env"), "utf8")
    expect(envContent).toMatch(/^READONLY_MODE=true$/m)
  })

  it("turns upload links on in a .env that has no line for them, and prints the guide", async () => {
    const { vaultDir, configDir } = createPtyWorkDir()
    seedEnv({ configDir, vaultDir })

    // UPLOAD_LINKS_ENABLED is index 5 in the settings list: 5× down, space, enter
    const navigateToUploadLinks = DOWN.repeat(5) + " \r"

    const prompts: PtyPrompt[] = [
      {
        match: "Any optional settings",
        send: navigateToUploadLinks,
        label: "select UPLOAD_LINKS_ENABLED",
      },
      { match: "Enable upload links", send: "y\r", label: "upload links → yes" },
      { match: "Restart the container", send: "n\r", label: "restart → no" },
    ]

    const result = await drivePty({
      args: ["configure", "--dir", configDir],
      workDir: vaultDir,
      prompts,
    })

    expect(result.exitCode).toBe(0)
    expect(result.promptsAnswered).toBe(result.totalPrompts)
    expect(result.transcript).toContain("deploy/local/README.md#upload-links")

    const envContent = readFileSync(join(configDir, ".env"), "utf8")
    expect(envContent.match(/^UPLOAD_LINKS_ENABLED=.*$/gm)).toEqual(["UPLOAD_LINKS_ENABLED=true"])
  })
})

// The pinned obsidian-headless CLI derives this hash for the password
// "correct horse battery" and the salt "vault-salt-1" at encryption version 3
// (the server's vault-key test pins the same vector). It is not a secret.
const VAULT_PASSWORD = "correct horse battery"
const VAULT_KEY_HASH = "60aa76a8ebdc3bd3fff0670081c08bc8056407f765a1c7b0918cc7077639a398" // gitleaks:allow

/** The stub's answer to one request path and JSON body. */
const answerObsidianRequest = (params: { path: string; body: unknown; token: string }): unknown => {
  const { path, body, token } = params

  if (path === "/user/signin") return { token }
  if (path === "/vault/list") {
    return {
      vaults: [
        {
          id: "vault-private",
          name: "Private",
          password: "",
          salt: "vault-salt-1",
          host: "sync-1.obsidian.md",
          encryption_version: 3,
        },
      ],
      shared: [],
    }
  }
  // /vault/access accepts only the Sync CLI's hash of VAULT_PASSWORD.
  const keyHash = typeof body === "object" && body !== null && "keyhash" in body ? body.keyhash : ""
  return keyHash === VAULT_KEY_HASH ? {} : { error: "Invalid encryption password" }
}

/**
 * Starts a local stand-in for Obsidian's API: sign-in returns `token`, the
 * listing holds one encrypted vault, and the key check accepts only
 * VAULT_PASSWORD. Used with the OBSIDIAN_API_URL env var seam.
 */
const startObsidianApiServer = (token: string): Promise<{ url: string; server: Server }> => {
  return new Promise((resolvePromise) => {
    const server = createServer((req, res) => {
      const chunks: Buffer[] = []
      req.on("data", (chunk: Buffer) => chunks.push(chunk))
      req.on("end", () => {
        if (!req.url) throw new Error("stub request has no URL")
        const body: unknown = JSON.parse(Buffer.concat(chunks).toString("utf8"))
        res.writeHead(200, { "Content-Type": "application/json" })
        res.end(JSON.stringify(answerObsidianRequest({ path: req.url, body, token })))
      })
    })
    server.listen(0, "127.0.0.1", () => {
      const addr = server.address()
      const port = typeof addr === "object" && addr ? addr.port : 0
      resolvePromise({ url: `http://127.0.0.1:${port}`, server })
    })
  })
}

describe("get-auth-token", () => {
  it("shows a person the address and the token", async () => {
    const { vaultDir, configDir } = createPtyWorkDir()
    seedEnv({ configDir, vaultDir })

    const result = await drivePty({
      args: ["get-auth-token", "--dir", configDir],
      workDir: vaultDir,
      prompts: [],
    })

    expect(result.exitCode).toBe(0)
    expect(result.transcript).toMatch(
      /Address:\s+http:\/\/localhost:8000\/mcp\s+Auth token:\s+test-token\s/,
    )
  })

  // The stand-in xclip is found through DISPLAY, which only Linux reads.
  it.runIf(process.platform === "linux")(
    "puts exactly the token on the clipboard with --copy, and shows it nowhere",
    async () => {
      const { vaultDir, configDir } = createPtyWorkDir()
      seedEnv({ configDir, vaultDir })
      const clipboardFile = join(vaultDir, "clipboard.txt")

      const result = await drivePty({
        args: ["get-auth-token", "--dir", configDir, "--copy"],
        workDir: vaultDir,
        prompts: [],
        env: { DISPLAY: ":0", XCLIP_SHIM_FILE: clipboardFile },
      })

      expect(result.exitCode).toBe(0)
      expect(readFileSync(clipboardFile, "utf8")).toBe("test-token")
      expect(result.transcript).toContain("Auth token copied.")
      // The stand-in xclip prints the token too, so this also shows that its output stays hidden.
      expect(result.transcript).not.toContain("test-token")
    },
  )
})

describe("member add", () => {
  it("restarts the server, then shows the address and the secret to send", async () => {
    const { vaultDir, configDir } = createPtyWorkDir()
    const pidFile = join(configDir, "health-server.pid")
    onTestFinished(() => killHealthServer(pidFile))
    const port = await findFreePort()
    seedEnv({ configDir, vaultDir, port, authToken: "f".repeat(64) })

    const result = await drivePty({
      args: ["member", "add", "alex", "--dir", configDir],
      workDir: vaultDir,
      prompts: [],
      env: {
        DOCKER_SHIM_PID_FILE: pidFile,
        DOCKER_SHIM_HEALTH_PORT: String(port),
        DOCKER_SHIM_PRESENT: "vault-cortex",
      },
    })

    expect(result.exitCode).toBe(0)
    const secret = readSavedSecret(configDir, ALEX_SECRET_LINE)
    expect(result.transcript).toMatch(
      new RegExp(
        `alex's secret works now\\.[\\s\\S]+Address:\\s+http://localhost:${port}/mcp\\s+Secret:\\s+${secret}\\s`,
      ),
    )
  })
})

// An agent can run a command in a terminal of its own, so the terminal alone would show it the secret.
describe("an AI agent in a terminal", () => {
  const AGENT_ENV = { GEMINI_CLI: "1" }
  const AGENT_REASON =
    "It isn't shown here, because an AI agent ran this command (GEMINI_CLI is set)."

  it("sets up a server with init and sees no token", async () => {
    const { vaultDir, configDir } = createPtyWorkDir()

    const result = await drivePty({
      args: ["init", "--mode", "local", "--vault-path", vaultDir, "--dir", configDir],
      workDir: vaultDir,
      prompts: [
        { match: "Any optional settings", send: "\r", label: "optional settings → skip" },
        { match: "Start the server now", send: "n\r", label: "start → no" },
      ],
      env: AGENT_ENV,
    })

    expect(result.exitCode).toBe(0)
    expect(result.promptsAnswered).toBe(result.totalPrompts)
    expect(result.transcript).toContain(
      `The auth token is saved in ${configDir}/.env. ${AGENT_REASON}`,
    )
    expect(result.transcript).not.toContain(readSavedSecret(configDir, AUTH_TOKEN_LINE))
  })

  it("is refused by get-auth-token", async () => {
    const { vaultDir, configDir } = createPtyWorkDir()
    seedEnv({ configDir, vaultDir })

    const result = await drivePty({
      args: ["get-auth-token", "--dir", configDir],
      workDir: vaultDir,
      prompts: [],
      env: AGENT_ENV,
    })

    expect(result.exitCode).toBe(1)
    expect(result.transcript).toContain(
      `The auth token is saved in ${configDir}/.env. ${AGENT_REASON}`,
    )
    expect(result.transcript).not.toContain("test-token")
  })

  it("adds a member with member add and sees no secret", async () => {
    const { vaultDir, configDir } = createPtyWorkDir()
    const pidFile = join(configDir, "health-server.pid")
    onTestFinished(() => killHealthServer(pidFile))
    const port = await findFreePort()
    seedEnv({ configDir, vaultDir, port, authToken: "f".repeat(64) })

    const result = await drivePty({
      args: ["member", "add", "alex", "--dir", configDir],
      workDir: vaultDir,
      prompts: [],
      env: {
        ...AGENT_ENV,
        DOCKER_SHIM_PID_FILE: pidFile,
        DOCKER_SHIM_HEALTH_PORT: String(port),
        DOCKER_SHIM_PRESENT: "vault-cortex",
      },
    })

    expect(result.exitCode).toBe(0)
    expect(result.transcript).toContain("alex's secret works now.")
    expect(result.transcript).toContain(AGENT_REASON)
    expect(result.transcript).not.toContain(readSavedSecret(configDir, ALEX_SECRET_LINE))
  })

  it("is refused by get-sync-token before the sign-in", async () => {
    const { vaultDir } = createPtyWorkDir()

    const result = await drivePty({
      args: ["get-sync-token"],
      workDir: vaultDir,
      prompts: [],
      env: AGENT_ENV,
    })

    expect(result.exitCode).toBe(1)
    expect(result.transcript).toContain(
      "The Sync token isn't shown here, because an AI agent ran this command (GEMINI_CLI is set).",
    )
    expect(result.transcript).not.toContain("Obsidian account email")
  })
})

describe("get-sync-token", () => {
  it("signs in and prints the token", async () => {
    const { vaultDir } = createPtyWorkDir()
    const { url, server } = await startObsidianApiServer("pty-test-token")
    onTestFinished(() => {
      server.close()
    })

    const prompts: PtyPrompt[] = [
      {
        match: "Obsidian account email",
        send: "user@example.com\r",
        label: "email",
      },
      { match: "Password", send: "secret123\r", label: "password" },
    ]

    const result = await drivePty({
      args: ["get-sync-token"],
      workDir: vaultDir,
      prompts,
      env: { OBSIDIAN_API_URL: url },
    })

    expect(result.exitCode).toBe(0)
    expect(result.promptsAnswered).toBe(result.totalPrompts)
    expect(result.transcript).toContain("pty-test-token")
    expect(result.transcript).toContain("Done.")
  })

  it("writes the token to .env with --dir", async () => {
    const { vaultDir, configDir } = createPtyWorkDir()
    const { url, server } = await startObsidianApiServer("pty-dir-token")
    onTestFinished(() => {
      server.close()
    })

    mkdirSync(configDir, { recursive: true })
    writeFileSync(
      join(configDir, ".env"),
      "MCP_AUTH_TOKEN=test-token\nOBSIDIAN_AUTH_TOKEN=\nVAULT_NAME=TestVault\nPUBLIC_URL=http://localhost:8000\n",
    )

    const prompts: PtyPrompt[] = [
      {
        match: "Obsidian account email",
        send: "user@example.com\r",
        label: "email",
      },
      { match: "Password", send: "secret123\r", label: "password" },
    ]

    const result = await drivePty({
      args: ["get-sync-token", "--dir", configDir],
      workDir: vaultDir,
      prompts,
      env: { OBSIDIAN_API_URL: url },
    })

    expect(result.exitCode).toBe(0)
    expect(result.promptsAnswered).toBe(result.totalPrompts)
    expect(result.transcript).toContain("Sync token written to")
    expect(result.transcript).toContain("npx vault-cortex@latest start")
    expect(result.transcript).toContain("Done.")

    const envContent = readFileSync(join(configDir, ".env"), "utf8")
    expect(envContent).toMatch(/^OBSIDIAN_AUTH_TOKEN=pty-dir-token$/m)
  })
})

describe("non-interactive commands", () => {
  it("upgrade pulls and starts", async () => {
    const { vaultDir, configDir } = createPtyWorkDir()
    const pidFile = join(configDir, "health-server.pid")
    onTestFinished(() => killHealthServer(pidFile))
    const port = await findFreePort()
    seedEnv({ configDir, vaultDir, port })

    const result = await drivePty({
      args: ["upgrade", "--dir", configDir],
      workDir: vaultDir,
      prompts: [],
      env: {
        DOCKER_SHIM_PID_FILE: pidFile,
        DOCKER_SHIM_HEALTH_PORT: String(port),
        DOCKER_SHIM_PRESENT: "vault-cortex",
      },
    })

    expect(result.exitCode).toBe(0)
    expect(result.transcript).toContain("Upgrade complete")
  })

  it("down reports no container when none exists", async () => {
    const { vaultDir, configDir } = createPtyWorkDir()
    seedEnv({ configDir, vaultDir })

    const result = await drivePty({
      args: ["down", "--dir", configDir],
      workDir: vaultDir,
      prompts: [],
    })

    expect(result.exitCode).toBe(0)
    expect(result.transcript).toContain("No vault-cortex container found")
  })

  it("down stops and removes an existing container, by its ID", async () => {
    const { vaultDir, configDir } = createPtyWorkDir()
    seedEnv({ configDir, vaultDir })
    const removedFile = join(configDir, "removed-containers")

    const result = await drivePty({
      args: ["down", "--dir", configDir],
      workDir: vaultDir,
      prompts: [],
      env: { DOCKER_SHIM_PRESENT: "vault-cortex", DOCKER_SHIM_REMOVED_FILE: removedFile },
    })

    expect(result.exitCode).toBe(0)
    expect(result.transcript).toContain("Container stopped and removed")
    expect(readFileSync(removedFile, "utf8")).toBe("shim-id-vault-cortex\n")
  })

  it("restart completes the full cycle and prints the server's address", async () => {
    const { vaultDir, configDir } = createPtyWorkDir()
    const pidFile = join(configDir, "health-server.pid")
    onTestFinished(() => killHealthServer(pidFile))
    const port = await findFreePort()
    seedEnv({ configDir, vaultDir, port })

    const result = await drivePty({
      args: ["restart", "--dir", configDir],
      workDir: vaultDir,
      prompts: [],
      env: {
        DOCKER_SHIM_PID_FILE: pidFile,
        DOCKER_SHIM_HEALTH_PORT: String(port),
        DOCKER_SHIM_PRESENT: "vault-cortex",
      },
    })

    expect(result.exitCode).toBe(0)
    expect(result.transcript).toContain(`Address: http://localhost:${port}/mcp`)
    expect(result.transcript).toContain("Restart complete")
  })

  it("start reports a server waiting at its Obsidian Sync sign-in page", async () => {
    const { vaultDir, configDir } = createPtyWorkDir()
    const pidFile = join(configDir, "health-server.pid")
    onTestFinished(() => killHealthServer(pidFile))
    const port = await findFreePort()
    mkdirSync(configDir, { recursive: true })
    writeFileSync(
      join(configDir, ".env"),
      `MCP_AUTH_TOKEN=test-token\nOBSIDIAN_AUTH_TOKEN=\nVAULT_NAME=TestVault\nPORT=${port}\nPUBLIC_URL=http://localhost:${port}\n`,
    )

    const result = await drivePty({
      args: ["start", "--dir", configDir],
      workDir: vaultDir,
      prompts: [],
      env: {
        DOCKER_SHIM_PID_FILE: pidFile,
        DOCKER_SHIM_HEALTH_PORT: String(port),
        DOCKER_SHIM_HEALTH_MODE: "setup",
      },
    })

    expect(result.exitCode).toBe(0)
    expect(result.transcript).toContain("waiting at its Obsidian Sync sign-in page")
    expect(result.transcript).toContain("get-sync-token --dir")
    expect(result.transcript).not.toContain("health check passed")
    expect(result.transcript).not.toContain("Start complete")
  })

  it("start names the docker group fix when the runtime refuses this user", async () => {
    const { vaultDir, configDir } = createPtyWorkDir()
    seedEnv({ configDir, vaultDir, port: await findFreePort() })

    const result = await drivePty({
      args: ["start", "--dir", configDir],
      workDir: vaultDir,
      prompts: [],
      env: { DOCKER_SHIM_INFO_DENIED: "1" },
    })

    // The docker group fix is Docker Engine's on Linux; other platforms get the general line.
    const accessFixLine =
      process.platform === "linux"
        ? "sudo usermod -aG docker $USER"
        : "Check that your user may use your container runtime."
    expect(result.exitCode).toBe(1)
    expect(result.transcript).toContain("refused access to this user (permission denied)")
    expect(result.transcript).toContain(accessFixLine)
  })

  it("reports docker run failure", async () => {
    const { vaultDir, configDir } = createPtyWorkDir()
    seedEnv({ configDir, vaultDir, port: await findFreePort() })

    const result = await drivePty({
      args: ["restart", "--dir", configDir],
      workDir: vaultDir,
      prompts: [],
      env: { DOCKER_SHIM_RUN_FAIL: "1" },
    })

    expect(result.exitCode).toBe(1)
    expect(result.transcript).toContain("docker run failed")
  })
})

describe("input validation re-prompts", () => {
  it("rejects glob characters in vault path and re-prompts", async () => {
    const { vaultDir, configDir } = createPtyWorkDir()

    const prompts: PtyPrompt[] = [
      { match: "How do you want to run", send: "\r", label: "mode → local" },
      {
        match: "Path to your Obsidian vault",
        send: "/path/to/*vault\r",
        label: "vault path → glob (rejected)",
      },
      {
        match: "glob characters",
        send: `${vaultDir}\r`,
        label: "re-prompt → valid path",
      },
      {
        match: "Where should I put the config",
        send: `${configDir}\r`,
        label: "config dir",
      },
      {
        match: "Any optional settings",
        send: "\r",
        label: "optional settings → skip",
      },
      { match: "Start the server now", send: "n\r", label: "start → no" },
    ]

    const result = await drivePty({
      args: ["init"],
      workDir: vaultDir,
      prompts,
    })

    expect(result.exitCode).toBe(0)
    expect(result.promptsAnswered).toBe(result.totalPrompts)
    expect(result.transcript).toContain("Vault path must not contain glob characters")
  })

  it("rejects credentials in PUBLIC_URL and re-prompts", async () => {
    const { vaultDir, configDir } = createPtyWorkDir()

    const prompts: PtyPrompt[] = [
      {
        match: "How do you want to run",
        send: `${DOWN}\r`,
        label: "mode → remote",
      },
      {
        match: "Where should I put the config",
        send: `${configDir}\r`,
        label: "config dir",
      },
      {
        match: "Public base URL",
        send: "https://user:pass@vault.example.com\r",
        label: "PUBLIC_URL → credentials (rejected)",
      },
      {
        match: "credentials",
        send: "https://vault.example.com\r",
        label: "re-prompt → valid URL",
      },
      {
        match: "Generate the token now",
        send: "n\r",
        label: "auto-capture → no",
      },
      {
        match: "Exact name of your Obsidian vault",
        send: "TestVault\r",
        label: "vault name",
      },
      { match: "end-to-end encryption", send: "n\r", label: "E2E → no" },
      {
        match: "Any optional settings",
        send: "\r",
        label: "optional settings → skip",
      },
      { match: "Start the server now", send: "n\r", label: "start → no" },
    ]

    const result = await drivePty({
      args: ["init"],
      workDir: vaultDir,
      prompts,
    })

    expect(result.exitCode).toBe(0)
    expect(result.promptsAnswered).toBe(result.totalPrompts)
    expect(result.transcript).toContain("PUBLIC_URL must not contain credentials")
  })

  it("rejects a query string in PUBLIC_URL and re-prompts", async () => {
    const { vaultDir, configDir } = createPtyWorkDir()

    const prompts: PtyPrompt[] = [
      {
        match: "How do you want to run",
        send: `${DOWN}\r`,
        label: "mode → remote",
      },
      {
        match: "Where should I put the config",
        send: `${configDir}\r`,
        label: "config dir",
      },
      {
        match: "Public base URL",
        send: "https://vault.example.com/?tab=2\r",
        label: "PUBLIC_URL → query string (rejected)",
      },
      {
        match: "query string",
        send: "https://vault.example.com\r",
        label: "re-prompt → valid URL",
      },
      {
        match: "Generate the token now",
        send: "n\r",
        label: "auto-capture → no",
      },
      {
        match: "Exact name of your Obsidian vault",
        send: "TestVault\r",
        label: "vault name",
      },
      { match: "end-to-end encryption", send: "n\r", label: "E2E → no" },
      {
        match: "Any optional settings",
        send: "\r",
        label: "optional settings → skip",
      },
      { match: "Start the server now", send: "n\r", label: "start → no" },
    ]

    const result = await drivePty({
      args: ["init"],
      workDir: vaultDir,
      prompts,
    })

    expect(result.exitCode).toBe(0)
    expect(result.promptsAnswered).toBe(result.totalPrompts)
    expect(result.transcript).toContain("no query string")
  })

  it("rejects traversal in MEMORY_DIR and re-prompts", async () => {
    const { vaultDir, configDir } = createPtyWorkDir()

    // MEMORY_DIR is index 1 in the settings list: 1× down, space, enter
    const selectMemoryDir = DOWN + " \r"

    const prompts: PtyPrompt[] = [
      { match: "How do you want to run", send: "\r", label: "mode → local" },
      {
        match: "Path to your Obsidian vault",
        send: `${vaultDir}\r`,
        label: "vault path",
      },
      {
        match: "Where should I put the config",
        send: `${configDir}\r`,
        label: "config dir",
      },
      {
        match: "Any optional settings",
        send: selectMemoryDir,
        label: "select MEMORY_DIR",
      },
      {
        match: "Vault folder for the memory files",
        send: "../secret\r",
        label: "memory dir → traversal (rejected)",
      },
      {
        match: "Path traversal",
        send: "My Notes\r",
        label: "re-prompt → valid folder",
      },
      { match: "Start the server now", send: "n\r", label: "start → no" },
    ]

    const result = await drivePty({
      args: ["init"],
      workDir: vaultDir,
      prompts,
    })

    expect(result.exitCode).toBe(0)
    expect(result.promptsAnswered).toBe(result.totalPrompts)
    expect(result.transcript).toContain("Path traversal (..) is not allowed")
  })

  it("rejects digits outside brackets in DAILY_NOTES_FORMAT and re-prompts", async () => {
    const { vaultDir, configDir } = createPtyWorkDir()

    // DAILY_NOTES_FORMAT is index 3 in the settings list: 3× down, space, enter
    const selectFormat = DOWN.repeat(3) + " \r"

    const prompts: PtyPrompt[] = [
      { match: "How do you want to run", send: "\r", label: "mode → local" },
      {
        match: "Path to your Obsidian vault",
        send: `${vaultDir}\r`,
        label: "vault path",
      },
      {
        match: "Where should I put the config",
        send: `${configDir}\r`,
        label: "config dir",
      },
      {
        match: "Any optional settings",
        send: selectFormat,
        label: "select DAILY_NOTES_FORMAT",
      },
      {
        match: "Filename date format",
        send: "2024-MM-DD\r",
        label: "format → digits (rejected)",
      },
      {
        match: "Moment tokens",
        send: "YYYY-MM-DD\r",
        label: "re-prompt → valid format",
      },
      { match: "Start the server now", send: "n\r", label: "start → no" },
    ]

    const result = await drivePty({
      args: ["init"],
      workDir: vaultDir,
      prompts,
    })

    expect(result.exitCode).toBe(0)
    expect(result.promptsAnswered).toBe(result.totalPrompts)
    expect(result.transcript).toContain("Date format should use Moment tokens")
  })
})
