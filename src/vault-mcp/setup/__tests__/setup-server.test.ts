import { spawn } from "node:child_process"
import type { ChildProcess } from "node:child_process"
import { mkdtemp, readFile, rm } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { fileURLToPath } from "node:url"
import { describe, expect, it, onTestFinished, vi } from "vitest"
import {
  EXPECTED_OWNER_PAGE_HEADERS,
  freePort,
  readSecurityHeaders,
  stopChild,
} from "../../../__tests__/integration/test-harness.js"
import { ISO_TIMESTAMP_PATTERN } from "../../../__tests__/helpers/iso-timestamp-pattern.js"
import { renderSetupPage } from "../pages/setup-page.js"
import { startFakeObsidianApi } from "./fake-obsidian-api.js"

// The entry point starts through tsx; the 15 s start timeout inside the tests
// needs vitest's own timeout above that so the custom error fires first.
vi.setConfig({ testTimeout: 20_000 })

const SETUP_SERVER_ENTRY = fileURLToPath(new URL("../setup-server.ts", import.meta.url))
const AUTH_TOKEN = "local-dev-token"
// Long enough for a server with members.
const LONG_AUTH_TOKEN = AUTH_TOKEN.padEnd(32, "-")

type SetupServerProcess = {
  child: ChildProcess
  port: number
  stdout: () => string
  stderr: () => string
  /** Resolves once the entry point logs that it is listening. */
  started: Promise<void>
  /** Resolves with the exit code when the process ends. */
  exited: Promise<number | null>
}

/** Spawn the real entry point with only the given environment — the test
 *  controls every variable the server reads, so nothing from the runner's
 *  shell leaks in. A variable given as undefined is left out of the child's
 *  environment (spawn skips undefined values), so a test can unset one of
 *  the values this function sets. */
const spawnSetupServer = async (
  env: Record<string, string | undefined>,
): Promise<SetupServerProcess> => {
  const port = await freePort()
  const vaultPath = await mkdtemp(join(tmpdir(), "setup-server-vault-"))
  onTestFinished(() => rm(vaultPath, { recursive: true, force: true }))
  // One process, so kill() reaches the server itself. Through `npx tsx`, the
  // signal stops only npx, and the tsx wrapper and the server keep running.
  const child = spawn(process.execPath, ["--import", "tsx", SETUP_SERVER_ENTRY], {
    env: {
      VAULT_PATH: vaultPath,
      INDEX_DB_PATH: join(vaultPath, "index.db"),
      EMBEDDING_ENABLED: "false",
      PORT: String(port),
      HOST: "127.0.0.1",
      NODE_ENV: "test",
      ...env,
    },
    stdio: ["ignore", "pipe", "pipe"],
  })
  // Streams are appended to as chunks arrive — accumulating buffers is the
  // only way to read a child's output after the fact.
  let stdoutBuffer = ""
  let stderrBuffer = ""
  child.stdout?.on("data", (chunk: Buffer) => {
    stdoutBuffer += chunk.toString()
  })
  child.stderr?.on("data", (chunk: Buffer) => {
    stderrBuffer += chunk.toString()
  })
  const started = new Promise<void>((resolve) => {
    child.stdout?.on("data", () => {
      if (stdoutBuffer.includes('"message":"setup server started"')) resolve()
    })
  })
  const exited = new Promise<number | null>((resolve) => {
    child.once("close", (code) => resolve(code))
  })
  // Runs before the vault folder's removal above: onTestFinished callbacks run
  // in reverse order.
  onTestFinished(() => stopChild(child))
  return {
    child,
    port,
    stdout: () => stdoutBuffer,
    stderr: () => stderrBuffer,
    started,
    exited,
  }
}

const waitForStart = async (server: SetupServerProcess): Promise<void> => {
  const timeout = new Promise<never>((_resolve, reject) => {
    setTimeout(
      () => reject(new Error(`setup server did not start within 15s\nstderr:\n${server.stderr()}`)),
      15_000,
    ).unref()
  })
  const earlyExit = async (): Promise<never> => {
    const code = await server.exited
    throw new Error(`setup server exited early with code ${code}\nstderr:\n${server.stderr()}`)
  }
  await Promise.race([server.started, earlyExit(), timeout])
}

/** The last line of a stream as parsed JSON — the structured log record. */
const lastLogRecord = (output: string): Record<string, unknown> => {
  const lines = output.trim().split("\n")
  const lastLine = lines.at(-1)

  if (!lastLine) throw new Error("no log output")
  const parsed: unknown = JSON.parse(lastLine)

  if (typeof parsed !== "object" || parsed === null) {
    throw new Error(`last log line is not an object: ${lastLine}`)
  }
  return Object.fromEntries(Object.entries(parsed))
}

// The page's own test reads its words. The tests here compare what the server sends with
// the page for the settings it got.
const SIGN_IN = {
  kind: "sign-in" as const,
  savedLoginFailed: false,
  insecureTransport: false,
}

const LAST_PAGE_WITHOUT_PUBLIC_URL = renderSetupPage({
  kind: "restarting",
  accountEmail: "user@example.com",
  publicUrl: undefined,
})

const plainVaultListing = {
  vaults: [{ id: "n", name: "Notes", password: "srv" }],
}

const signInThroughBrowser = async (port: number): Promise<Response> => {
  return fetch(`http://127.0.0.1:${port}/setup`, {
    method: "POST",
    headers: { "content-type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({
      token: AUTH_TOKEN,
      email: "user@example.com",
      password: "pw",
    }),
  })
}

describe("setup-server entry point", () => {
  it("answers oversized forms with 413 and one capped warning without a stack", async () => {
    const server = await spawnSetupServer({
      HOME: tmpdir(),
      MCP_AUTH_TOKEN: AUTH_TOKEN,
      TRUST_FORWARDED_HOPS: "1",
    })
    await waitForStart(server)
    const response = await fetch(`http://127.0.0.1:${server.port}/setup`, {
      method: "POST",
      headers: {
        "content-type": "application/x-www-form-urlencoded",
        "mcp-session-id": "s".repeat(300),
        forwarded: "for=192.0.2.60",
      },
      body: `token=${"t".repeat(200 * 1024)}`,
    })

    expect({
      status: response.status,
      body: await response.json(),
      cacheControl: response.headers.get("cache-control"),
    }).toEqual({
      status: 413,
      body: { error: "request body too large" },
      cacheControl: "no-store, no-transform",
    })
    await vi.waitFor(() => expect(server.stdout()).toContain('"message":"request_body_rejected"'))
    await stopChild(server.child)
    const rejectionRecords = server
      .stdout()
      .trim()
      .split("\n")
      .map((line): Record<string, unknown> => JSON.parse(line))
      .filter((record) => record.message === "request_body_rejected")

    expect(rejectionRecords).toEqual([
      {
        timestamp: expect.stringMatching(ISO_TIMESTAMP_PATTERN),
        source: expect.stringMatching(/^error-handler\.ts:\d+$/),
        level: "warn",
        name: "vault-cortex",
        message: "request_body_rejected",
        method: "POST",
        path: "/setup",
        sessionId: "s".repeat(255) + "…",
        clientIp: "192.0.2.60",
        type: "entity.too.large",
        status: 413,
      },
    ])
    expect(server.stderr()).toBe("")
  })

  // The entry point builds the client-IP rule the limiter keys on, so each
  // boot sends five empty sign-ins (400) from one CDN-Client-IP value, a
  // sixth from it, and one from a second value. Every request reaches the
  // server from the same socket peer.
  it.each([
    {
      label: "keys the sign-in limiter by CDN-Client-IP when TRUST_CDN_CLIENT_IP_HEADER is true",
      trustEnv: { TRUST_CDN_CLIENT_IP_HEADER: "true" },
      otherClientStatus: 400,
    },
    {
      label: "ignores CDN-Client-IP for the sign-in limiter by default",
      trustEnv: {},
      otherClientStatus: 429,
    },
  ])("$label", async ({ trustEnv, otherClientStatus }) => {
    const server = await spawnSetupServer({
      HOME: tmpdir(),
      MCP_AUTH_TOKEN: AUTH_TOKEN,
      ...trustEnv,
    })
    await waitForStart(server)

    const postEmptySignIn = async (cdnClientIp: string): Promise<number> => {
      const response = await fetch(`http://127.0.0.1:${server.port}/setup`, {
        method: "POST",
        headers: { "cdn-client-ip": cdnClientIp },
      })
      return response.status
    }

    const statuses: number[] = []
    for (let attempt = 1; attempt <= 6; attempt++) {
      statuses.push(await postEmptySignIn("198.51.100.1"))
    }
    statuses.push(await postEmptySignIn("198.51.100.2"))

    expect(statuses).toEqual([400, 400, 400, 400, 400, 429, otherClientStatus])
  })

  // The default decides what a bare run exposes, so this boot removes the
  // HOST the other tests pin and reads the address the server reports, which
  // is the value listen() received.
  it("listens on loopback only when HOST is unset", async () => {
    const server = await spawnSetupServer({
      HOME: tmpdir(),
      MCP_AUTH_TOKEN: AUTH_TOKEN,
      HOST: undefined,
    })
    await waitForStart(server)

    const startedLine = server
      .stdout()
      .split("\n")
      .find((line) => line.includes('"message":"setup server started"'))
    const startedLog: unknown = JSON.parse(startedLine ?? "{}")

    expect(startedLog).toEqual({
      timestamp: expect.stringMatching(ISO_TIMESTAMP_PATTERN),
      level: "info",
      name: "vault-cortex",
      message: "setup server started",
      source: expect.stringMatching(/^setup-server\.ts:\d+$/),
      host: "127.0.0.1",
      port: server.port,
      setupUrl: "/setup",
    })
  })

  // Node writes the header from the server's keepAliveTimeout setting.
  it("keeps an idle connection open for 130 seconds, longer than common proxies do", async () => {
    const server = await spawnSetupServer({ HOME: tmpdir(), MCP_AUTH_TOKEN: AUTH_TOKEN })
    await waitForStart(server)

    const response = await fetch(`http://127.0.0.1:${server.port}/healthz`)

    expect(response.headers.get("keep-alive")).toBe("timeout=130")
  })

  it("writes the token under $HOME/.config when XDG_CONFIG_HOME is unset, then exits 0 for the restart", async () => {
    const api = await startFakeObsidianApi((request) => {
      return request.path === "/user/signin"
        ? { body: { token: "sync-tok" } }
        : { body: plainVaultListing }
    })
    onTestFinished(api.close)
    const home = await mkdtemp(join(tmpdir(), "setup-server-home-"))
    onTestFinished(() => rm(home, { recursive: true, force: true }))
    const server = await spawnSetupServer({
      HOME: home,
      MCP_AUTH_TOKEN: AUTH_TOKEN,
      VAULT_NAME: "Notes",
      OBSIDIAN_API_URL: api.baseUrl,
    })
    await waitForStart(server)

    const response = await signInThroughBrowser(server.port)
    const html = await response.text()
    const exitCode = await server.exited

    expect(html).toBe(LAST_PAGE_WITHOUT_PUBLIC_URL)
    expect(exitCode).toBe(0)
    await expect(
      readFile(join(home, ".config", "obsidian-headless", "auth_token"), "utf8"),
    ).resolves.toBe("sync-tok")
  })

  it("writes the token under XDG_CONFIG_HOME when it is set", async () => {
    const api = await startFakeObsidianApi((request) => {
      return request.path === "/user/signin"
        ? { body: { token: "sync-tok" } }
        : { body: plainVaultListing }
    })
    onTestFinished(api.close)
    const home = await mkdtemp(join(tmpdir(), "setup-server-home-"))
    onTestFinished(() => rm(home, { recursive: true, force: true }))
    const configHome = join(home, "persist", "config")
    const server = await spawnSetupServer({
      HOME: home,
      XDG_CONFIG_HOME: configHome,
      MCP_AUTH_TOKEN: AUTH_TOKEN,
      VAULT_NAME: "Notes",
      OBSIDIAN_API_URL: api.baseUrl,
    })
    await waitForStart(server)

    await signInThroughBrowser(server.port)
    await server.exited

    await expect(
      readFile(join(configHome, "obsidian-headless", "auth_token"), "utf8"),
    ).resolves.toBe("sync-tok")
    await expect(
      readFile(join(home, ".config", "obsidian-headless", "auth_token"), "utf8"),
    ).rejects.toThrow("ENOENT")
  })

  it("sends a last page with the addresses from PUBLIC_URL", async () => {
    const api = await startFakeObsidianApi((request) => {
      return request.path === "/user/signin"
        ? { body: { token: "sync-tok" } }
        : { body: plainVaultListing }
    })
    onTestFinished(api.close)
    const home = await mkdtemp(join(tmpdir(), "setup-server-home-"))
    onTestFinished(() => rm(home, { recursive: true, force: true }))
    const server = await spawnSetupServer({
      HOME: home,
      MCP_AUTH_TOKEN: AUTH_TOKEN,
      VAULT_NAME: "Notes",
      OBSIDIAN_API_URL: api.baseUrl,
      PUBLIC_URL: "https://vault.example.com",
    })
    await waitForStart(server)

    const response = await signInThroughBrowser(server.port)

    expect(await response.text()).toBe(
      renderSetupPage({
        kind: "restarting",
        accountEmail: "user@example.com",
        publicUrl: new URL("https://vault.example.com"),
      }),
    )
  })

  it("trims VAULT_NAME before matching it to a vault in the account", async () => {
    const api = await startFakeObsidianApi((request) => {
      return request.path === "/user/signin"
        ? { body: { token: "sync-tok" } }
        : { body: plainVaultListing }
    })
    onTestFinished(api.close)
    const home = await mkdtemp(join(tmpdir(), "setup-server-home-"))
    onTestFinished(() => rm(home, { recursive: true, force: true }))
    const server = await spawnSetupServer({
      HOME: home,
      MCP_AUTH_TOKEN: AUTH_TOKEN,
      VAULT_NAME: "  Notes  ",
      OBSIDIAN_API_URL: api.baseUrl,
    })
    await waitForStart(server)

    const response = await signInThroughBrowser(server.port)

    // Read before waiting for the exit: a name that matched no vault leaves
    // the server running.
    expect(await response.text()).toBe(LAST_PAGE_WITHOUT_PUBLIC_URL)
    expect(await server.exited).toBe(0)
    await expect(
      readFile(join(home, ".config", "obsidian-headless", "auth_token"), "utf8"),
    ).resolves.toBe("sync-tok")
  })

  const ALICE_SECRET = "alice".repeat(8)

  // The full server would refuse the value too, but only after somebody has typed an
  // Obsidian password here.
  it.each([
    { label: "31 characters", password: "a".repeat(31), reason: "is shorter than 32 characters" },
    {
      label: "a space inside",
      password: `${"a".repeat(20)} ${"b".repeat(20)}`,
      reason: "has whitespace in it",
    },
    {
      label: "the token's value",
      password: LONG_AUTH_TOKEN,
      reason: "is the same as MCP_AUTH_TOKEN",
    },
    {
      label: "a member's secret",
      password: ALICE_SECRET,
      reason: "is the same as a secret in MEMBER_SECRETS",
    },
  ])("does not start with a dashboard password of $label", async ({ password, reason }) => {
    const server = await spawnSetupServer({
      HOME: tmpdir(),
      MCP_AUTH_TOKEN: LONG_AUTH_TOKEN,
      MEMBER_SECRETS: `alice:${ALICE_SECRET}`,
      DASHBOARD_PASSWORD: password,
    })

    expect(await server.exited).toBe(1)
    expect(lastLogRecord(server.stderr())).toEqual(
      // The time and the source of the line are not this test's concern.
      expect.objectContaining({
        message: "failed to start setup server",
        error: expect.stringContaining(`"DASHBOARD_PASSWORD" ${reason}`),
      }),
    )
    expect(server.stdout() + server.stderr()).not.toContain(password)
  })

  it.each([
    { label: "hex", password: "0123456789abcdef".repeat(4) },
    { label: "base64 with an equals sign at its end", password: `${"aB3+/xYz".repeat(5)}aBc=` },
  ])("starts with a dashboard password in $label", async ({ password }) => {
    const server = await spawnSetupServer({
      HOME: tmpdir(),
      MCP_AUTH_TOKEN: AUTH_TOKEN,
      DASHBOARD_PASSWORD: password,
    })

    await waitForStart(server)

    expect(server.stdout() + server.stderr()).not.toContain(password)
  })

  it("answers /healthz in setup mode and 503 elsewhere with the absolute setup URL from PUBLIC_URL", async () => {
    const server = await spawnSetupServer({
      HOME: tmpdir(),
      MCP_AUTH_TOKEN: AUTH_TOKEN,
      PUBLIC_URL: "https://vault.example.com",
    })
    await waitForStart(server)

    const health = await fetch(`http://127.0.0.1:${server.port}/healthz`)
    const other = await fetch(`http://127.0.0.1:${server.port}/mcp`, {
      method: "POST",
    })

    await expect(health.json()).resolves.toEqual({ ok: true, mode: "setup" })
    expect(other.status).toBe(503)
    await expect(other.json()).resolves.toEqual({
      error: "setup required",
      setup_url: "https://vault.example.com/setup",
    })
  })

  it("falls back to a relative setup URL when PUBLIC_URL is unset", async () => {
    const server = await spawnSetupServer({
      HOME: tmpdir(),
      MCP_AUTH_TOKEN: AUTH_TOKEN,
    })
    await waitForStart(server)

    const other = await fetch(`http://127.0.0.1:${server.port}/anything`)

    await expect(other.json()).resolves.toEqual({
      error: "setup required",
      setup_url: "/setup",
    })
    expect(lastLogRecord(server.stdout())).toEqual({
      timestamp: expect.stringMatching(ISO_TIMESTAMP_PATTERN),
      source: expect.stringMatching(/^setup-server\.ts:\d+$/),
      level: "info",
      name: "vault-cortex",
      message: "setup server started",
      host: "127.0.0.1",
      port: server.port,
      setupUrl: "/setup",
    })

    const browserGet = await fetch(`http://127.0.0.1:${server.port}/anything`, {
      headers: { Accept: "text/html,application/xhtml+xml" },
      redirect: "manual",
    })

    expect(browserGet.status).toBe(302)
    expect(browserGet.headers.get("location")).toBe("/setup")
  })

  it.each([
    {
      label: "the https page when PUBLIC_URL is https",
      publicUrl: "https://vault.example.com",
      location: "https://vault.example.com/setup",
    },
    {
      label: "the page at the address it used when PUBLIC_URL is localhost",
      publicUrl: "http://localhost:8000",
      location: "/setup",
    },
  ])("redirects a browser GET to $label, not 503 JSON", async ({ publicUrl, location }) => {
    const server = await spawnSetupServer({
      HOME: tmpdir(),
      MCP_AUTH_TOKEN: AUTH_TOKEN,
      PUBLIC_URL: publicUrl,
    })
    await waitForStart(server)

    const browserGet = await fetch(`http://127.0.0.1:${server.port}/anything`, {
      headers: {
        Accept: "text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8",
      },
      redirect: "manual",
    })

    expect(browserGet.status).toBe(302)
    expect(browserGet.headers.get("location")).toBe(location)
  })

  it("returns 503 JSON for GET with Accept: */* (fetch/curl default)", async () => {
    const server = await spawnSetupServer({
      HOME: tmpdir(),
      MCP_AUTH_TOKEN: AUTH_TOKEN,
      PUBLIC_URL: "https://vault.example.com",
    })
    await waitForStart(server)

    const fetchDefault = await fetch(`http://127.0.0.1:${server.port}/anything`)

    expect(fetchDefault.status).toBe(503)
    await expect(fetchDefault.json()).resolves.toEqual({
      error: "setup required",
      setup_url: "https://vault.example.com/setup",
    })
  })

  it("returns 503 JSON for POST with Accept: text/html (no redirect on POST)", async () => {
    const server = await spawnSetupServer({
      HOME: tmpdir(),
      MCP_AUTH_TOKEN: AUTH_TOKEN,
      PUBLIC_URL: "https://vault.example.com",
    })
    await waitForStart(server)

    const browserPost = await fetch(`http://127.0.0.1:${server.port}/mcp`, {
      method: "POST",
      headers: {
        Accept: "text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8",
      },
    })

    expect(browserPost.status).toBe(503)
    await expect(browserPost.json()).resolves.toEqual({
      error: "setup required",
      setup_url: "https://vault.example.com/setup",
    })
  })

  it("sets the security headers on the sign-in page, the answer to its form and the browser redirect, without X-Powered-By", async () => {
    const server = await spawnSetupServer({
      HOME: tmpdir(),
      MCP_AUTH_TOKEN: AUTH_TOKEN,
      PUBLIC_URL: "https://vault.example.com",
    })
    await waitForStart(server)

    const signInPage = await fetch(`http://127.0.0.1:${server.port}/setup`)
    const browserRedirect = await fetch(`http://127.0.0.1:${server.port}/anything`, {
      headers: { Accept: "text/html" },
      redirect: "manual",
    })
    const answerToForm = await fetch(`http://127.0.0.1:${server.port}/setup`, {
      method: "POST",
      body: new URLSearchParams({ token: "wrong" }),
    })

    const answers = [signInPage, answerToForm, browserRedirect].map((response) => ({
      status: response.status,
      headers: readSecurityHeaders(response),
    }))
    expect(answers).toEqual([
      { status: 200, headers: EXPECTED_OWNER_PAGE_HEADERS },
      { status: 401, headers: EXPECTED_OWNER_PAGE_HEADERS },
      { status: 302, headers: EXPECTED_OWNER_PAGE_HEADERS },
    ])
  })

  it("marks the sign-in page and the browser redirect as not cacheable", async () => {
    const server = await spawnSetupServer({
      HOME: tmpdir(),
      MCP_AUTH_TOKEN: AUTH_TOKEN,
      PUBLIC_URL: "https://vault.example.com",
    })
    await waitForStart(server)

    const signInPage = await fetch(`http://127.0.0.1:${server.port}/setup`)
    const browserRedirect = await fetch(`http://127.0.0.1:${server.port}/anything`, {
      headers: { Accept: "text/html" },
      redirect: "manual",
    })

    expect(signInPage.status).toBe(200)
    expect(signInPage.headers.get("cache-control")).toBe("no-store, no-transform")
    expect(browserRedirect.status).toBe(302)
    expect(browserRedirect.headers.get("cache-control")).toBe("no-store, no-transform")
  })

  it("shows the saved-login notice when SETUP_REASON is login-failed", async () => {
    const server = await spawnSetupServer({
      HOME: tmpdir(),
      MCP_AUTH_TOKEN: AUTH_TOKEN,
      SETUP_REASON: "login-failed",
    })
    await waitForStart(server)

    const html = await (await fetch(`http://127.0.0.1:${server.port}/setup`)).text()

    expect(html).toBe(renderSetupPage({ ...SIGN_IN, savedLoginFailed: true }))
  })

  describe("hosting platform detection", () => {
    const signInPage = async (env: Record<string, string>): Promise<string> => {
      const server = await spawnSetupServer({
        HOME: tmpdir(),
        MCP_AUTH_TOKEN: AUTH_TOKEN,
        ...env,
      })
      await waitForStart(server)
      return (await fetch(`http://127.0.0.1:${server.port}/setup`)).text()
    }

    it("names Render's Environment tab when RENDER_EXTERNAL_URL is set", async () => {
      const html = await signInPage({
        RENDER_EXTERNAL_URL: "https://x.onrender.com",
      })

      expect(html).toBe(renderSetupPage({ ...SIGN_IN, hostingPlatform: "render" }))
    })

    it("names Railway's Variables tab when RAILWAY_PUBLIC_DOMAIN is set", async () => {
      const html = await signInPage({
        RAILWAY_PUBLIC_DOMAIN: "x.up.railway.app",
      })

      expect(html).toBe(renderSetupPage({ ...SIGN_IN, hostingPlatform: "railway" }))
    })

    it("prefers Render when both platform variables are set, like the PUBLIC_URL derivation", async () => {
      const html = await signInPage({
        RENDER_EXTERNAL_URL: "https://x.onrender.com",
        RAILWAY_PUBLIC_DOMAIN: "x.up.railway.app",
      })

      expect(html).toBe(renderSetupPage({ ...SIGN_IN, hostingPlatform: "render" }))
    })

    it("treats a blank RENDER_EXTERNAL_URL as unset", async () => {
      const html = await signInPage({
        RENDER_EXTERNAL_URL: "",
        RAILWAY_PUBLIC_DOMAIN: "x.up.railway.app",
      })

      expect(html).toBe(renderSetupPage({ ...SIGN_IN, hostingPlatform: "railway" }))
    })

    it("keeps the generic hint when neither platform variable is set", async () => {
      const html = await signInPage({})

      expect(html).toBe(renderSetupPage(SIGN_IN))
    })
  })

  it("exits 1 with one searchable log line when MCP_AUTH_TOKEN is missing", async () => {
    const server = await spawnSetupServer({ HOME: tmpdir() })

    const exitCode = await server.exited

    expect(exitCode).toBe(1)
    expect(lastLogRecord(server.stderr())).toEqual({
      timestamp: expect.stringMatching(ISO_TIMESTAMP_PATTERN),
      source: expect.stringMatching(/^setup-server\.ts:\d+$/),
      level: "error",
      name: "vault-cortex",
      message: "failed to start setup server",
      error: '[EnvVarError]: env-var: "MCP_AUTH_TOKEN" is a required variable, but it was not set',
    })
  })

  it("exits 1 on a MEMBER_SECRETS list the full server would refuse after the sign-in", async () => {
    const server = await spawnSetupServer({
      HOME: tmpdir(),
      MCP_AUTH_TOKEN: AUTH_TOKEN,
      MEMBER_SECRETS: "alice:short",
    })

    const exitCode = await server.exited

    expect(exitCode).toBe(1)
    expect(lastLogRecord(server.stderr())).toEqual({
      timestamp: expect.stringMatching(ISO_TIMESTAMP_PATTERN),
      source: expect.stringMatching(/^setup-server\.ts:\d+$/),
      level: "error",
      name: "vault-cortex",
      message: "failed to start setup server",
      error: '[Error]: env-var: "MEMBER_SECRETS" entry 1 has a secret shorter than 32 characters',
    })
  })

  it("exits 1 on a PUBLIC_URL the full server would refuse after the sign-in", async () => {
    const server = await spawnSetupServer({
      HOME: tmpdir(),
      MCP_AUTH_TOKEN: AUTH_TOKEN,
      PUBLIC_URL: "http://192.168.1.20:8000",
    })

    const exitCode = await server.exited

    expect(exitCode).toBe(1)
    expect(lastLogRecord(server.stderr())).toEqual({
      timestamp: expect.stringMatching(ISO_TIMESTAMP_PATTERN),
      source: expect.stringMatching(/^setup-server\.ts:\d+$/),
      level: "error",
      name: "vault-cortex",
      message: "failed to start setup server",
      error:
        "[Error]: PUBLIC_URL must be https, or http://localhost with your port (e.g. http://localhost:8000), because MCP clients refuse to sign in over http at any other address. To connect from other computers without https, set PUBLIC_URL to that localhost address, point clients at the server's own address and send MCP_AUTH_TOKEN as a bearer token.",
    })
  })
})
