import { spawnSync } from "node:child_process"
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join, resolve } from "node:path"

import { describe, expect, it, onTestFinished } from "vitest"

/**
 * Behavioral spec for the remote image's login stage
 * (rootfs/etc/s6-overlay/scripts/init-obsidian-login). The file-token
 * branch is the safety-relevant one: a failed login must never delete
 * the token on the volume, only re-enter setup mode. Runs the real script
 * under `sh` with stub `ob`, `s6-setuidgid` and `sleep` executables on PATH,
 * so the retry waits are recorded instead of slept.
 */

const SCRIPT_PATH = resolve(__dirname, "../../../rootfs/etc/s6-overlay/scripts/init-obsidian-login")

/** Stub `ob`: logs each invocation; the first OB_LOGIN_FAILURES `login`
 *  calls print an error and exit 2, as the real client does for every login
 *  failure, and later ones succeed. The call log already holds the current
 *  call when it counts. */
const OB_STUB = `#!/bin/sh
echo "$*" >> "$OB_CALL_LOG"
if [ "$1" = "login" ] && [ "$(grep -c '^login$' "$OB_CALL_LOG")" -le "$OB_LOGIN_FAILURES" ]; then
  echo "Login failed: stub error" >&2
  exit 2
fi
exit 0
`

/** Stub `s6-setuidgid`: drops the user argument and runs the command. */
const SETUIDGID_STUB = `#!/bin/sh
shift
exec "$@"
`

/** Stub `sleep`: logs the requested wait and returns at once. */
const SLEEP_STUB = `#!/bin/sh
echo "$*" >> "$SLEEP_CALL_LOG"
`

const TOKEN_FILE_CONTENT = "token-from-setup-page"

/** More failures than the script ever attempts, so every attempt fails. */
const EVERY_LOGIN_FAILS = 99

/** Test-owned copy of the retry lines across a fully failing run: five
 *  attempts with waits that double from 5 s. */
const RETRY_LINES = [
  "[obsidian-sync] Login failed (attempt 1/5) — retrying in 5s...\n",
  "[obsidian-sync] Login failed (attempt 2/5) — retrying in 10s...\n",
  "[obsidian-sync] Login failed (attempt 3/5) — retrying in 20s...\n",
  "[obsidian-sync] Login failed (attempt 4/5) — retrying in 40s...\n",
]
const RETRY_WAITS = ["5", "10", "20", "40"]
const FIVE_LOGIN_CALLS = ["login", "login", "login", "login", "login"]

/** The stub's error line for a failing login. The closing messages tell the
 *  operator to read "the errors above", so each failure's error must reach
 *  stderr ahead of them. */
const OB_LOGIN_ERROR_LINE = "Login failed: stub error\n"

/** stderr from `failedAttempts` failed logins that each led to a retry. */
const retriedAttemptLines = (failedAttempts: number): string => {
  return RETRY_LINES.slice(0, failedAttempts)
    .map((retryLine) => OB_LOGIN_ERROR_LINE + retryLine)
    .join("")
}

/** stderr from five failed logins, before the script's closing lines. */
const FIVE_FAILED_ATTEMPTS_LINES = retriedAttemptLines(4) + OB_LOGIN_ERROR_LINE

/** Test-owned copy of the lines that close a run whose env var token never
 *  logged in, after the failed attempts. */
const ENV_TOKEN_FAILURE_LINES =
  "[obsidian-sync] ERROR: could not log in to Obsidian after 5 attempts.\n" +
  "[obsidian-sync] An \"HTTP Error 5xx\" or a network failure in the errors above means Obsidian's login service failed or could not be reached; the container's restart policy retries.\n" +
  "[obsidian-sync] An error message from Obsidian itself, such as 'Not logged in', means the auth token was rejected. Generate a fresh one with get-sync-token.\n"

type LoginRun = {
  status: number | null
  stdout: string
  stderr: string
  obCalls: string[]
  /** The seconds each `sleep` call asked for, in order. */
  sleepCalls: string[]
  /** Contents of the token file after the run; undefined when absent. */
  tokenFile: string | undefined
  /** SETUP_MODE and SETUP_REASON as published; undefined when absent. */
  setupMode: string | undefined
  setupReason: string | undefined
}

type LoginRunOptions = {
  setupMode?: boolean
  envToken?: string
  /** Create the token file on the volume before the run. */
  fileToken?: boolean
  /** How many `login` calls fail before one succeeds (default 0). */
  loginFailures?: number
  publicUrl?: string
}

const readLoggedCalls = (logPath: string): string[] => {
  return readFileSync(logPath, "utf8")
    .split("\n")
    .filter((loggedCall) => loggedCall !== "")
}

const runLoginScript = (options: LoginRunOptions): LoginRun => {
  const tempDir = mkdtempSync(join(tmpdir(), "init-obsidian-login-"))
  onTestFinished(() => rmSync(tempDir, { recursive: true, force: true }))
  const stubBinDir = join(tempDir, "bin")
  const homeDir = join(tempDir, "home")
  const containerEnvDir = join(tempDir, "container_environment")
  const tokenFilePath = join(homeDir, ".config", "obsidian-headless", "auth_token")
  mkdirSync(stubBinDir)
  mkdirSync(containerEnvDir, { recursive: true })
  if (options.fileToken) {
    mkdirSync(join(homeDir, ".config", "obsidian-headless"), {
      recursive: true,
    })
    writeFileSync(tokenFilePath, TOKEN_FILE_CONTENT)
  }

  writeFileSync(join(stubBinDir, "ob"), OB_STUB, { mode: 0o755 })
  writeFileSync(join(stubBinDir, "s6-setuidgid"), SETUIDGID_STUB, {
    mode: 0o755,
  })
  writeFileSync(join(stubBinDir, "sleep"), SLEEP_STUB, { mode: 0o755 })
  const callLogPath = join(tempDir, "ob-calls.log")
  const sleepLogPath = join(tempDir, "sleep-calls.log")
  writeFileSync(callLogPath, "")
  writeFileSync(sleepLogPath, "")

  const result = spawnSync("sh", [SCRIPT_PATH], {
    encoding: "utf8",
    env: {
      PATH: `${stubBinDir}:${process.env.PATH ?? ""}`,
      HOME: homeDir,
      CONTAINER_ENVIRONMENT_DIR: containerEnvDir,
      OB_CALL_LOG: callLogPath,
      OB_LOGIN_FAILURES: String(options.loginFailures ?? 0),
      SLEEP_CALL_LOG: sleepLogPath,
      ...(options.setupMode ? { SETUP_MODE: "1" } : {}),
      ...(options.envToken === undefined ? {} : { OBSIDIAN_AUTH_TOKEN: options.envToken }),
      ...(options.publicUrl === undefined ? {} : { PUBLIC_URL: options.publicUrl }),
    },
  })

  const readPublished = (name: string): string | undefined => {
    const path = join(containerEnvDir, name)
    return existsSync(path) ? readFileSync(path, "utf8") : undefined
  }
  return {
    status: result.status,
    stdout: result.stdout,
    stderr: result.stderr,
    obCalls: readLoggedCalls(callLogPath),
    sleepCalls: readLoggedCalls(sleepLogPath),
    tokenFile: existsSync(tokenFilePath) ? readFileSync(tokenFilePath, "utf8") : undefined,
    setupMode: readPublished("SETUP_MODE"),
    setupReason: readPublished("SETUP_REASON"),
  }
}

describe("init-obsidian-login script", () => {
  it("skips the login entirely in setup mode", () => {
    const run = runLoginScript({ setupMode: true })

    expect(run).toEqual({
      status: 0,
      stdout: "[obsidian-sync] Setup mode — skipping login.\n",
      stderr: "",
      obCalls: [],
      sleepCalls: [],
      tokenFile: undefined,
      setupMode: undefined,
      setupReason: undefined,
    })
  })

  it("logs in and exits 0 when the Sync client accepts the token", () => {
    const run = runLoginScript({ envToken: "env-token" })

    expect(run).toEqual({
      status: 0,
      stdout: "[obsidian-sync] Authenticating with Obsidian...\n[obsidian-sync] Authenticated.\n",
      stderr: "",
      obCalls: ["login"],
      sleepCalls: [],
      tokenFile: undefined,
      setupMode: undefined,
      setupReason: undefined,
    })
  })

  it("retries failed logins with doubling waits and exits 0 when a later attempt succeeds", () => {
    // Three failures, because the first two waits (5 s, 10 s) would also fit
    // waits that grow by 5 s. The third wait, 20 s, shows the doubling.
    const run = runLoginScript({ envToken: "env-token", loginFailures: 3 })

    expect(run).toEqual({
      status: 0,
      stdout: "[obsidian-sync] Authenticating with Obsidian...\n[obsidian-sync] Authenticated.\n",
      stderr: retriedAttemptLines(3),
      obCalls: ["login", "login", "login", "login"],
      sleepCalls: ["5", "10", "20"],
      tokenFile: undefined,
      setupMode: undefined,
      setupReason: undefined,
    })
  })

  it("exits 1 naming both causes after five failed attempts with the env var token", () => {
    const run = runLoginScript({ envToken: "env-token", loginFailures: EVERY_LOGIN_FAILS })

    expect(run).toEqual({
      status: 1,
      stdout: "[obsidian-sync] Authenticating with Obsidian...\n",
      stderr: FIVE_FAILED_ATTEMPTS_LINES + ENV_TOKEN_FAILURE_LINES,
      obCalls: FIVE_LOGIN_CALLS,
      sleepCalls: RETRY_WAITS,
      tokenFile: undefined,
      setupMode: undefined,
      setupReason: undefined,
    })
  })

  it("re-enters setup mode, keeping the token file, after five failed attempts with the file token", () => {
    const run = runLoginScript({
      fileToken: true,
      loginFailures: EVERY_LOGIN_FAILS,
      publicUrl: "https://vault.example.com",
    })

    expect(run).toEqual({
      status: 0,
      stdout: "[obsidian-sync] Authenticating with Obsidian...\n",
      stderr:
        FIVE_FAILED_ATTEMPTS_LINES +
        "[obsidian-sync] WARNING: the saved Obsidian Sync login failed after 5 attempts — starting in setup mode.\n" +
        "[obsidian-sync] Sign in again at https://vault.example.com/setup, or restart the container to retry the saved login.\n",
      obCalls: FIVE_LOGIN_CALLS,
      sleepCalls: RETRY_WAITS,
      tokenFile: TOKEN_FILE_CONTENT,
      setupMode: "1",
      setupReason: "login-failed",
    })
  })

  it("exits 1 without entering setup mode when the env var token fails and a token file also exists", () => {
    // The env var wins over the file, so a sign-in on /setup could never
    // replace it: the env branch must run even with a file on the volume.
    const run = runLoginScript({
      envToken: "env-token",
      fileToken: true,
      loginFailures: EVERY_LOGIN_FAILS,
    })

    expect(run).toEqual({
      status: 1,
      stdout: "[obsidian-sync] Authenticating with Obsidian...\n",
      stderr: FIVE_FAILED_ATTEMPTS_LINES + ENV_TOKEN_FAILURE_LINES,
      obCalls: FIVE_LOGIN_CALLS,
      sleepCalls: RETRY_WAITS,
      tokenFile: TOKEN_FILE_CONTENT,
      setupMode: undefined,
      setupReason: undefined,
    })
  })

  it("stays out of setup mode when the file token's login succeeds on a retry", () => {
    const run = runLoginScript({ fileToken: true, loginFailures: 1 })

    expect(run).toEqual({
      status: 0,
      stdout: "[obsidian-sync] Authenticating with Obsidian...\n[obsidian-sync] Authenticated.\n",
      stderr: retriedAttemptLines(1),
      obCalls: ["login", "login"],
      sleepCalls: ["5"],
      tokenFile: TOKEN_FILE_CONTENT,
      setupMode: undefined,
      setupReason: undefined,
    })
  })

  it("stays out of setup mode when the file token's login succeeds on the fifth and last attempt", () => {
    const run = runLoginScript({ fileToken: true, loginFailures: 4 })

    expect(run).toEqual({
      status: 0,
      stdout: "[obsidian-sync] Authenticating with Obsidian...\n[obsidian-sync] Authenticated.\n",
      stderr: retriedAttemptLines(4),
      obCalls: FIVE_LOGIN_CALLS,
      sleepCalls: RETRY_WAITS,
      tokenFile: TOKEN_FILE_CONTENT,
      setupMode: undefined,
      setupReason: undefined,
    })
  })

  it("leaves the token file alone when the file token is accepted", () => {
    const run = runLoginScript({ fileToken: true })

    expect(run).toEqual({
      status: 0,
      stdout: "[obsidian-sync] Authenticating with Obsidian...\n[obsidian-sync] Authenticated.\n",
      stderr: "",
      obCalls: ["login"],
      sleepCalls: [],
      tokenFile: TOKEN_FILE_CONTENT,
      setupMode: undefined,
      setupReason: undefined,
    })
  })
})
