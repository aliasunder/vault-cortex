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

/** Matches an active .env line that sets a local install's name, port or URL. */
const LOCAL_IDENTITY_LINE = /^(PUBLIC_URL|INSTANCE_NAME|PORT)=/

/** The token in the install's .env. */
const readAuthToken = (configDir: string): string => {
  const envContent = readFileSync(join(configDir, ".env"), "utf8")
  const token = /^MCP_AUTH_TOKEN=(\S+)$/m.exec(envContent)?.[1]

  if (!token) throw new Error("the .env holds no token")
  return token
}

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
    const token = readAuthToken(configDir)
    expect(token).toMatch(/^[0-9a-f]{64}$/)
    expect(result.transcript).toContain("Nothing copied: the server wasn't started. To start it:")
    expect(result.transcript).not.toContain(token)
  })

  it("shows the token below the connect message with --show", async () => {
    const { vaultDir, configDir } = createPtyWorkDir()

    const result = await drivePty({
      args: ["init", "--mode", "local", "--vault-path", vaultDir, "--dir", configDir, "--show"],
      workDir: vaultDir,
      prompts: [
        { match: "Any optional settings", send: "\r", label: "optional settings → skip" },
        { match: "Start the server now", send: "n\r", label: "start → no" },
      ],
    })

    expect(result.exitCode).toBe(0)
    expect(result.promptsAnswered).toBe(result.totalPrompts)
    const [, belowConnectMessage] = result.transcript.split("Full docs:")
    expect(belowConnectMessage).toContain("Nothing copied. Your auth token:")
    expect(belowConnectMessage).toContain(readAuthToken(configDir))
  })

  // The stand-in xclip is found through DISPLAY, which only Linux reads.
  it.runIf(process.platform === "linux")(
    "puts the token on the clipboard once the server is up, and says so below the connect message",
    async () => {
      const { vaultDir, configDir } = createPtyWorkDir()
      const pidFile = join(configDir, "health-server.pid")
      onTestFinished(() => killHealthServer(pidFile))
      const port = await findFreePort()
      const clipboardFile = join(vaultDir, "clipboard.txt")

      const result = await drivePty({
        args: [
          ...["init", "--mode", "local", "--vault-path", vaultDir, "--dir", configDir],
          ...["--port", String(port)],
        ],
        workDir: vaultDir,
        prompts: [
          { match: "Any optional settings", send: "\r", label: "optional settings → skip" },
          { match: "Start the server now", send: "\r", label: "start → yes" },
        ],
        env: {
          DISPLAY: ":0",
          XCLIP_SHIM_FILE: clipboardFile,
          DOCKER_SHIM_PID_FILE: pidFile,
          DOCKER_SHIM_HEALTH_PORT: String(port),
        },
      })

      expect(result.exitCode).toBe(0)
      expect(result.promptsAnswered).toBe(result.totalPrompts)
      const token = readAuthToken(configDir)
      expect(readFileSync(clipboardFile, "utf8")).toBe(token)
      expect(result.transcript).not.toContain(token)
      const [, belowConnectMessage] = result.transcript.split("Full docs:")
      expect(belowConnectMessage).toContain("Your auth token is on your clipboard.")
    },
  )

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
      // The enter after "y" must not answer the question below.
      { match: "Start the server now", send: "y\r", label: "start → yes" },
      { match: "Show your auth token on this screen", send: "y", label: "show → yes" },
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
    expect(result.transcript).toMatch(/Nothing copied\. Your auth token:\s+[0-9a-f]{64}\s/)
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
  it.runIf(process.platform === "linux")(
    "puts exactly the token on the clipboard and shows it nowhere",
    async () => {
      const { vaultDir, configDir } = createPtyWorkDir()
      seedEnv({ configDir, vaultDir })
      const clipboardFile = join(vaultDir, "clipboard.txt")

      const result = await drivePty({
        args: ["get-auth-token", "--dir", configDir],
        workDir: vaultDir,
        prompts: [],
        env: { DISPLAY: ":0", XCLIP_SHIM_FILE: clipboardFile },
      })

      expect(result.exitCode).toBe(0)
      expect(result.transcript).toContain("Your auth token is on your clipboard.")
      // seedEnv's token. The stand-in xclip prints it too, so this also shows that its output stays hidden.
      expect(result.transcript).not.toContain("test-token")
      expect(readFileSync(clipboardFile, "utf8")).toBe("test-token")
    },
  )

  it("asks before it shows the token when no clipboard program is found, and --show skips the question", async () => {
    const { vaultDir, configDir } = createPtyWorkDir()
    seedEnv({ configDir, vaultDir })
    const question = "No clipboard here. Show your auth token on this screen?"

    const accepted = await drivePty({
      args: ["get-auth-token", "--dir", configDir],
      workDir: vaultDir,
      prompts: [{ match: question, send: "y", label: "show → yes" }],
    })
    const declined = await drivePty({
      args: ["get-auth-token", "--dir", configDir],
      workDir: vaultDir,
      prompts: [{ match: question, send: "\r", label: "show → enter keeps no" }],
    })

    expect(accepted.exitCode).toBe(0)
    expect(accepted.promptsAnswered).toBe(accepted.totalPrompts)
    expect(accepted.transcript).toContain("test-token")
    expect(declined.exitCode).toBe(1)
    expect(declined.promptsAnswered).toBe(declined.totalPrompts)
    expect(declined.transcript).toContain("Nothing copied or shown.")
    expect(declined.transcript).toContain(`get-auth-token --dir '${configDir}' --show`)
    expect(declined.transcript).not.toContain("test-token")

    const shownResult = await drivePty({
      args: ["get-auth-token", "--dir", configDir, "--show"],
      workDir: vaultDir,
      prompts: [],
    })

    expect(shownResult.exitCode).toBe(0)
    expect(shownResult.transcript).toContain("Nothing copied. Your auth token:")
    expect(shownResult.transcript).toContain("test-token")
  })
})

describe("get-sync-token", () => {
  const signInPrompts: PtyPrompt[] = [
    { match: "Obsidian account email", send: "user@example.com\r", label: "email" },
    { match: "Password", send: "secret123\r", label: "password" },
  ]

  it.runIf(process.platform === "linux")(
    "signs in and puts the token on the clipboard without showing it",
    async () => {
      const { vaultDir } = createPtyWorkDir()
      const { url, server } = await startObsidianApiServer("pty-test-token")
      onTestFinished(() => {
        server.close()
      })
      const clipboardFile = join(vaultDir, "clipboard.txt")

      const result = await drivePty({
        args: ["get-sync-token"],
        workDir: vaultDir,
        prompts: signInPrompts,
        env: { OBSIDIAN_API_URL: url, DISPLAY: ":0", XCLIP_SHIM_FILE: clipboardFile },
      })

      expect(result.exitCode).toBe(0)
      expect(result.promptsAnswered).toBe(result.totalPrompts)
      expect(readFileSync(clipboardFile, "utf8")).toBe("pty-test-token")
      expect(result.transcript).toContain("Your Sync token is on your clipboard.")
      expect(result.transcript).not.toContain("pty-test-token")
    },
  )

  it("asks before it shows the token when no clipboard program is found", async () => {
    const { vaultDir } = createPtyWorkDir()
    const { url, server } = await startObsidianApiServer("pty-test-token")
    onTestFinished(() => {
      server.close()
    })
    const question = "No clipboard here. Show your Sync token on this screen?"

    const accepted = await drivePty({
      args: ["get-sync-token"],
      workDir: vaultDir,
      prompts: [{ match: question, send: "y", label: "show → yes" }, ...signInPrompts],
      env: { OBSIDIAN_API_URL: url },
    })
    const declined = await drivePty({
      args: ["get-sync-token"],
      workDir: vaultDir,
      prompts: [{ match: question, send: "\r", label: "show → enter keeps no" }],
      env: { OBSIDIAN_API_URL: url },
    })

    expect(accepted.exitCode).toBe(0)
    expect(accepted.promptsAnswered).toBe(accepted.totalPrompts)
    expect(accepted.transcript).toContain("pty-test-token")
    expect(declined.exitCode).toBe(1)
    expect(declined.promptsAnswered).toBe(declined.totalPrompts)
    expect(declined.transcript).toContain("Nothing copied or shown.")
    expect(declined.transcript).not.toContain("Obsidian account email")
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

    const result = await drivePty({
      args: ["get-sync-token", "--dir", configDir],
      workDir: vaultDir,
      prompts: signInPrompts,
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

describe("member secrets", () => {
  /** The secret after `alex:` in the install's .env. */
  const readMemberSecret = (configDir: string): string => {
    const envContent = readFileSync(join(configDir, ".env"), "utf8")
    const secret = /^MEMBER_SECRETS=alex:([0-9a-f]{64})$/m.exec(envContent)?.[1]

    if (!secret) throw new Error("the .env lists no member named alex")
    return secret
  }

  it.runIf(process.platform === "linux")(
    "member add restarts the server and copies the secret, and member get-secret copies it again",
    async () => {
      const { vaultDir, configDir } = createPtyWorkDir()
      const pidFile = join(configDir, "health-server.pid")
      onTestFinished(() => killHealthServer(pidFile))
      const port = await findFreePort()
      seedEnv({ configDir, vaultDir, port, authToken: "f".repeat(64) })
      const clipboardFile = join(vaultDir, "clipboard.txt")
      const env = {
        DISPLAY: ":0",
        XCLIP_SHIM_FILE: clipboardFile,
        DOCKER_SHIM_PID_FILE: pidFile,
        DOCKER_SHIM_HEALTH_PORT: String(port),
        DOCKER_SHIM_PRESENT: "vault-cortex",
      }

      const added = await drivePty({
        args: ["member", "add", "alex", "--dir", configDir],
        workDir: vaultDir,
        prompts: [],
        env,
      })

      expect(added.exitCode).toBe(0)
      const secret = readMemberSecret(configDir)
      expect(readFileSync(clipboardFile, "utf8")).toBe(secret)
      expect(added.transcript).toContain("alex's secret is on your clipboard.")
      expect(added.transcript).not.toContain(secret)

      writeFileSync(clipboardFile, "something else")
      const got = await drivePty({
        args: ["member", "get-secret", "alex", "--dir", configDir],
        workDir: vaultDir,
        prompts: [],
        env,
      })

      expect(got.exitCode).toBe(0)
      expect(readFileSync(clipboardFile, "utf8")).toBe(secret)
      expect(got.transcript).not.toContain(secret)
    },
  )
})

describe("a command that re-creates the server where no clipboard program is found", () => {
  it.each([
    {
      label: "the first start",
      args: ["start"],
      question: "No clipboard here. Show your auth token on this screen?",
      presentContainer: "",
      shows: /Nothing copied\. Your auth token:\s+f{64}\s/,
      outro: "Start complete.",
    },
    {
      label: "member add",
      args: ["member", "add", "alex"],
      question: "alex is saved. No clipboard here. Show alex's secret on this screen?",
      presentContainer: "vault-cortex",
      shows: /Nothing copied\. alex's secret:\s+[0-9a-f]{64}\s/,
      outro: "Member added.",
    },
  ])("asks at the end of $label, and shows the secret after a yes", async (askCase) => {
    const { vaultDir, configDir } = createPtyWorkDir()
    const pidFile = join(configDir, "health-server.pid")
    onTestFinished(() => killHealthServer(pidFile))
    const port = await findFreePort()
    seedEnv({ configDir, vaultDir, port, authToken: "f".repeat(64) })

    const result = await drivePty({
      args: [...askCase.args, "--dir", configDir],
      workDir: vaultDir,
      prompts: [{ match: askCase.question, send: "y", label: "show → yes" }],
      env: {
        DOCKER_SHIM_PID_FILE: pidFile,
        DOCKER_SHIM_HEALTH_PORT: String(port),
        DOCKER_SHIM_PRESENT: askCase.presentContainer,
      },
    })

    expect(result.exitCode).toBe(0)
    expect(result.promptsAnswered).toBe(result.totalPrompts)
    expect(result.transcript).toMatch(askCase.shows)
    expect(result.transcript).toContain(askCase.outro)
  })
})

describe("member add on a Docker Compose install", () => {
  it("asks before it shows the entry when no clipboard program is found, and saves nothing", async () => {
    const { vaultDir, configDir } = createPtyWorkDir()
    seedEnv({ configDir, vaultDir, authToken: "f".repeat(64) })
    writeFileSync(join(configDir, "compose.yaml"), "services: {}\n")
    const envContent = readFileSync(join(configDir, ".env"), "utf8")
    const question = "No clipboard here. Show alex's entry on this screen?"

    const result = await drivePty({
      args: ["member", "add", "alex", "--dir", configDir],
      workDir: vaultDir,
      prompts: [{ match: question, send: "y", label: "show → yes" }],
    })

    expect(result.exitCode).toBe(0)
    expect(result.promptsAnswered).toBe(result.totalPrompts)
    expect(result.transcript).toMatch(/Nothing copied\. alex's entry:\s+alex:[0-9a-f]{64}\s/)
    expect(readFileSync(join(configDir, ".env"), "utf8")).toBe(envContent)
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
    expect(result.transcript).toContain(`MCP address: http://localhost:${port}/mcp`)
    expect(result.transcript).toContain("Restart complete")
  })

  it.runIf(process.platform === "linux").each([
    {
      label: "puts the token on the clipboard on the first start and says so",
      flags: [],
      presentVolume: "other_mcp_data",
      copiedToken: "test-token",
    },
    {
      label: "leaves the clipboard alone on a later start",
      flags: [],
      presentVolume: "vault-cortex_mcp_data",
      copiedToken: undefined,
    },
    {
      label: "leaves the clipboard alone with --no-clipboard",
      flags: ["--no-clipboard"],
      presentVolume: "other_mcp_data",
      copiedToken: undefined,
    },
  ])("start $label", async ({ flags, presentVolume, copiedToken }) => {
    const { vaultDir, configDir } = createPtyWorkDir()
    const pidFile = join(configDir, "health-server.pid")
    onTestFinished(() => killHealthServer(pidFile))
    const port = await findFreePort()
    seedEnv({ configDir, vaultDir, port })
    const clipboardFile = join(vaultDir, "clipboard.txt")

    const result = await drivePty({
      args: ["start", "--dir", configDir, ...flags],
      workDir: vaultDir,
      prompts: [],
      env: {
        DISPLAY: ":0",
        XCLIP_SHIM_FILE: clipboardFile,
        DOCKER_SHIM_PID_FILE: pidFile,
        DOCKER_SHIM_PRESENT: presentVolume,
        DOCKER_SHIM_HEALTH_PORT: String(port),
      },
    })

    expect(result.exitCode).toBe(0)
    expect(result.transcript).toContain("Start complete.")
    const clipboardText = existsSync(clipboardFile)
      ? readFileSync(clipboardFile, "utf8")
      : undefined
    expect(clipboardText).toBe(copiedToken)
    expect(result.transcript.includes("Your auth token is on your clipboard.")).toBe(
      Boolean(copiedToken),
    )
    expect(result.transcript.includes("Nothing copied. To copy your auth token:")).toBe(
      !copiedToken,
    )
    expect(result.transcript).not.toContain("test-token")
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
