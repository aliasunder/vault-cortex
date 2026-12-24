import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"

import { afterEach, beforeEach, describe, expect, it, onTestFinished, vi } from "vitest"

import type {
  ContainerState,
  DockerRunner,
  InstallContainer,
  PublishedPort,
} from "../../adapters/docker.js"
import { envFile } from "../../adapters/env-file.js"
import { hostPort } from "../../adapters/host-port.js"
import { cliContainer, createScriptedPrompts, dockerReady } from "../../__tests__/command-stubs.js"
import { containerStart } from "../container-start.js"
import type { Deployment } from "../deployment.js"

// The port check listens on the host; these tests treat every port as free.
vi.mock("../../adapters/host-port.js", () => ({ hostPort: { isInUse: vi.fn(async () => false) } }))

// The wait pauses 2 s between health requests and runs for up to 2 minutes,
// so its tests run on fake timers; Date.now() is faked with them.
beforeEach(() => {
  vi.useFakeTimers()
})

afterEach(() => {
  vi.useRealTimers()
  vi.mocked(hostPort.isInUse).mockReset()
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
  return { running: true, restartCount, startedAt, finishedAt: "end of the run before" }
}

/** A container that exited and waits for Docker to restart it; startedAt names the exited run. */
const waitingState = (restartCount: number, finishedAt: string): ContainerState => {
  return { running: false, restartCount, startedAt: "start of the exited run", finishedAt }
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
const runStart = async (deps: {
  docker: DockerRunner
  fetchFn: typeof fetch
  container?: InstallContainer
  deployment?: Deployment
}) => {
  const { container, deployment = LOCAL_DEPLOYMENT, ...startDeps } = deps
  const scripted = createScriptedPrompts()
  const startPromise = containerStart.start(
    { deployment, container },
    { prompts: scripted.prompts, ...startDeps },
  )
  await vi.runAllTimersAsync()
  const startStatus = await startPromise
  return { startStatus, scripted }
}

describe("containerStart.start", () => {
  it("refuses, removing and running nothing, when .env can't be rewritten without its quotes", async () => {
    const installDir = mkdtempSync(join(tmpdir(), "vault-cli-start-"))
    onTestFinished(() => {
      rmSync(installDir, { recursive: true, force: true })
    })
    const envFilePath = join(installDir, ".env")
    writeFileSync(envFilePath, 'VAULT_NAME="My Vault"\n')
    vi.spyOn(envFile, "replace").mockImplementationOnce(() => {
      throw new Error("EACCES: permission denied")
    })
    onTestFinished(() => {
      vi.restoreAllMocks()
    })
    const stopAndRemoveContainer = vi.fn(() => true)
    const dockerRun = vi.fn(() => true)
    const { docker } = createWaitDocker({ states: [undefined] })

    const { startStatus, scripted } = await runStart({
      docker: { ...docker, stopAndRemoveContainer, dockerRun },
      fetchFn: fetchReplying(["serving"]),
      container: cliContainer("vault-cortex", { id: "3f9c" }),
      deployment: { ...LOCAL_DEPLOYMENT, envFilePath },
    })

    expect(startStatus).toBe("not-started")
    expect(scripted.errors).toEqual([
      `Could not take the quotes off the values in ${envFilePath}: EACCES: permission denied\n` +
        "Nothing was stopped or removed, so your current server, if any, is still running.\n" +
        "Fix what the error names (a folder you can't write to, a full disk), then start the server with:\n" +
        "  npx vault-cortex@latest restart --dir '/srv/vault-cortex'",
    ])
    expect(stopAndRemoveContainer).not.toHaveBeenCalled()
    expect(dockerRun).not.toHaveBeenCalled()
  })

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
      "Still waiting — Docker restarts it after each exit.",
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
      "The container keeps exiting. If the lines above name a setting, fix it in .env,\n" +
        "then apply it with:\n" +
        `  ${RESTART_COMMAND}`,
    ])
    const allOutput = [...scripted.prints, ...scripted.logs, ...scripted.warnings].join("\n")
    expect(allOutput).not.toContain(" start")
  })

  it("names the Sync settings and the designed retry when a remote install keeps exiting", async () => {
    const { docker } = createWaitDocker({
      states: [runState(2, "T2")],
      logLinesUntil: { T2: ["[obsidian-sync] ERROR: VAULT_NAME is not set."] },
    })

    const { startStatus, scripted } = await runStart({
      docker,
      fetchFn: fetchReplying(["down"]),
      deployment: {
        mode: "remote",
        instanceName: "vault-cortex",
        envFilePath: "/nonexistent/vault-cortex/.env",
        port: 8000,
        bindAddress: "127.0.0.1",
        targetDir: "/srv/vault-cortex",
        publicUrl: "https://vault.example.com",
      },
    })

    expect(startStatus).toBe("restarting")
    expect(scripted.warnings).toEqual([
      "The container keeps exiting. If the lines above name a setting (the Sync token,\n" +
        "VAULT_NAME, the vault password), fix it in .env, then apply it with:\n" +
        `  ${RESTART_COMMAND}\n` +
        "If they say the restart policy retries, it keeps retrying on its own:\n" +
        "  docker logs -f vault-cortex",
    ])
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

  it("points at docker logs at the first restart when its log cannot be read, and keeps waiting", async () => {
    const { docker, logReads } = createWaitDocker({ states: [runState(1, "T1")] })

    const { startStatus, scripted } = await runStart({
      docker,
      fetchFn: fetchReplying(["down", "down", "serving"]),
    })

    expect(startStatus).toBe("running")
    expect(logReads).toEqual(["T1"])
    expect(scripted.prints).toEqual([])
    expect(scripted.warnings).toEqual([
      "Could not find why it exited in its log — see: docker logs vault-cortex",
    ])
    expect(scripted.logs).toEqual([
      "Starting container...",
      "Still waiting — Docker restarts it after each exit.",
    ])
    expect(scripted.spinnerMessages).toEqual([
      "start: Waiting for the server to come up",
      "stop: The container exited and Docker restarted it. Why:",
      "start: Waiting for the server to come up",
      "stop: Server is up — health check passed.",
    ])
  })

  it("points at docker logs when the earlier run's log cannot be read", async () => {
    const { docker } = createWaitDocker({ states: [runState(2, "T2")] })

    const { startStatus, scripted } = await runStart({ docker, fetchFn: fetchReplying(["down"]) })

    expect(startStatus).toBe("restarting")
    expect(scripted.prints).toEqual([])
    expect(scripted.warnings).toEqual([
      "Could not find why it exited in its log — see: docker logs vault-cortex",
      "The container keeps exiting. If the lines above name a setting, fix it in .env,\n" +
        "then apply it with:\n" +
        `  ${RESTART_COMMAND}`,
    ])
  })

  it("keeps waiting to the timeout when the container cannot be inspected", async () => {
    const { docker, inspectTimeouts } = createWaitDocker({ states: [undefined] })

    const { startStatus, scripted } = await runStart({ docker, fetchFn: fetchReplying(["down"]) })

    expect(startStatus).toBe("starting")
    expect(scripted.spinnerMessages).toEqual([
      "start: Waiting for the server to come up",
      "stop: Server did not respond within 2 minutes — check: docker logs vault-cortex",
    ])
    // One inspect per 2 s tick, each capped at 5 s or the time left: the
    // ticks 4 s and 2 s before the deadline get 4 s and 2 s.
    expect(inspectTimeouts).toEqual([...Array.from({ length: 58 }, () => 5_000), 4_000, 2_000])
  })

  it("ends a wait that never gets an answer exactly at its deadline, cutting the last pause short", async () => {
    const { docker } = createWaitDocker({ states: [undefined] })
    // Each refused request takes 0.7 s, so a tick lasts 2.7 s and the last
    // pause starts 0.5 s before the deadline: a full 2 s pause would end
    // the wait 1.5 s late.
    const slowRefusingFetch: typeof fetch = async () => {
      await new Promise((resolveDelay) => setTimeout(resolveDelay, 700))
      throw new Error("ECONNREFUSED")
    }
    const startedAt = Date.now()

    const { startStatus } = await runStart({ docker, fetchFn: slowRefusingFetch })

    expect(startStatus).toBe("starting")
    expect(Date.now() - startedAt).toBe(120_000)
  })

  it("reads why the first run exited while Docker waits to restart it, up to the run's end", async () => {
    const { docker, logReads } = createWaitDocker({
      states: [waitingState(1, "F1"), runState(1, "T1")],
      logLinesUntil: {
        F1: ["ERROR: bad VAULT_NAME"],
        T1: ["a line from before the new run"],
      },
    })

    const { startStatus, scripted } = await runStart({
      docker,
      fetchFn: fetchReplying(["down", "down", "serving"]),
    })

    expect(startStatus).toBe("running")
    expect(logReads).toEqual(["F1"])
    expect(scripted.prints).toEqual(["ERROR: bad VAULT_NAME"])
  })

  it("ends restarting at the second exit even when no check sees a run in progress", async () => {
    const { docker, logReads } = createWaitDocker({
      states: [waitingState(2, "F2")],
      logLinesUntil: { F2: ["ERROR: bad VAULT_NAME"] },
    })

    const { startStatus, scripted } = await runStart({ docker, fetchFn: fetchReplying(["down"]) })

    expect(startStatus).toBe("restarting")
    expect(logReads).toEqual(["F2"])
    expect(scripted.prints).toEqual(["ERROR: bad VAULT_NAME"])
  })
})

const PORT_TAKEN_BY_PROGRAM =
  "Port 8000 is in use — another program on this machine holds it, so the server can't publish it.\n" +
  "Your current server, if any, is still running.\n" +
  "If you just stopped a server, it can take a few seconds to release the port.\n" +
  "Free the port, or choose another with:\n" +
  "  npx vault-cortex@latest configure --dir '/srv/vault-cortex'\n" +
  "Then run:\n" +
  "  npx vault-cortex@latest restart --dir '/srv/vault-cortex'"

/** A running container's TCP publication of port 8000 on every address. */
const publishedBy = (
  containerName: string,
  overrides: Partial<PublishedPort> = {},
): PublishedPort => {
  return {
    hostPort: 8000,
    containerName,
    hostAddress: "",
    protocol: "tcp",
    running: true,
    ...overrides,
  }
}

/**
 * A ready daemon whose containers publish these ports, recording every
 * removal and run, and whose started server answers at once.
 */
const createPortDocker = (
  publishedPorts: ReadonlyArray<PublishedPort> | undefined,
): { docker: DockerRunner; calls: string[] } => {
  const calls: string[] = []
  const docker: DockerRunner = {
    ...dockerReady,
    publishedHostPorts: () => publishedPorts,
    stopAndRemoveContainer: (nameOrId) => {
      calls.push(`rm:${nameOrId}`)
      return true
    },
    dockerRun: () => {
      calls.push("run")
      return true
    },
  }
  return { docker, calls }
}

const OWN_CONTAINER = cliContainer("vault-cortex", { id: "3f9c2b" })

describe("containerStart.start port checks", () => {
  it("refuses a port another program holds before removing the old container", async () => {
    // Held at the first test and still held after the 2 s pause.
    vi.mocked(hostPort.isInUse).mockResolvedValueOnce(true).mockResolvedValueOnce(true)
    const { docker, calls } = createPortDocker([])

    const { startStatus, scripted } = await runStart({
      docker,
      fetchFn: fetchReplying(["serving"]),
      container: OWN_CONTAINER,
    })

    expect(startStatus).toBe("not-started")
    expect(calls).toEqual([])
    expect(scripted.errors).toEqual([PORT_TAKEN_BY_PROGRAM])
  })

  it("starts once a port still held after the first test is released within 2 seconds", async () => {
    vi.mocked(hostPort.isInUse).mockResolvedValueOnce(true).mockResolvedValueOnce(false)
    const { docker, calls } = createPortDocker([])

    const { startStatus } = await runStart({ docker, fetchFn: fetchReplying(["serving"]) })

    expect(startStatus).toBe("running")
    expect(calls).toEqual(["run"])
  })

  it("refuses a port another running container publishes, naming it, without the bind test", async () => {
    const { docker, calls } = createPortDocker([publishedBy("other-app")])

    const { startStatus, scripted } = await runStart({
      docker,
      fetchFn: fetchReplying(["serving"]),
    })

    expect(startStatus).toBe("not-started")
    expect(calls).toEqual([])
    expect(vi.mocked(hostPort.isInUse)).not.toHaveBeenCalled()
    expect(scripted.errors).toEqual([
      'Port 8000 is in use — the "other-app" container publishes it, so the server can\'t publish it.\n' +
        "Your current server, if any, is still running.\n" +
        "Free the port, or choose another with:\n" +
        "  npx vault-cortex@latest configure --dir '/srv/vault-cortex'\n" +
        "Then run:\n" +
        "  npx vault-cortex@latest restart --dir '/srv/vault-cortex'",
    ])
  })

  it("restarts the install when its own running container is what holds the port, removing it by ID", async () => {
    // The install's own container holds the port at every test, as it does
    // until the start removes it.
    vi.mocked(hostPort.isInUse).mockResolvedValueOnce(true).mockResolvedValueOnce(true)
    const { docker, calls } = createPortDocker([publishedBy("vault-cortex")])

    const { startStatus } = await runStart({
      docker,
      fetchFn: fetchReplying(["serving"]),
      container: OWN_CONTAINER,
    })

    expect(startStatus).toBe("running")
    expect(calls).toEqual(["rm:3f9c2b", "run"])
  })

  it("refuses when Docker can't list its ports, removing nothing and leaving a quoted .env as it was", async () => {
    const installDir = mkdtempSync(join(tmpdir(), "vault-cli-start-"))
    onTestFinished(() => {
      rmSync(installDir, { recursive: true, force: true })
    })
    const envFilePath = join(installDir, ".env")
    writeFileSync(envFilePath, 'VAULT_NAME="My Vault"\n')
    const { docker, calls } = createPortDocker(undefined)

    const { startStatus, scripted } = await runStart({
      docker,
      fetchFn: fetchReplying(["serving"]),
      container: OWN_CONTAINER,
      deployment: { ...LOCAL_DEPLOYMENT, envFilePath },
    })

    expect(startStatus).toBe("not-started")
    expect(calls).toEqual([])
    expect(readFileSync(envFilePath, "utf8")).toBe('VAULT_NAME="My Vault"\n')
    expect(scripted.errors).toEqual([
      "Docker did not say which ports its containers publish, so the CLI can't tell whether port 8000 is free.\n" +
        "Your current server, if any, is still running.\n" +
        "Check that Docker is working, then run:\n" +
        "  npx vault-cortex@latest restart --dir '/srv/vault-cortex'",
    ])
  })

  it("tests an IPv6 BIND_ADDRESS without its brackets", async () => {
    const { docker } = createPortDocker([])
    const scripted = createScriptedPrompts()

    await containerStart.checkPort(
      { deployment: { ...LOCAL_DEPLOYMENT, bindAddress: "[::1]" }, finishCommand: "restart" },
      { prompts: scripted.prompts, docker },
    )

    expect(vi.mocked(hostPort.isInUse)).toHaveBeenCalledTimes(1)
    expect(vi.mocked(hostPort.isInUse)).toHaveBeenCalledWith({ address: "::1", port: 8000 })
  })

  it("tests every address when BIND_ADDRESS is empty, as a remote install publishes", async () => {
    const { docker } = createPortDocker([])
    const scripted = createScriptedPrompts()

    await containerStart.checkPort(
      { deployment: { ...LOCAL_DEPLOYMENT, bindAddress: "" }, finishCommand: "restart" },
      { prompts: scripted.prompts, docker },
    )

    expect(vi.mocked(hostPort.isInUse)).toHaveBeenCalledTimes(1)
    expect(vi.mocked(hostPort.isInUse)).toHaveBeenCalledWith({ address: "", port: 8000 })
  })
})
