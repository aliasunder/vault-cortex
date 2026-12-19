import { readFileSync } from "node:fs"
import { join } from "node:path"
import { describe, expect, it } from "vitest"

import {
  buildRestartLoopMessage,
  healthPollTimeoutMs,
  healthTimeoutMessage,
  selectExitReasonLines,
  stillWaitingLine,
} from "../health-wait.js"

/**
 * The first run's log of the released :remote image with the boot tests' ob
 * stub mounted over the Sync client and OB_STUB_LOGIN_FAIL=1, as
 * `docker logs` printed it at the container's first restart (2026-12-19):
 * the run that `--until` the restart's start time returns.
 */
const REMOTE_LOGIN_FAILURE_LOG = readFileSync(
  join(import.meta.dirname, "fixtures", "remote-login-failure.txt"),
  "utf8",
)
  .trimEnd()
  .split("\n")

describe("healthPollTimeoutMs", () => {
  it("gives remote mode a 4-minute budget for the first-sync gate", () => {
    expect(healthPollTimeoutMs("remote")).toBe(240_000)
  })

  it("keeps the local-mode budget at 2 minutes", () => {
    expect(healthPollTimeoutMs("local")).toBe(120_000)
  })
})

describe("healthTimeoutMessage", () => {
  it("renders the local budget as 2 minutes", () => {
    expect(
      healthTimeoutMessage({ mode: "local", timeoutMs: 120_000, instanceName: "vault-cortex" }),
    ).toBe("Server did not respond within 2 minutes — check: docker logs vault-cortex")
  })

  it("adds the first-sync hint to the remote 4-minute message", () => {
    expect(
      healthTimeoutMessage({ mode: "remote", timeoutMs: 240_000, instanceName: "vault-cortex" }),
    ).toBe(
      "Server did not respond within 4 minutes — check: docker logs vault-cortex (a long first sync may still be running — the container keeps starting in the background)",
    )
  })
})

describe("healthTimeoutMessage with a custom instance", () => {
  it("points the logs command at the instance's container", () => {
    expect(healthTimeoutMessage({ mode: "local", timeoutMs: 120_000, instanceName: "work" })).toBe(
      "Server did not respond within 2 minutes — check: docker logs work",
    )
  })
})

describe("selectExitReasonLines", () => {
  it("keeps the remote image's login failure, its ERROR line and both remedy lines", () => {
    expect(selectExitReasonLines(REMOTE_LOGIN_FAILURE_LOG)).toEqual([
      "Login failed: stub rejecting the stored token (OB_STUB_LOGIN_FAIL=1)",
      "[obsidian-sync] Login failed (attempt 1/5) — retrying in 5s...",
      "Login failed: stub rejecting the stored token (OB_STUB_LOGIN_FAIL=1)",
      "[obsidian-sync] Login failed (attempt 2/5) — retrying in 10s...",
      "Login failed: stub rejecting the stored token (OB_STUB_LOGIN_FAIL=1)",
      "[obsidian-sync] Login failed (attempt 3/5) — retrying in 20s...",
      "Login failed: stub rejecting the stored token (OB_STUB_LOGIN_FAIL=1)",
      "[obsidian-sync] Login failed (attempt 4/5) — retrying in 40s...",
      "Login failed: stub rejecting the stored token (OB_STUB_LOGIN_FAIL=1)",
      "[obsidian-sync] ERROR: could not log in to Obsidian after 5 attempts.",
      `[obsidian-sync] An "HTTP Error 5xx" or a network failure in the errors above means Obsidian's login service failed or could not be reached; the container's restart policy retries.`,
      "[obsidian-sync] An error message from Obsidian itself, such as 'Not logged in', means the auth token was rejected. Generate a fresh one with get-sync-token.",
    ])
  })

  it("keeps every line of a short log that has no s6 lines", () => {
    expect(selectExitReasonLines(["Error: PUBLIC_URL is not set", "exiting"])).toEqual([
      "Error: PUBLIC_URL is not set",
      "exiting",
    ])
  })

  it("returns nothing for a log of s6 bookkeeping only", () => {
    expect(
      selectExitReasonLines([
        "s6-rc: info: service fix-attrs: stopping",
        "/run/s6/basedir/scripts/rc.init: fatal: stopping the container.",
      ]),
    ).toEqual([])
  })
})

describe("buildRestartLoopMessage", () => {
  it("sends a remote install's setting fix to restart and a designed retry to docker logs -f", () => {
    expect(
      buildRestartLoopMessage({
        mode: "remote",
        instanceName: "work",
        restartCommand: "npx vault-cortex@latest restart --dir '/srv/work'",
      }),
    ).toBe(
      "The container keeps exiting. If the lines above name a setting (the Sync token,\n" +
        "VAULT_NAME, the vault password), fix it in .env, then apply it with:\n" +
        "  npx vault-cortex@latest restart --dir '/srv/work'\n" +
        "If they say the restart policy retries, it keeps retrying on its own:\n" +
        "  docker logs -f work",
    )
  })

  it("names no Sync setting and no designed retry for a local install", () => {
    expect(
      buildRestartLoopMessage({
        mode: "local",
        instanceName: "work",
        restartCommand: "npx vault-cortex@latest restart --dir '/srv/work'",
      }),
    ).toBe(
      "The container keeps exiting. If the lines above name a setting, fix it in .env,\n" +
        "then apply it with:\n" +
        "  npx vault-cortex@latest restart --dir '/srv/work'",
    )
  })
})

describe("stillWaitingLine", () => {
  it("says some exits retry on their own for a remote install", () => {
    expect(stillWaitingLine("remote")).toBe(
      "Still waiting — some of these exits retry on their own.",
    )
  })

  it("names no designed retry for a local install", () => {
    expect(stillWaitingLine("local")).toBe("Still waiting — Docker restarts it after each exit.")
  })
})
