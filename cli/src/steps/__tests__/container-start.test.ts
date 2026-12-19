import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"

import type { ContainerState, DockerRunner } from "../../adapters/docker.js"
import { createScriptedPrompts, dockerReady } from "../../__tests__/command-stubs.js"
import { containerStart } from "../container-start.js"
import type { Deployment } from "../deployment.js"

// The wait pauses 2 s between health requests and runs for up to 2 minutes,
// so its tests run on fake timers; Date.now() is faked with them.
beforeEach(() => {
  vi.useFakeTimers()
})

afterEach(() => {
  vi.useRealTimers()
})

const LOCAL_DEPLOYMENT: Deployment = {
  mode: "local",
  instanceName: "vault-cortex",
  // A missing .env leaves the quote-stripping step nothing to rewrite.
  envFilePath: "/nonexistent/vault-cortex/.env",
  port: 8000,
  bindAddress: "127.0.0.1",
  vaultPath: "/vault",
  targetDir: "/srv/vault-cortex",
  publicUrl: "http://localhost:8000",
}

const RESTART_COMMAND = "npx vault-cortex@latest restart --dir '/srv/vault-cortex'"

/** What one /healthz request returns, in order; the last repeats. */
type HealthReply = "down" | "serving" | "setup"

const fetchReplying = (replies: ReadonlyArray<HealthReply>): typeof fetch => {
  const remaining = [...replies]
  return async () => {
    const reply = remaining.length > 1 ? remaining.shift() : remaining[0]

    if (reply === "serving") return Response.json({ ok: true })
    if (reply === "setup") return Response.json({ ok: true, mode: "setup" })
    throw new Error("ECONNREFUSED")
  }
}

const runState = (restartCount: number, startedAt: string): ContainerState => {
  return { running: true, restartCount, startedAt }
}

/**
 * A ready daemon whose container reports these states, one per inspect (the
 * last repeats), and whose earlier-run log read returns the lines for the
 * run start it is asked about.
 */
const createWaitDocker = (params: {
  states: ReadonlyArray<ContainerState | undefined>
  logLinesUntil?: Readonly<Record<string, ReadonlyArray<string>>>
}): { docker: DockerRunner; logReads: string[]; inspectTimeouts: number[] } => {
  const remainingStates = [...params.states]
  const logReads: string[] = []
  const inspectTimeouts: number[] = []
  const docker: DockerRunner = {
    ...dockerReady,
    containerImage: () => undefined,
    containerState: async ({ timeoutMs }) => {
      inspectTimeouts.push(timeoutMs)
      return remainingStates.length > 1 ? remainingStates.shift() : remainingStates[0]
    },
    earlierRunLogLines: async ({ until }) => {
      logReads.push(until)
      return params.logLinesUntil?.[until]
    },
  }
  return { docker, logReads, inspectTimeouts }
}

/** Runs the start sequence to its end, letting every fake timer fire. */
const runStart = async (deps: { docker: DockerRunner; fetchFn: typeof fetch }) => {
  const scripted = createScriptedPrompts()
  const startPromise = containerStart.start(
    { deployment: LOCAL_DEPLOYMENT, instanceContainer: "none" },
    { prompts: scripted.prompts, ...deps },
  )
  await vi.runAllTimersAsync()
  const startStatus = await startPromise
  return { startStatus, scripted }
}

describe("containerStart.start", () => {
  it("ends in setup when /healthz answers from the sign-in page", async () => {
    const { docker } = createWaitDocker({ states: [undefined] })

    const { startStatus, scripted } = await runStart({ docker, fetchFn: fetchReplying(["setup"]) })

    expect(startStatus).toBe("setup")
    expect(scripted.spinnerMessages).toEqual([
      "start: Waiting for the server to come up",
      "stop: Server is up — waiting at its Obsidian Sync sign-in page.",
    ])
  })

  it("ends running on a serving answer without asking Docker about restarts", async () => {
    const { docker, inspectTimeouts } = createWaitDocker({ states: [runState(1, "T1")] })

    const { startStatus, scripted } = await runStart({
      docker,
      fetchFn: fetchReplying(["serving"]),
    })

    expect(startStatus).toBe("running")
    expect(inspectTimeouts).toEqual([])
    expect(scripted.spinnerMessages).toEqual([
      "start: Waiting for the server to come up",
      "stop: Server is up — health check passed.",
    ])
  })

  it("prints why the container exited at its first restart, then ends running once it answers", async () => {
    const { docker, logReads } = createWaitDocker({
      states: [runState(1, "T1")],
      logLinesUntil: { T1: ["s6-rc: info: service x: stopping", "ERROR: bad VAULT_NAME"] },
    })

    const { startStatus, scripted } = await runStart({
      docker,
      fetchFn: fetchReplying(["down", "down", "serving"]),
    })

    expect(startStatus).toBe("running")
    expect(logReads).toEqual(["T1"])
    expect(scripted.prints).toEqual(["ERROR: bad VAULT_NAME"])
    expect(scripted.logs).toEqual([
      "Starting container...",
      "Still waiting — some of these exits retry on their own.",
    ])
    expect(scripted.spinnerMessages).toEqual([
      "start: Waiting for the server to come up",
      "stop: The container exited and Docker restarted it. Why:",
      "start: Waiting for the server to come up",
      "stop: Server is up — health check passed.",
    ])
  })

  it("ends restarting at the second restart, naming restart and never start", async () => {
    const { docker, logReads } = createWaitDocker({
      states: [runState(1, "T1"), runState(2, "T2")],
      logLinesUntil: { T1: ["ERROR: bad VAULT_NAME"], T2: ["ERROR: bad VAULT_NAME"] },
    })

    const { startStatus, scripted } = await runStart({ docker, fetchFn: fetchReplying(["down"]) })

    expect(startStatus).toBe("restarting")
    expect(logReads).toEqual(["T1", "T2"])
    expect(scripted.warnings).toEqual([
      "The container keeps exiting. If the lines above name a setting (the Sync token,\n" +
        "VAULT_NAME, the vault password), fix it in .env, then apply it with:\n" +
        `  ${RESTART_COMMAND}\n` +
        "If they say the restart policy retries, it keeps retrying on its own:\n" +
        "  docker logs -f vault-cortex",
    ])
    const allOutput = [...scripted.prints, ...scripted.logs, ...scripted.warnings].join("\n")
    expect(allOutput).not.toContain(" start")
  })

  it("prints the reason once and ends restarting when the count jumps from 0 to 3 between checks", async () => {
    const { docker, logReads } = createWaitDocker({
      states: [runState(3, "T3")],
      logLinesUntil: { T3: ["ERROR: login failed"] },
    })

    const { startStatus, scripted } = await runStart({ docker, fetchFn: fetchReplying(["down"]) })

    expect(startStatus).toBe("restarting")
    expect(logReads).toEqual(["T3"])
    expect(scripted.prints).toEqual(["ERROR: login failed"])
    expect(scripted.spinnerMessages).toEqual([
      "start: Waiting for the server to come up",
      "stop: The container exited and Docker restarted it. Why:",
    ])
  })

  it("prints the second failed run's own reason before ending restarting", async () => {
    const { docker } = createWaitDocker({
      states: [runState(1, "T1"), runState(2, "T2")],
      logLinesUntil: {
        T1: ["[obsidian-sync] Login failed (attempt 5/5)"],
        T2: ["[obsidian-sync] ERROR: VAULT_NAME is not set."],
      },
    })

    const { scripted } = await runStart({ docker, fetchFn: fetchReplying(["down"]) })

    expect(scripted.prints).toEqual([
      "[obsidian-sync] Login failed (attempt 5/5)",
      "[obsidian-sync] ERROR: VAULT_NAME is not set.",
    ])
    expect(scripted.spinnerMessages).toEqual([
      "start: Waiting for the server to come up",
      "stop: The container exited and Docker restarted it. Why:",
      "start: Waiting for the server to come up",
      "stop: The container exited again. Why:",
    ])
  })

  it("points at docker logs when the earlier run's log cannot be read", async () => {
    const { docker } = createWaitDocker({ states: [runState(2, "T2")] })

    const { startStatus, scripted } = await runStart({ docker, fetchFn: fetchReplying(["down"]) })

    expect(startStatus).toBe("restarting")
    expect(scripted.prints).toEqual([])
    expect(scripted.warnings).toEqual([
      "Could not read why it exited — see: docker logs vault-cortex",
      "The container keeps exiting. If the lines above name a setting (the Sync token,\n" +
        "VAULT_NAME, the vault password), fix it in .env, then apply it with:\n" +
        `  ${RESTART_COMMAND}\n` +
        "If they say the restart policy retries, it keeps retrying on its own:\n" +
        "  docker logs -f vault-cortex",
    ])
  })

  it("keeps waiting to the timeout when the container cannot be inspected", async () => {
    const { docker, inspectTimeouts } = createWaitDocker({ states: [undefined] })

    const { startStatus, scripted } = await runStart({ docker, fetchFn: fetchReplying(["down"]) })

    expect(startStatus).toBe("starting")
    expect(scripted.spinnerMessages.at(-1)).toBe(
      "stop: Server did not respond within 2 minutes — check: docker logs vault-cortex",
    )
    // One inspect per 2 s tick, each capped at 5 s or the time left: the
    // ticks 4 s and 2 s before the deadline get 4 s and 2 s.
    expect(inspectTimeouts).toEqual([...Array.from({ length: 58 }, () => 5_000), 4_000, 2_000])
  })

  it("ends a wait that never gets an answer exactly at its deadline", async () => {
    const { docker } = createWaitDocker({ states: [undefined] })
    const startedAt = Date.now()

    await runStart({ docker, fetchFn: fetchReplying(["down"]) })

    expect(Date.now() - startedAt).toBe(120_000)
  })
})
