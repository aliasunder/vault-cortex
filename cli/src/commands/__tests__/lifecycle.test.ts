import {
  appendFileSync,
  chmodSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { describe, expect, it, onTestFinished, vi } from "vitest"

import { type DockerLogsParams, type DockerRunner } from "../../adapters/docker.js"
import { envFile } from "../../adapters/env-file.js"
import { runDown, runLogs, runRestart, runStart } from "../lifecycle.js"

import {
  allOutput,
  authTokenTexts,
  cliContainer,
  createRecordingClipboard,
  createRecordingDocker,
  createRecordingDockerHolding,
  mountedVaultPath,
  createScriptedPrompts,
  dockerDown,
  dockerNotInstalled,
  dockerReady,
  failingClipboard,
  fetchNever,
  fetchOk,
  noClipboard,
  NO_RUNTIME_GUIDANCE,
  notRunningGuidance,
  permissionDeniedGuidance,
  runOnFakeTimers,
  showAuthTokenQuestion,
  terminalWithClipboard,
  terminalWithoutClipboard,
  withoutInputTerminal,
  workingClipboard,
  noEnvFoundMessage,
} from "../../__tests__/command-stubs.js"

// The port check listens on the host; these tests treat every port as free.
vi.mock("../../adapters/host-port.js", () => ({ hostPort: { isInUse: vi.fn(async () => false) } }))

// Creates a temp target dir and registers its removal at creation time, so
// the suite self-cleans even when an assertion throws mid-test.
const makeTempTargetDir = (prefix: string): string => {
  const targetDir = mkdtempSync(join(tmpdir(), prefix))
  onTestFinished(() => {
    rmSync(targetDir, { recursive: true, force: true })
  })
  return targetDir
}

// Start refuses a VAULT_PATH that names no folder, so each install gets a real
// one inside its temp target dir, removed with it.
const makeVaultDir = (targetDir: string, folderName = "MyVault"): string => {
  const vaultDir = join(targetDir, folderName)
  mkdirSync(vaultDir)
  return vaultDir
}

const writeLocalEnv = (targetDir: string): void => {
  writeFileSync(
    join(targetDir, ".env"),
    `MCP_AUTH_TOKEN=abc123\nVAULT_PATH=${makeVaultDir(targetDir)}\nPUBLIC_URL=http://localhost:8000\n`,
  )
}

const writeRemoteEnv = (targetDir: string): void => {
  writeFileSync(
    join(targetDir, ".env"),
    "MCP_AUTH_TOKEN=abc123\nOBSIDIAN_AUTH_TOKEN=sync-token\nVAULT_NAME=MyVault\nPUBLIC_URL=https://vault.example.com\n",
  )
}

describe("runDown", () => {
  it("exits 1 when no .env exists in the target directory", async () => {
    const targetDir = join(tmpdir(), "vault-cli-down-missing")
    const scripted = createScriptedPrompts()

    const exitCode = await runDown(
      { dir: targetDir },
      { prompts: scripted.prompts, docker: dockerReady },
    )

    expect(exitCode).toBe(1)
    expect(scripted.errors).toEqual([noEnvFoundMessage(targetDir)])
  })

  it("exits 1 when the install folder's path holds a control character", async () => {
    const targetDir = join(makeTempTargetDir("vault-cli-down-"), "notes\u001b[8m")
    mkdirSync(targetDir)
    writeLocalEnv(targetDir)
    const scripted = createScriptedPrompts()

    const exitCode = await runDown(
      { dir: targetDir },
      { prompts: scripted.prompts, docker: dockerReady },
    )

    expect(exitCode).toBe(1)
    expect(scripted.errors).toEqual([
      "The install folder's path contains a control character, which a terminal cannot show. Choose another folder with --dir.",
    ])
  })

  it("exits 1 when every user can change the install folder", async () => {
    const targetDir = makeTempTargetDir("vault-cli-down-")
    writeLocalEnv(targetDir)
    chmodSync(targetDir, 0o777)
    const scripted = createScriptedPrompts()

    const exitCode = await runDown(
      { dir: targetDir },
      { prompts: scripted.prompts, docker: dockerReady },
    )

    expect(exitCode).toBe(1)
    expect(scripted.errors).toEqual([
      `Every user on this machine can change ${targetDir}, so the CLI won't use it. Remove other users' write permission from it, or choose another folder with --dir.`,
    ])
  })

  it("exits 1 when another user owns the install folder", async () => {
    const targetDir = makeTempTargetDir("vault-cli-down-")
    writeLocalEnv(targetDir)
    // Tests cannot hand a folder to another user, so its owner is reported as one.
    vi.spyOn(envFile, "folderOwnership").mockReturnValueOnce({
      ownerUid: 4242,
      mode: 0o40755,
      aclAllowsAccess: false,
    })
    onTestFinished(() => {
      vi.restoreAllMocks()
    })
    const scripted = createScriptedPrompts()

    const exitCode = await runDown(
      { dir: targetDir },
      { prompts: scripted.prompts, docker: dockerReady },
    )

    expect(exitCode).toBe(1)
    expect(scripted.errors).toEqual([
      `${targetDir} belongs to another user, and the CLI uses only an install folder that you or root own. Choose a folder of your own with --dir.`,
    ])
  })

  it("exits 1 when Docker daemon is not running", async () => {
    const targetDir = makeTempTargetDir("vault-cli-down-")
    writeLocalEnv(targetDir)
    const scripted = createScriptedPrompts()

    const exitCode = await runDown(
      { dir: targetDir },
      { prompts: scripted.prompts, docker: dockerDown },
    )

    expect(exitCode).toBe(1)
    expect(scripted.errors).toEqual([notRunningGuidance()])
  })

  // Each platform's install line is pinned in messages.test.ts.
  it("exits 1 with install guidance when no container runtime is installed", async () => {
    const targetDir = makeTempTargetDir("vault-cli-down-")
    writeLocalEnv(targetDir)
    const scripted = createScriptedPrompts()

    const exitCode = await runDown(
      { dir: targetDir },
      { prompts: scripted.prompts, docker: dockerNotInstalled },
    )

    expect(exitCode).toBe(1)
    expect(scripted.errors).toEqual([NO_RUNTIME_GUIDANCE])
  })

  it("succeeds without removing anything when no container exists", async () => {
    const targetDir = makeTempTargetDir("vault-cli-down-")
    writeLocalEnv(targetDir)
    const removeCalls: string[] = []
    const dockerNoContainer: DockerRunner = {
      ...dockerReady,
      lookUpInstallContainer: () => ({ kind: "none" }),
      stopAndRemoveContainer: () => {
        removeCalls.push("called")
        return true
      },
    }
    const scripted = createScriptedPrompts()

    const exitCode = await runDown(
      { dir: targetDir },
      { prompts: scripted.prompts, docker: dockerNoContainer },
    )

    expect(exitCode).toBe(0)
    expect(removeCalls).toEqual([])
    expect(scripted.logs).toEqual(["No vault-cortex container found — nothing to stop."])
  })

  it("tears down a local .env lacking PUBLIC_URL without rejecting it", async () => {
    const targetDir = makeTempTargetDir("vault-cli-down-")
    // A compose-era .env that upgrade/restart would reject — teardown
    // must still work on it.
    writeFileSync(join(targetDir, ".env"), "MCP_AUTH_TOKEN=abc123\nVAULT_PATH=/home/user/MyVault\n")
    const removeCalls: string[] = []
    const dockerWithRemoveSpy: DockerRunner = {
      ...dockerReady,
      stopAndRemoveContainer: () => {
        removeCalls.push("called")
        return true
      },
    }
    const scripted = createScriptedPrompts()

    const exitCode = await runDown(
      { dir: targetDir },
      { prompts: scripted.prompts, docker: dockerWithRemoveSpy },
    )

    expect(exitCode).toBe(0)
    expect(scripted.errors).toEqual([])
    expect(removeCalls).toEqual(["called"])
  })

  it("treats an empty .env as an init'd local install", async () => {
    const targetDir = makeTempTargetDir("vault-cli-down-")
    // Only a missing .env stops the init'd-folder check; an empty one is a
    // local install with every setting at its default.
    writeFileSync(join(targetDir, ".env"), "")
    const recording = createRecordingDocker()
    const scripted = createScriptedPrompts()

    const exitCode = await runDown(
      { dir: targetDir },
      { prompts: scripted.prompts, docker: recording.docker },
    )

    expect(exitCode).toBe(0)
    expect(scripted.errors).toEqual([])
    expect(recording.calls).toEqual(["inspect:vault-cortex", "rm:vault-cortex"])
  })

  it("removes the container and reports data preservation", async () => {
    const targetDir = makeTempTargetDir("vault-cli-down-")
    writeLocalEnv(targetDir)
    const removeCalls: string[] = []
    const dockerSpy: DockerRunner = {
      ...dockerReady,
      stopAndRemoveContainer: () => {
        removeCalls.push("called")
        return true
      },
    }
    const scripted = createScriptedPrompts()

    const exitCode = await runDown(
      { dir: targetDir },
      { prompts: scripted.prompts, docker: dockerSpy },
    )

    expect(exitCode).toBe(0)
    expect(removeCalls).toEqual(["called"])
    expect(scripted.logs).toEqual([
      "Container stopped and removed. Your vault data, search index, and settings are untouched.",
    ])
    expect(scripted.outros).toEqual([
      `Start again with: npx vault-cortex@latest start --dir '${targetDir}'`,
    ])
  })

  it("exits 1 when the container removal fails", async () => {
    const targetDir = makeTempTargetDir("vault-cli-down-")
    writeLocalEnv(targetDir)
    const dockerRemoveFails: DockerRunner = {
      ...dockerReady,
      stopAndRemoveContainer: () => false,
    }
    const scripted = createScriptedPrompts()

    const exitCode = await runDown(
      { dir: targetDir },
      { prompts: scripted.prompts, docker: dockerRemoveFails },
    )

    expect(exitCode).toBe(1)
    expect(scripted.errors).toEqual([
      "Could not remove the container — check: docker rm -f vault-cortex",
    ])
    expect(scripted.outros).toEqual([])
  })
})

describe("runLogs", () => {
  it("exits 1 when no .env exists in the target directory", async () => {
    const targetDir = join(tmpdir(), "vault-cli-logs-missing")
    const scripted = createScriptedPrompts()

    const exitCode = await runLogs(
      { dir: targetDir },
      { prompts: scripted.prompts, docker: dockerReady },
    )

    expect(exitCode).toBe(1)
    expect(scripted.errors).toEqual([noEnvFoundMessage(targetDir)])
  })

  it("exits 1 when Docker daemon is not running", async () => {
    const targetDir = makeTempTargetDir("vault-cli-logs-")
    writeLocalEnv(targetDir)
    const scripted = createScriptedPrompts()

    const exitCode = await runLogs(
      { dir: targetDir },
      { prompts: scripted.prompts, docker: dockerDown },
    )

    expect(exitCode).toBe(1)
    expect(scripted.errors).toEqual([notRunningGuidance()])
  })

  it("exits 1 with a restart hint when no container exists", async () => {
    const targetDir = makeTempTargetDir("vault-cli-logs-")
    writeLocalEnv(targetDir)
    const streamCalls: DockerLogsParams[] = []
    const dockerNoContainer: DockerRunner = {
      ...dockerReady,
      lookUpInstallContainer: () => ({ kind: "none" }),
      streamLogs: async (params) => {
        streamCalls.push(params)
        return 0
      },
    }
    const scripted = createScriptedPrompts()

    const exitCode = await runLogs(
      { dir: targetDir },
      { prompts: scripted.prompts, docker: dockerNoContainer },
    )

    expect(exitCode).toBe(1)
    expect(streamCalls).toEqual([])
    expect(scripted.errors).toEqual([
      `No vault-cortex container — start it with: npx vault-cortex@latest start --dir '${targetDir}'`,
    ])
  })

  it("passes --follow and --since through to the log stream", async () => {
    const targetDir = makeTempTargetDir("vault-cli-logs-")
    writeLocalEnv(targetDir)
    const streamCalls: DockerLogsParams[] = []
    const dockerSpy: DockerRunner = {
      ...dockerReady,
      streamLogs: async (params) => {
        streamCalls.push(params)
        return 0
      },
    }
    const scripted = createScriptedPrompts()

    const exitCode = await runLogs(
      { dir: targetDir, follow: true, since: "10m" },
      { prompts: scripted.prompts, docker: dockerSpy },
    )

    expect(exitCode).toBe(0)
    expect(streamCalls).toEqual([{ instanceName: "vault-cortex", follow: true, since: "10m" }])
  })

  it("defaults to a non-following stream with no since bound", async () => {
    const targetDir = makeTempTargetDir("vault-cli-logs-")
    writeLocalEnv(targetDir)
    const streamCalls: DockerLogsParams[] = []
    const dockerSpy: DockerRunner = {
      ...dockerReady,
      streamLogs: async (params) => {
        streamCalls.push(params)
        return 0
      },
    }
    const scripted = createScriptedPrompts()

    const exitCode = await runLogs(
      { dir: targetDir },
      { prompts: scripted.prompts, docker: dockerSpy },
    )

    expect(exitCode).toBe(0)
    expect(streamCalls).toEqual([{ instanceName: "vault-cortex", follow: false, since: undefined }])
  })

  it("passes the stream's exit code through as its own", async () => {
    const targetDir = makeTempTargetDir("vault-cli-logs-")
    writeLocalEnv(targetDir)
    const dockerInterrupted: DockerRunner = {
      ...dockerReady,
      streamLogs: async () => 130,
    }
    const scripted = createScriptedPrompts()

    const exitCode = await runLogs(
      { dir: targetDir },
      { prompts: scripted.prompts, docker: dockerInterrupted },
    )

    expect(exitCode).toBe(130)
  })
})

describe("runStart", () => {
  it("runs the full re-create cycle with start-phrased messaging", async () => {
    const targetDir = makeTempTargetDir("vault-cli-start-")
    writeLocalEnv(targetDir)
    const scripted = createScriptedPrompts()

    const exitCode = await runStart(
      { dir: targetDir },
      {
        prompts: scripted.prompts,
        ...terminalWithClipboard,
        docker: dockerReady,
        fetchFn: fetchOk,
      },
    )

    expect(exitCode).toBe(0)
    // The health-check spinner proves the cycle actually ran — the labels
    // alone could pass on an early return.
    expect(scripted.spinnerMessages).toEqual([
      "start: Waiting for the server to come up",
      "stop: Server is up — health check passed.",
    ])
    expect(scripted.logs).toEqual([
      "Starting container...",
      "MCP address: http://localhost:8000/mcp",
      "Started with the settings from .env.",
    ])
    expect(scripted.successes).toEqual([authTokenTexts(targetDir).copied])
    expect(scripted.outros).toEqual(["Start complete."])
  })

  it("exits 1 when Docker daemon is not running", async () => {
    const targetDir = makeTempTargetDir("vault-cli-start-")
    writeLocalEnv(targetDir)
    const scripted = createScriptedPrompts()

    const exitCode = await runStart(
      { dir: targetDir },
      {
        prompts: scripted.prompts,
        ...terminalWithoutClipboard,
        docker: dockerDown,
        fetchFn: fetchNever,
      },
    )

    expect(exitCode).toBe(1)
    expect(scripted.errors).toEqual([notRunningGuidance()])
  })

  it("exits 1 with the access message, removing nothing, when the runtime refuses this user", async () => {
    const targetDir = makeTempTargetDir("vault-cli-start-")
    writeLocalEnv(targetDir)
    const scripted = createScriptedPrompts()
    const removedContainers: string[] = []
    const dockerRefusing: DockerRunner = {
      ...dockerDown,
      daemonStatus: () => "permission-denied",
      stopAndRemoveContainer: (instanceName) => {
        removedContainers.push(instanceName)
        return true
      },
    }

    const exitCode = await runStart(
      { dir: targetDir },
      {
        prompts: scripted.prompts,
        ...terminalWithoutClipboard,
        docker: dockerRefusing,
        fetchFn: fetchNever,
      },
    )

    expect(exitCode).toBe(1)
    expect(scripted.errors).toEqual([permissionDeniedGuidance()])
    expect(removedContainers).toEqual([])
  })

  it("exits 1 when no .env exists in the target directory", async () => {
    const targetDir = join(tmpdir(), "vault-cli-start-missing")
    const scripted = createScriptedPrompts()

    const exitCode = await runStart(
      { dir: targetDir },
      {
        prompts: scripted.prompts,
        ...terminalWithoutClipboard,
        docker: dockerReady,
        fetchFn: fetchNever,
      },
    )

    expect(exitCode).toBe(1)
    expect(scripted.errors).toEqual([noEnvFoundMessage(targetDir)])
  })
})

describe("the copy of the auth token when start has the server up", () => {
  it("copies the token on an install's first start and says so above the outro", async () => {
    const targetDir = makeTempTargetDir("vault-cli-start-")
    writeLocalEnv(targetDir)
    const scripted = createScriptedPrompts()
    const successSpy = vi.spyOn(scripted.prompts, "success")
    const outroSpy = vi.spyOn(scripted.prompts, "outro")
    const { clipboard, copiedTexts } = createRecordingClipboard()

    const exitCode = await runStart(
      { dir: targetDir },
      {
        prompts: scripted.prompts,
        clipboard,
        outputIsTerminal: true,
        docker: dockerReady,
        fetchFn: fetchOk,
      },
    )

    expect(exitCode).toBe(0)
    expect(copiedTexts).toEqual(["abc123"])
    expect(scripted.logs).toEqual([
      "Starting container...",
      "MCP address: http://localhost:8000/mcp",
      "Started with the settings from .env.",
    ])
    expect(scripted.successes).toEqual([authTokenTexts(targetDir).copied])
    expect(successSpy).toHaveBeenCalledBefore(outroSpy)
    expect(scripted.outros).toEqual(["Start complete."])
  })

  it.each([
    {
      label: "with --no-clipboard",
      run: runStart,
      flags: { clipboard: false },
      successLog: "Started with the settings from .env.",
      says: "notCopied" as const,
    },
    {
      label: "when its output is not a terminal, where nobody would see the notice",
      run: runStart,
      outputIsTerminal: false,
      successLog: "Started with the settings from .env.",
      says: "notATerminal" as const,
    },
    {
      label: "on a later start, when the volume with the apps' sign-ins exists",
      run: runStart,
      volumeNames: ["other_mcp_data", "vault-cortex_mcp_data"],
      successLog: "Started with the settings from .env.",
      says: "notCopied" as const,
    },
    {
      label: "when Docker can't list its volumes",
      run: runStart,
      volumeNames: undefined,
      successLog: "Started with the settings from .env.",
      says: "notCopied" as const,
    },
    {
      label: "on a first start with a member, whose secret the owner may be about to send",
      run: runStart,
      envLine: `MEMBER_SECRETS=alex:${"0123456789abcdef".repeat(4)}\n`,
      successLog: "Started with the settings from .env.",
      says: "membersListed" as const,
    },
    {
      label: "on a first start with a member list the CLI can't read",
      run: runStart,
      envLine: "MEMBER_SECRETS=alex\n",
      successLog: "Started with the settings from .env.",
      says: "membersListed" as const,
    },
    {
      label: "on restart",
      run: runRestart,
      successLog: "Applied the current .env settings.",
      says: "notCopied" as const,
    },
  ])("leaves the clipboard alone $label, and says so", async (startCase) => {
    const { run, flags, outputIsTerminal = true, envLine, successLog, says } = startCase
    const volumeNames = "volumeNames" in startCase ? startCase.volumeNames : []
    const targetDir = makeTempTargetDir("vault-cli-start-")
    writeLocalEnv(targetDir)
    if (envLine) appendFileSync(join(targetDir, ".env"), envLine)
    const scripted = createScriptedPrompts()
    const { clipboard, copiedTexts } = createRecordingClipboard()

    const exitCode = await run(
      { dir: targetDir, ...flags },
      {
        prompts: scripted.prompts,
        clipboard,
        outputIsTerminal,
        docker: { ...dockerReady, listVolumeNames: () => volumeNames },
        fetchFn: fetchOk,
      },
    )

    expect(exitCode).toBe(0)
    expect(copiedTexts).toEqual([])
    expect(scripted.successes).toEqual([])
    expect(scripted.logs).toEqual([
      "Starting container...",
      "MCP address: http://localhost:8000/mcp",
      successLog,
      authTokenTexts(targetDir)[says],
    ])
  })

  it("asks for the volumes before the start creates one, so the first start still copies", async () => {
    const targetDir = makeTempTargetDir("vault-cli-start-")
    writeLocalEnv(targetDir)
    const scripted = createScriptedPrompts()
    const { clipboard, copiedTexts } = createRecordingClipboard()
    const volumeNames: string[] = []

    const exitCode = await runStart(
      { dir: targetDir },
      {
        prompts: scripted.prompts,
        clipboard,
        outputIsTerminal: true,
        docker: {
          ...dockerReady,
          listVolumeNames: () => [...volumeNames],
          dockerRun: (params) => {
            volumeNames.push("vault-cortex_mcp_data")
            return dockerReady.dockerRun(params)
          },
        },
        fetchFn: fetchOk,
      },
    )

    expect(exitCode).toBe(0)
    expect(volumeNames).toEqual(["vault-cortex_mcp_data"])
    expect(copiedTexts).toEqual(["abc123"])
  })

  it.each([
    { label: "on a later start", flags: {}, volumeNames: ["vault-cortex_mcp_data"] },
    { label: "with --no-clipboard", flags: { clipboard: false }, volumeNames: [] },
  ])(
    "names get-auth-token --show $label where no clipboard program is found",
    async (startCase) => {
      const targetDir = makeTempTargetDir("vault-cli-start-")
      writeLocalEnv(targetDir)
      const scripted = createScriptedPrompts()

      const exitCode = await runStart(
        { dir: targetDir, ...startCase.flags },
        {
          prompts: scripted.prompts,
          clipboard: noClipboard,
          outputIsTerminal: true,
          docker: { ...dockerReady, listVolumeNames: () => startCase.volumeNames },
          fetchFn: fetchOk,
        },
      )

      expect(exitCode).toBe(0)
      expect(scripted.logs.at(-1)).toBe(authTokenTexts(targetDir).noClipboard)
    },
  )

  it.each([
    {
      label: "copies the token on its first start, though another install's data exists",
      volumeNames: ["vault-cortex_mcp_data", "work_vault_data"],
      copiedTexts: ["abc123"],
    },
    {
      label: "leaves the clipboard alone on a later start",
      volumeNames: ["work_mcp_data"],
      copiedTexts: [],
    },
  ])("on a remote install named work, $label", async ({ volumeNames, copiedTexts }) => {
    const targetDir = makeTempTargetDir("vault-cli-start-")
    writeRemoteEnv(targetDir)
    appendFileSync(join(targetDir, ".env"), "INSTANCE_NAME=work\n")
    const recording = createRecordingClipboard()

    const exitCode = await runStart(
      { dir: targetDir },
      {
        prompts: createScriptedPrompts().prompts,
        clipboard: recording.clipboard,
        outputIsTerminal: true,
        docker: { ...dockerReady, listVolumeNames: () => volumeNames },
        fetchFn: fetchOk,
      },
    )

    expect(exitCode).toBe(0)
    expect(recording.copiedTexts).toEqual(copiedTexts)
  })

  it.each([
    { label: "no clipboard program is found", clipboard: noClipboard },
    { label: "the clipboard takes nothing", clipboard: failingClipboard },
  ])("asks on a first start when $label, and shows the token after a yes", async (startCase) => {
    const targetDir = makeTempTargetDir("vault-cli-start-")
    writeLocalEnv(targetDir)
    const scripted = createScriptedPrompts([true])
    const logSpy = vi.spyOn(scripted.prompts, "log")
    const confirmSpy = vi.spyOn(scripted.prompts, "confirm")

    const exitCode = await runStart(
      { dir: targetDir },
      {
        prompts: scripted.prompts,
        clipboard: startCase.clipboard,
        outputIsTerminal: true,
        docker: dockerReady,
        fetchFn: fetchOk,
      },
    )

    expect(exitCode).toBe(0)
    expect(scripted.confirmCalls).toEqual([{ message: showAuthTokenQuestion, initialValue: false }])
    // The result of the start stands above the question, so ctrl-C there hides nothing.
    expect(scripted.logs).toEqual([
      "Starting container...",
      "MCP address: http://localhost:8000/mcp",
      "Started with the settings from .env.",
    ])
    expect(logSpy).toHaveBeenCalledBefore(confirmSpy)
    expect(logSpy).not.toHaveBeenCalledAfter(confirmSpy)
    expect(scripted.prints).toEqual(["Nothing copied. Your auth token:\n  abc123"])
    expect(scripted.outros).toEqual(["Start complete."])
  })

  it("shows no token on a first start after a no, and names get-auth-token --show", async () => {
    const targetDir = makeTempTargetDir("vault-cli-start-")
    writeLocalEnv(targetDir)
    const scripted = createScriptedPrompts([false])

    const exitCode = await runStart(
      { dir: targetDir },
      {
        prompts: scripted.prompts,
        ...terminalWithoutClipboard,
        docker: dockerReady,
        fetchFn: fetchOk,
      },
    )

    expect(exitCode).toBe(0)
    expect(scripted.asked).toEqual([showAuthTokenQuestion])
    expect(scripted.logs.at(-1)).toBe(authTokenTexts(targetDir).declined)
    expect(allOutput(scripted)).not.toContain("abc123")
  })

  it("asks nothing on a first start whose input is not a terminal, so a script never waits", async () => {
    const targetDir = makeTempTargetDir("vault-cli-start-")
    writeLocalEnv(targetDir)
    const scripted = createScriptedPrompts()

    const exitCode = await runStart(
      { dir: targetDir },
      {
        prompts: withoutInputTerminal(scripted),
        ...terminalWithoutClipboard,
        docker: dockerReady,
        fetchFn: fetchOk,
      },
    )

    expect(exitCode).toBe(0)
    expect(scripted.asked).toEqual([])
    expect(scripted.logs.at(-1)).toBe(authTokenTexts(targetDir).noClipboard)
  })

  it("names get-auth-token --show with a member listed where no clipboard program is found", async () => {
    const targetDir = makeTempTargetDir("vault-cli-start-")
    writeLocalEnv(targetDir)
    appendFileSync(join(targetDir, ".env"), `MEMBER_SECRETS=alex:${"0123456789abcdef".repeat(4)}\n`)
    const scripted = createScriptedPrompts()

    const exitCode = await runStart(
      { dir: targetDir },
      {
        prompts: scripted.prompts,
        ...terminalWithoutClipboard,
        docker: dockerReady,
        fetchFn: fetchOk,
      },
    )

    expect(exitCode).toBe(0)
    expect(scripted.logs.at(-1)).toBe(authTokenTexts(targetDir).noClipboard)
  })

  it.each([
    { label: "once the server is up", fetchFn: fetchOk },
    {
      label: "while it waits at its Obsidian Sync sign-in page",
      fetchFn: async () => Response.json({ ok: true, mode: "setup" }),
    },
  ])("restart names get-auth-token --show over SSH $label", async ({ fetchFn }) => {
    const targetDir = makeTempTargetDir("vault-cli-restart-")
    writeRemoteEnv(targetDir)
    const scripted = createScriptedPrompts()

    const exitCode = await runRestart(
      { dir: targetDir },
      { prompts: scripted.prompts, docker: dockerReady, clipboard: noClipboard, fetchFn },
    )

    expect(exitCode).toBe(0)
    expect(scripted.logs.at(-1)).toBe(authTokenTexts(targetDir).noClipboard)
  })

  it("copies nothing from a .env without a token", async () => {
    const targetDir = makeTempTargetDir("vault-cli-start-")
    writeFileSync(
      join(targetDir, ".env"),
      `VAULT_PATH=${makeVaultDir(targetDir)}\nPUBLIC_URL=http://localhost:8000\n`,
    )
    const scripted = createScriptedPrompts()
    const { clipboard, copiedTexts } = createRecordingClipboard()

    const exitCode = await runStart(
      { dir: targetDir },
      {
        prompts: scripted.prompts,
        clipboard,
        outputIsTerminal: true,
        docker: dockerReady,
        fetchFn: fetchOk,
      },
    )

    expect(exitCode).toBe(0)
    expect(copiedTexts).toEqual([])
    expect(scripted.successes).toEqual([])
    expect(scripted.logs.at(-1)).toBe(authTokenTexts(targetDir).notCopied)
  })

  it("copies nothing while the server waits at its Obsidian Sync sign-in page", async () => {
    const targetDir = makeTempTargetDir("vault-cli-start-")
    writeRemoteEnv(targetDir)
    const scripted = createScriptedPrompts()
    const { clipboard, copiedTexts } = createRecordingClipboard()

    const exitCode = await runStart(
      { dir: targetDir },
      {
        prompts: scripted.prompts,
        clipboard,
        outputIsTerminal: true,
        docker: dockerReady,
        fetchFn: async () => Response.json({ ok: true, mode: "setup" }),
      },
    )

    expect(exitCode).toBe(0)
    expect(scripted.outros).toEqual(["Started — waiting for Obsidian Sync sign-in."])
    expect(copiedTexts).toEqual([])
    expect(scripted.successes).toEqual([])
  })

  it("copies nothing when the server does not answer", async () => {
    const targetDir = makeTempTargetDir("vault-cli-start-")
    writeLocalEnv(targetDir)
    const scripted = createScriptedPrompts()
    const { clipboard, copiedTexts } = createRecordingClipboard()

    const exitCode = await runOnFakeTimers(() => {
      return runStart(
        { dir: targetDir },
        {
          prompts: scripted.prompts,
          clipboard,
          outputIsTerminal: true,
          docker: dockerReady,
          fetchFn: async () => {
            throw new Error("connection refused")
          },
        },
      )
    })

    expect(exitCode).toBe(1)
    expect(scripted.spinnerMessages).toContain(
      "stop: Server did not respond within 2 minutes — check: docker logs vault-cortex",
    )
    expect(copiedTexts).toEqual([])
    expect(scripted.successes).toEqual([])
  })
})

describe("runRestart", () => {
  it("exits 1 when no .env exists in the target directory", async () => {
    const targetDir = join(tmpdir(), "vault-cli-restart-missing")
    const scripted = createScriptedPrompts()

    const exitCode = await runRestart(
      { dir: targetDir },
      {
        prompts: scripted.prompts,
        docker: dockerReady,
        clipboard: workingClipboard,
        fetchFn: fetchNever,
      },
    )

    expect(exitCode).toBe(1)
    expect(scripted.errors).toEqual([noEnvFoundMessage(targetDir)])
  })

  it("exits 1 when local .env has no VAULT_PATH", async () => {
    const targetDir = makeTempTargetDir("vault-cli-restart-")
    writeFileSync(join(targetDir, ".env"), "MCP_AUTH_TOKEN=abc123\n")
    const scripted = createScriptedPrompts()

    const exitCode = await runRestart(
      { dir: targetDir },
      {
        prompts: scripted.prompts,
        docker: dockerReady,
        clipboard: workingClipboard,
        fetchFn: fetchNever,
      },
    )

    expect(exitCode).toBe(1)
    expect(scripted.errors).toEqual([
      `VAULT_PATH is empty or missing — the container cannot start without it. Fix it in ${targetDir}/.env.`,
    ])
  })

  it("exits 1 without mounting the working folder when a quoted VAULT_PATH holds only spaces", async () => {
    const targetDir = makeTempTargetDir("vault-cli-restart-")
    writeFileSync(
      join(targetDir, ".env"),
      'MCP_AUTH_TOKEN=abc123\nVAULT_PATH="  "\nPUBLIC_URL=http://localhost:8000\n',
    )
    const recording = createRecordingDocker()
    const scripted = createScriptedPrompts()

    const exitCode = await runRestart(
      { dir: targetDir },
      {
        prompts: scripted.prompts,
        docker: recording.docker,
        clipboard: workingClipboard,
        fetchFn: fetchOk,
      },
    )

    expect(exitCode).toBe(1)
    expect(scripted.errors).toEqual([
      `VAULT_PATH is empty or missing — the container cannot start without it. Fix it in ${targetDir}/.env.`,
    ])
    expect(recording.calls).toEqual([])
  })

  it("exits 1 when local .env has an empty PUBLIC_URL line", async () => {
    const targetDir = makeTempTargetDir("vault-cli-restart-")
    const vaultDir = makeVaultDir(targetDir)
    writeFileSync(
      join(targetDir, ".env"),
      `MCP_AUTH_TOKEN=abc123\nVAULT_PATH=${vaultDir}\nPUBLIC_URL=\n`,
    )
    const scripted = createScriptedPrompts()

    const exitCode = await runRestart(
      { dir: targetDir },
      {
        prompts: scripted.prompts,
        docker: dockerReady,
        clipboard: workingClipboard,
        fetchFn: fetchNever,
      },
    )

    expect(exitCode).toBe(1)
    expect(scripted.errors).toEqual([
      `PUBLIC_URL is empty or missing — the server requires it. Fix it in ${targetDir}/.env.\n` +
        "Set this line:\n  PUBLIC_URL=http://localhost:8000",
    ])
  })

  it("exits 1 when local .env has no PUBLIC_URL", async () => {
    const targetDir = makeTempTargetDir("vault-cli-restart-")
    const vaultDir = makeVaultDir(targetDir)
    writeFileSync(join(targetDir, ".env"), `MCP_AUTH_TOKEN=abc123\nVAULT_PATH=${vaultDir}\n`)
    const scripted = createScriptedPrompts()

    const exitCode = await runRestart(
      { dir: targetDir },
      {
        prompts: scripted.prompts,
        docker: dockerReady,
        clipboard: workingClipboard,
        fetchFn: fetchNever,
      },
    )

    expect(exitCode).toBe(1)
    expect(scripted.errors).toEqual([
      `PUBLIC_URL is empty or missing — the server requires it. Fix it in ${targetDir}/.env.\n` +
        "Set this line:\n  PUBLIC_URL=http://localhost:8000",
    ])
  })

  it("exits 1 when remote .env has an empty PUBLIC_URL line", async () => {
    const targetDir = makeTempTargetDir("vault-cli-restart-")
    writeFileSync(
      join(targetDir, ".env"),
      "MCP_AUTH_TOKEN=abc123\nOBSIDIAN_AUTH_TOKEN=sync-token\nVAULT_NAME=MyVault\nPUBLIC_URL=\n",
    )
    const scripted = createScriptedPrompts()
    const recording = createRecordingDocker()

    const exitCode = await runRestart(
      { dir: targetDir },
      {
        prompts: scripted.prompts,
        docker: recording.docker,
        clipboard: workingClipboard,
        fetchFn: fetchNever,
      },
    )

    expect(exitCode).toBe(1)
    expect(scripted.errors).toEqual([
      `PUBLIC_URL is empty or missing — the server requires it. Fix it in ${targetDir}/.env.\n` +
        "Set it to the address your MCP clients reach this server at, for example:\n" +
        "  PUBLIC_URL=https://vault.example.com",
    ])
    expect(recording.runParams).toEqual([])
  })

  it("exits 1 when .env's PORT is not a port", async () => {
    const targetDir = makeTempTargetDir("vault-cli-restart-")
    const vaultDir = makeVaultDir(targetDir)
    writeFileSync(
      join(targetDir, ".env"),
      `MCP_AUTH_TOKEN=abc123\nVAULT_PATH=${vaultDir}\nPORT=80a\nPUBLIC_URL=http://localhost:8000\n`,
    )
    const scripted = createScriptedPrompts()
    const recording = createRecordingDocker()

    const exitCode = await runRestart(
      { dir: targetDir },
      {
        prompts: scripted.prompts,
        docker: recording.docker,
        clipboard: workingClipboard,
        fetchFn: fetchNever,
      },
    )

    expect(exitCode).toBe(1)
    expect(scripted.errors).toEqual([
      `PORT "80a" is not a valid port — use a whole number between 1 and 65535, with no leading zero. Fix it in ${targetDir}/.env.`,
    ])
    expect(recording.runParams).toEqual([])
  })

  it("exits 1 when Docker daemon is not running", async () => {
    const targetDir = makeTempTargetDir("vault-cli-restart-")
    writeLocalEnv(targetDir)
    const scripted = createScriptedPrompts()

    const exitCode = await runRestart(
      { dir: targetDir },
      {
        prompts: scripted.prompts,
        docker: dockerDown,
        clipboard: workingClipboard,
        fetchFn: fetchNever,
      },
    )

    expect(exitCode).toBe(1)
    expect(scripted.errors).toEqual([notRunningGuidance()])
  })

  it("never pulls an image", async () => {
    const targetDir = makeTempTargetDir("vault-cli-restart-")
    writeLocalEnv(targetDir)
    const pullCalls: string[] = []
    const dockerPullSpy: DockerRunner = {
      ...dockerReady,
      pullImage: (image) => {
        pullCalls.push(image)
        return true
      },
    }
    const scripted = createScriptedPrompts()

    const exitCode = await runRestart(
      { dir: targetDir },
      {
        prompts: scripted.prompts,
        docker: dockerPullSpy,
        clipboard: workingClipboard,
        fetchFn: fetchOk,
      },
    )

    expect(exitCode).toBe(0)
    expect(pullCalls).toEqual([])
  })

  it("re-creates a local container with the vault path from .env", async () => {
    const targetDir = makeTempTargetDir("vault-cli-restart-")
    writeLocalEnv(targetDir)
    const dockerRunParams: Parameters<DockerRunner["dockerRun"]>[] = []
    const dockerSpy: DockerRunner = {
      ...dockerReady,
      dockerRun: (params) => {
        dockerRunParams.push([params])
        return true
      },
    }
    const scripted = createScriptedPrompts()

    const exitCode = await runRestart(
      { dir: targetDir },
      {
        prompts: scripted.prompts,
        docker: dockerSpy,
        clipboard: workingClipboard,
        fetchFn: fetchOk,
      },
    )

    expect(exitCode).toBe(0)
    expect(dockerRunParams).toEqual([
      [
        {
          mode: "local",
          instanceName: "vault-cortex",
          envFilePath: join(targetDir, ".env"),
          targetDir,
          publicUrl: "http://localhost:8000",
          port: 8000,
          bindAddress: "127.0.0.1",
          vaultPath: join(targetDir, "MyVault"),
        },
      ],
    ])
    expect(scripted.logs).toEqual([
      "Starting container...",
      "MCP address: http://localhost:8000/mcp",
      "Applied the current .env settings.",
      authTokenTexts(targetDir).notCopied,
    ])
    expect(scripted.outros).toEqual(["Restart complete."])
  })

  it("strips quoted values from .env before docker run", async () => {
    const targetDir = makeTempTargetDir("vault-cli-restart-")
    const vaultDir = makeVaultDir(targetDir, "My Vault")
    writeFileSync(
      join(targetDir, ".env"),
      `MCP_AUTH_TOKEN=abc123\nVAULT_PATH="${vaultDir}"\nPORT="9000"\nPUBLIC_URL=http://localhost:9000\n`,
    )
    const scripted = createScriptedPrompts()

    await runRestart(
      { dir: targetDir },
      {
        prompts: scripted.prompts,
        docker: dockerReady,
        clipboard: workingClipboard,
        fetchFn: fetchOk,
      },
    )

    expect(readFileSync(join(targetDir, ".env"), "utf8")).toBe(
      `MCP_AUTH_TOKEN=abc123\nVAULT_PATH=${vaultDir}\nPORT=9000\nPUBLIC_URL=http://localhost:9000\n`,
    )
  })

  it("leaves a .env with no quoted value unwritten", async () => {
    const targetDir = makeTempTargetDir("vault-cli-restart-")
    const vaultDir = makeVaultDir(targetDir)
    const envContent = `MCP_AUTH_TOKEN=abc123\nVAULT_PATH=${vaultDir}\nPUBLIC_URL=http://localhost:8000\n`
    writeFileSync(join(targetDir, ".env"), envContent)
    const replaceSpy = vi.spyOn(envFile, "replace")
    onTestFinished(() => {
      vi.restoreAllMocks()
    })
    const scripted = createScriptedPrompts()

    const exitCode = await runRestart(
      { dir: targetDir },
      {
        prompts: scripted.prompts,
        docker: dockerReady,
        clipboard: workingClipboard,
        fetchFn: fetchOk,
      },
    )

    expect(exitCode).toBe(0)
    expect(scripted.outros).toEqual(["Restart complete."])
    expect(replaceSpy).not.toHaveBeenCalled()
    expect(readFileSync(join(targetDir, ".env"), "utf8")).toBe(envContent)
  })

  it("leaves the running container alone when the .env cannot be rewritten", async () => {
    const targetDir = makeTempTargetDir("vault-cli-restart-")
    writeFileSync(
      join(targetDir, ".env"),
      `MCP_AUTH_TOKEN=abc123\nVAULT_PATH=${makeVaultDir(targetDir)}\nPUBLIC_URL=http://localhost:8000\nVAULT_NAME="My Vault"\n`,
    )
    vi.spyOn(envFile, "replace").mockImplementationOnce(() => {
      throw new Error("EACCES: permission denied")
    })
    onTestFinished(() => {
      vi.restoreAllMocks()
    })
    const removeCalls: string[] = []
    const dockerRecordingRemoval: DockerRunner = {
      ...dockerReady,
      stopAndRemoveContainer: (instanceName) => {
        removeCalls.push(instanceName)
        return true
      },
    }
    const scripted = createScriptedPrompts()

    const exitCode = await runRestart(
      { dir: targetDir },
      {
        prompts: scripted.prompts,
        docker: dockerRecordingRemoval,
        clipboard: workingClipboard,
        fetchFn: fetchOk,
      },
    )

    expect(exitCode).toBe(1)
    expect(scripted.errors).toEqual([
      `Could not take the quotes off the values in ${join(targetDir, ".env")}: EACCES: permission denied\n` +
        "Nothing was stopped or removed, so your current server, if any, is still running.\n" +
        "Fix what the error names (a folder you can't write to, a full disk), then start the server with:\n" +
        `  npx vault-cortex@latest restart --dir '${targetDir}'`,
    ])
    expect(removeCalls).toEqual([])
  })

  it("re-creates a remote container without a vault path", async () => {
    const targetDir = makeTempTargetDir("vault-cli-restart-")
    writeRemoteEnv(targetDir)
    const dockerRunParams: Parameters<DockerRunner["dockerRun"]>[] = []
    const dockerSpy: DockerRunner = {
      ...dockerReady,
      dockerRun: (params) => {
        dockerRunParams.push([params])
        return true
      },
    }
    const scripted = createScriptedPrompts()

    const exitCode = await runRestart(
      { dir: targetDir },
      {
        prompts: scripted.prompts,
        docker: dockerSpy,
        clipboard: workingClipboard,
        fetchFn: fetchOk,
      },
    )

    expect(exitCode).toBe(0)
    expect(dockerRunParams).toEqual([
      [
        {
          mode: "remote",
          instanceName: "vault-cortex",
          envFilePath: join(targetDir, ".env"),
          targetDir,
          publicUrl: "https://vault.example.com",
          port: 8000,
          bindAddress: "",
          vaultPath: undefined,
        },
      ],
    ])
  })

  it("prints the remote MCP address after a remote restart answers", async () => {
    const targetDir = makeTempTargetDir("vault-cli-restart-")
    writeRemoteEnv(targetDir)
    const scripted = createScriptedPrompts()

    const exitCode = await runRestart(
      { dir: targetDir },
      {
        prompts: scripted.prompts,
        docker: dockerReady,
        clipboard: workingClipboard,
        fetchFn: fetchOk,
      },
    )

    expect(exitCode).toBe(0)
    expect(scripted.logs).toEqual([
      "Starting container...",
      "MCP address: https://vault.example.com/mcp",
      "Applied the current .env settings.",
      authTokenTexts(targetDir).notCopied,
    ])
  })

  it("exits 0 with the sign-in steps and no 'Restart complete.' when the server waits in setup mode", async () => {
    const targetDir = makeTempTargetDir("vault-cli-restart-")
    writeRemoteEnv(targetDir)
    const scripted = createScriptedPrompts()
    const fetchSetupMode: typeof fetch = async () => Response.json({ ok: true, mode: "setup" })

    const exitCode = await runRestart(
      { dir: targetDir },
      {
        prompts: scripted.prompts,
        docker: dockerReady,
        clipboard: workingClipboard,
        fetchFn: fetchSetupMode,
      },
    )

    expect(exitCode).toBe(0)
    expect(scripted.warnings).toEqual([
      "The server is waiting at its Obsidian Sync sign-in page, so no vault tools\n" +
        "work yet.\n" +
        "Until it's signed in to Obsidian Sync, it shows a sign-in page instead of\n" +
        "syncing. Open the page:\n" +
        "  https://vault.example.com\n" +
        "It asks for the auth token (MCP_AUTH_TOKEN in .env) and your Obsidian password,\n" +
        "and the server restarts itself when you finish.\n" +
        "Or sign in from this terminal:\n" +
        `  npx vault-cortex@latest get-sync-token --dir '${targetDir}'`,
    ])
    expect(scripted.outros).toEqual(["Started — waiting for Obsidian Sync sign-in."])
    expect(scripted.logs).toEqual(["Starting container...", authTokenTexts(targetDir).notCopied])
    // The setup page answers on the public URL too, so a remote install in
    // setup mode still gets the public-URL check.
    expect(scripted.spinnerMessages).toEqual([
      "start: Waiting for the server to come up",
      "stop: Server is up — waiting at its Obsidian Sync sign-in page.",
      "start: Checking the public URL (https://vault.example.com/healthz)",
      "stop: Public URL responds — https://vault.example.com/healthz answered from this machine.",
    ])
  })

  it("exits 1 with no outro when the container keeps exiting", async () => {
    const targetDir = makeTempTargetDir("vault-cli-restart-")
    writeLocalEnv(targetDir)
    const scripted = createScriptedPrompts()
    const dockerRestarting: DockerRunner = {
      ...dockerReady,
      containerState: async () => ({
        running: true,
        restartCount: 2,
        startedAt: "T2",
        finishedAt: "F1",
      }),
      earlierRunLogLines: async () => ["Error: PUBLIC_URL is not reachable"],
    }

    const exitCode = await runOnFakeTimers(() => {
      return runRestart(
        { dir: targetDir },
        {
          prompts: scripted.prompts,
          docker: dockerRestarting,
          clipboard: workingClipboard,
          fetchFn: fetchNever,
        },
      )
    })

    expect(exitCode).toBe(1)
    expect(scripted.prints).toEqual(["Error: PUBLIC_URL is not reachable"])
    expect(scripted.outros).toEqual([])
  })

  it("probes the public URL after a confirmed remote start", async () => {
    const targetDir = makeTempTargetDir("vault-cli-restart-")
    writeRemoteEnv(targetDir)
    const fetchedUrls: string[] = []
    const fetchRecorder: typeof fetch = async (input) => {
      fetchedUrls.push(String(input))
      return new Response(null, { status: 200 })
    }
    const scripted = createScriptedPrompts()

    const exitCode = await runRestart(
      { dir: targetDir },
      {
        prompts: scripted.prompts,
        docker: dockerReady,
        clipboard: workingClipboard,
        fetchFn: fetchRecorder,
      },
    )

    expect(exitCode).toBe(0)
    // Order proves the probe ran after the container health poll.
    expect(fetchedUrls).toEqual([
      "http://127.0.0.1:8000/healthz",
      "https://vault.example.com/healthz",
    ])
    expect(scripted.spinnerMessages).toEqual([
      "start: Waiting for the server to come up",
      "stop: Server is up — health check passed.",
      "start: Checking the public URL (https://vault.example.com/healthz)",
      "stop: Public URL responds — https://vault.example.com/healthz answered from this machine.",
    ])
    expect(scripted.warnings).toEqual([])
  })

  it("keeps a successful remote restart at exit 0 when the public URL does not answer", async () => {
    const targetDir = makeTempTargetDir("vault-cli-restart-")
    writeRemoteEnv(targetDir)
    const fetchedUrls: string[] = []
    // Localhost (the container check) answers; the public URL is unreachable
    // — the state every remote deployment is in before HTTPS is set up.
    const fetchPublicUrlDown: typeof fetch = async (input) => {
      const url = String(input)
      fetchedUrls.push(url)
      if (url.includes("127.0.0.1")) return new Response(null, { status: 200 })
      throw new Error("ECONNREFUSED")
    }
    const scripted = createScriptedPrompts()

    const exitCode = await runRestart(
      { dir: targetDir },
      {
        prompts: scripted.prompts,
        docker: dockerReady,
        clipboard: workingClipboard,
        fetchFn: fetchPublicUrlDown,
      },
    )

    // Exit 0 with the probe provably fired — informational, never a gate.
    expect(exitCode).toBe(0)
    expect(fetchedUrls).toEqual([
      "http://127.0.0.1:8000/healthz",
      "https://vault.example.com/healthz",
    ])
    expect(scripted.spinnerMessages).toEqual([
      "start: Waiting for the server to come up",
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
  })

  it("exits 1 when docker run fails", async () => {
    const targetDir = makeTempTargetDir("vault-cli-restart-")
    writeLocalEnv(targetDir)
    const dockerRunFails: DockerRunner = {
      ...dockerReady,
      dockerRun: () => false,
    }
    const scripted = createScriptedPrompts()

    const exitCode = await runRestart(
      { dir: targetDir },
      {
        prompts: scripted.prompts,
        docker: dockerRunFails,
        clipboard: workingClipboard,
        fetchFn: fetchNever,
      },
    )

    expect(exitCode).toBe(1)
    expect(scripted.errors).toEqual([
      "docker run failed — see output above.\n" +
        "If it says the port is in use or already allocated, choose another with:\n" +
        `  npx vault-cortex@latest configure --dir '${targetDir}'`,
    ])
  })

  it("exits 1 without starting when an existing container cannot be removed", async () => {
    const targetDir = makeTempTargetDir("vault-cli-restart-")
    writeLocalEnv(targetDir)
    const runCalls: string[] = []
    const dockerRemoveFails: DockerRunner = {
      ...dockerReady,
      stopAndRemoveContainer: () => false,
      dockerRun: () => {
        runCalls.push("called")
        return true
      },
    }
    const scripted = createScriptedPrompts()

    const exitCode = await runRestart(
      { dir: targetDir },
      {
        prompts: scripted.prompts,
        docker: dockerRemoveFails,
        clipboard: workingClipboard,
        fetchFn: fetchNever,
      },
    )

    expect(exitCode).toBe(1)
    expect(runCalls).toEqual([])
    expect(scripted.errors).toEqual([
      "Could not remove the container — check: docker rm -f vault-cortex",
    ])
  })

  it("proceeds past a failed removal probe when no container exists", async () => {
    // Engines < 23 exit non-zero from `docker rm -f` on a missing container —
    // a first-start restart must not treat that as a removal failure.
    const targetDir = makeTempTargetDir("vault-cli-restart-")
    writeLocalEnv(targetDir)
    const removeCalls: string[] = []
    const dockerFirstStart: DockerRunner = {
      ...dockerReady,
      lookUpInstallContainer: () => ({ kind: "none" }),
      stopAndRemoveContainer: () => {
        removeCalls.push("called")
        return false
      },
    }
    const scripted = createScriptedPrompts()

    const exitCode = await runRestart(
      { dir: targetDir },
      {
        prompts: scripted.prompts,
        docker: dockerFirstStart,
        clipboard: workingClipboard,
        fetchFn: fetchOk,
      },
    )

    expect(exitCode).toBe(0)
    expect(removeCalls).toEqual([])
    expect(scripted.errors).toEqual([])
  })

  it("reports failure when the health check times out", async () => {
    const targetDir = makeTempTargetDir("vault-cli-restart-")
    writeLocalEnv(targetDir)
    const scripted = createScriptedPrompts()

    const exitCode = await runOnFakeTimers(() => {
      return runRestart(
        { dir: targetDir },
        {
          prompts: scripted.prompts,
          docker: dockerReady,
          clipboard: workingClipboard,
          fetchFn: fetchNever,
        },
      )
    })

    expect(exitCode).toBe(1)
    expect(scripted.spinnerMessages).toEqual([
      "start: Waiting for the server to come up",
      "stop: Server did not respond within 2 minutes — check: docker logs vault-cortex",
    ])
  })

  it("uses the PORT from .env for health polling", async () => {
    const targetDir = makeTempTargetDir("vault-cli-restart-")
    const vaultDir = makeVaultDir(targetDir)
    writeFileSync(
      join(targetDir, ".env"),
      `MCP_AUTH_TOKEN=abc123\nVAULT_PATH=${vaultDir}\nPORT=9000\nPUBLIC_URL=http://localhost:9000\n`,
    )
    const fetchedUrls: string[] = []
    const fetchRecorder: typeof fetch = async (url) => {
      fetchedUrls.push(String(url))
      return new Response(null, { status: 200 })
    }
    const scripted = createScriptedPrompts()

    const exitCode = await runRestart(
      { dir: targetDir },
      {
        prompts: scripted.prompts,
        docker: dockerReady,
        clipboard: workingClipboard,
        fetchFn: fetchRecorder,
      },
    )

    expect(exitCode).toBe(0)
    expect(fetchedUrls).toEqual(["http://127.0.0.1:9000/healthz"])
  })

  it("publishes on the BIND_ADDRESS from .env and polls health there", async () => {
    const targetDir = makeTempTargetDir("vault-cli-restart-")
    const vaultDir = makeVaultDir(targetDir)
    writeFileSync(
      join(targetDir, ".env"),
      `MCP_AUTH_TOKEN=abc123\nVAULT_PATH=${vaultDir}\nBIND_ADDRESS=192.168.1.20\nPUBLIC_URL=https://vault.home.example\n`,
    )
    const recording = createRecordingDocker()
    const fetchedUrls: string[] = []
    const fetchRecorder: typeof fetch = async (url) => {
      fetchedUrls.push(String(url))
      return new Response(null, { status: 200 })
    }
    const scripted = createScriptedPrompts()

    const exitCode = await runRestart(
      { dir: targetDir },
      {
        prompts: scripted.prompts,
        docker: recording.docker,
        clipboard: workingClipboard,
        fetchFn: fetchRecorder,
      },
    )

    expect(exitCode).toBe(0)
    expect(recording.runParams).toEqual([
      {
        mode: "local",
        instanceName: "vault-cortex",
        envFilePath: join(targetDir, ".env"),
        targetDir,
        publicUrl: "https://vault.home.example",
        port: 8000,
        bindAddress: "192.168.1.20",
        vaultPath: vaultDir,
      },
    ])
    expect(fetchedUrls).toEqual(["http://192.168.1.20:8000/healthz"])
  })

  it("exits 1 when .env's BIND_ADDRESS is not an address", async () => {
    const targetDir = makeTempTargetDir("vault-cli-restart-")
    const vaultDir = makeVaultDir(targetDir)
    writeFileSync(
      join(targetDir, ".env"),
      `MCP_AUTH_TOKEN=abc123\nVAULT_PATH=${vaultDir}\nBIND_ADDRESS=localhost\nPUBLIC_URL=http://localhost:8000\n`,
    )
    const scripted = createScriptedPrompts()
    const recording = createRecordingDocker()

    const exitCode = await runRestart(
      { dir: targetDir },
      {
        prompts: scripted.prompts,
        docker: recording.docker,
        clipboard: workingClipboard,
        fetchFn: fetchNever,
      },
    )

    expect(exitCode).toBe(1)
    expect(scripted.errors).toEqual([
      `BIND_ADDRESS "localhost" is not an address Docker can publish on — use an IPv4 address such as 127.0.0.1 or 0.0.0.0, or an IPv6 address in brackets such as [::1]. Fix it in ${targetDir}/.env.`,
    ])
    expect(recording.runParams).toEqual([])
  })

  it.each([
    {
      label: "no http(s) scheme",
      publicUrl: "localhost:8000",
      message:
        "PUBLIC_URL must be a full http:// or https:// URL (e.g. https://vault.example.com).",
    },
    {
      label: "plain http to another machine",
      publicUrl: "http://192.168.1.20:8000",
      message:
        "PUBLIC_URL must be https, or http://localhost with your port (e.g. http://localhost:8000), because MCP clients refuse to sign in over http at any other address. To connect from other computers without https, set PUBLIC_URL to that localhost address, point clients at the server's own address and send MCP_AUTH_TOKEN as a bearer token.",
    },
    {
      label: "credentials",
      publicUrl: "http://user:secret@localhost:8000",
      message: "PUBLIC_URL must not contain credentials (user:password@).",
    },
    {
      label: "a query string",
      publicUrl: "http://localhost:8000/?tab=2",
      message: "PUBLIC_URL must be a bare origin — no query string (?...) or fragment (#...).",
    },
    {
      label: "the /mcp path",
      publicUrl: "http://localhost:8000/mcp",
      message:
        "Leave /mcp off PUBLIC_URL — it's the base URL and the server adds /mcp itself (e.g. https://vault.example.com).",
    },
    {
      label: "a path prefix",
      publicUrl: "http://localhost:8000/vault/",
      message:
        "PUBLIC_URL must be a bare origin — no path (e.g. https://vault.example.com, not https://vault.example.com/vault/).",
    },
  ])(
    "exits 1 before running Docker when .env's PUBLIC_URL has $label",
    async ({ publicUrl, message }) => {
      const targetDir = makeTempTargetDir("vault-cli-restart-")
      const vaultDir = makeVaultDir(targetDir)
      writeFileSync(
        join(targetDir, ".env"),
        `MCP_AUTH_TOKEN=abc123\nVAULT_PATH=${vaultDir}\nPUBLIC_URL=${publicUrl}\n`,
      )
      const scripted = createScriptedPrompts()
      const recording = createRecordingDocker()

      const exitCode = await runRestart(
        { dir: targetDir },
        {
          prompts: scripted.prompts,
          docker: recording.docker,
          clipboard: workingClipboard,
          fetchFn: fetchNever,
        },
      )

      expect(exitCode).toBe(1)
      expect(scripted.errors).toEqual([`${message} Fix it in ${targetDir}/.env.`])
      expect(recording.runParams).toEqual([])
    },
  )

  it.each([
    { label: "the local default", bindAddress: "127.0.0.1", publicUrl: "http://localhost:8000" },
    {
      label: "an https address",
      bindAddress: "192.168.1.20",
      publicUrl: "https://vault.home.example",
    },
  ])("starts with $label as PUBLIC_URL", async ({ bindAddress, publicUrl }) => {
    const targetDir = makeTempTargetDir("vault-cli-restart-")
    const vaultDir = makeVaultDir(targetDir)
    writeFileSync(
      join(targetDir, ".env"),
      `MCP_AUTH_TOKEN=abc123\nVAULT_PATH=${vaultDir}\nBIND_ADDRESS=${bindAddress}\nPUBLIC_URL=${publicUrl}\n`,
    )
    const scripted = createScriptedPrompts()
    const recording = createRecordingDocker()

    const exitCode = await runRestart(
      { dir: targetDir },
      {
        prompts: scripted.prompts,
        docker: recording.docker,
        clipboard: workingClipboard,
        fetchFn: fetchOk,
      },
    )

    expect(exitCode).toBe(0)
    expect(scripted.errors).toEqual([])
    expect(recording.runParams.map((runParams) => runParams.bindAddress)).toEqual([bindAddress])
  })

  it("warns and still starts when a network BIND_ADDRESS leaves a localhost PUBLIC_URL unreachable", async () => {
    const targetDir = makeTempTargetDir("vault-cli-restart-")
    const vaultDir = makeVaultDir(targetDir)
    writeFileSync(
      join(targetDir, ".env"),
      `MCP_AUTH_TOKEN=abc123\nVAULT_PATH=${vaultDir}\nBIND_ADDRESS=192.168.1.20\nPUBLIC_URL=http://localhost:8000\n`,
    )
    const recording = createRecordingDocker()
    const scripted = createScriptedPrompts()

    const exitCode = await runRestart(
      { dir: targetDir },
      {
        prompts: scripted.prompts,
        docker: recording.docker,
        clipboard: workingClipboard,
        fetchFn: fetchOk,
      },
    )

    expect(exitCode).toBe(0)
    expect(recording.runParams.map((runParams) => runParams.bindAddress)).toEqual(["192.168.1.20"])
    expect(scripted.warnings).toEqual([
      "BIND_ADDRESS publishes the port on 192.168.1.20 only, so this computer can't reach the server at PUBLIC_URL (http://localhost:8000), the only address where OAuth sign-in works. " +
        "Connect every client to http://192.168.1.20:8000/mcp with MCP_AUTH_TOKEN as a bearer token. " +
        `Or, to sign in with OAuth on this computer, set BIND_ADDRESS=0.0.0.0 in ${targetDir}/.env, which publishes the port on every address.`,
    ])
  })

  it("does not warn about an https PUBLIC_URL beside a network BIND_ADDRESS", async () => {
    const targetDir = makeTempTargetDir("vault-cli-restart-")
    const vaultDir = makeVaultDir(targetDir)
    writeFileSync(
      join(targetDir, ".env"),
      `MCP_AUTH_TOKEN=abc123\nVAULT_PATH=${vaultDir}\nBIND_ADDRESS=192.168.1.20\nPUBLIC_URL=https://vault.home.example\n`,
    )
    const recording = createRecordingDocker()
    const scripted = createScriptedPrompts()

    const exitCode = await runRestart(
      { dir: targetDir },
      {
        prompts: scripted.prompts,
        docker: recording.docker,
        clipboard: workingClipboard,
        fetchFn: fetchOk,
      },
    )

    expect(exitCode).toBe(0)
    expect(recording.runParams.map((runParams) => runParams.bindAddress)).toEqual(["192.168.1.20"])
    expect(scripted.warnings).toEqual([])
  })
})

describe("commands on an install with a custom INSTANCE_NAME", () => {
  const writeNamedLocalEnv = (targetDir: string): void => {
    writeFileSync(
      join(targetDir, ".env"),
      `MCP_AUTH_TOKEN=abc123\nVAULT_PATH=${makeVaultDir(targetDir, "WorkVault")}\nPORT=8001\nPUBLIC_URL=http://localhost:8001\nINSTANCE_NAME=work\n`,
    )
  }

  it("down removes only the instance's own container", async () => {
    const targetDir = makeTempTargetDir("vault-cli-named-")
    writeNamedLocalEnv(targetDir)
    const recording = createRecordingDocker()
    const scripted = createScriptedPrompts()

    const exitCode = await runDown(
      { dir: targetDir },
      { prompts: scripted.prompts, docker: recording.docker },
    )

    expect(exitCode).toBe(0)
    expect(recording.calls).toEqual(["inspect:work", "rm:work"])
  })

  it("down names the instance when its container is absent", async () => {
    const targetDir = makeTempTargetDir("vault-cli-named-")
    writeNamedLocalEnv(targetDir)
    const scripted = createScriptedPrompts()

    const dockerNoContainer: DockerRunner = {
      ...dockerReady,
      lookUpInstallContainer: () => ({ kind: "none" }),
    }

    const exitCode = await runDown(
      { dir: targetDir },
      { prompts: scripted.prompts, docker: dockerNoContainer },
    )

    expect(exitCode).toBe(0)
    expect(scripted.logs).toEqual(["No work container found — nothing to stop."])
  })

  it("down names the instance in the remove hint when removal fails", async () => {
    const targetDir = makeTempTargetDir("vault-cli-named-")
    writeNamedLocalEnv(targetDir)
    const scripted = createScriptedPrompts()

    const exitCode = await runDown(
      { dir: targetDir },
      {
        prompts: scripted.prompts,
        docker: { ...dockerReady, stopAndRemoveContainer: () => false },
      },
    )

    expect(exitCode).toBe(1)
    expect(scripted.errors).toEqual(["Could not remove the container — check: docker rm -f work"])
  })

  it("logs streams the instance's own container", async () => {
    const targetDir = makeTempTargetDir("vault-cli-named-")
    writeNamedLocalEnv(targetDir)
    const recording = createRecordingDocker()
    const scripted = createScriptedPrompts()

    const exitCode = await runLogs(
      { dir: targetDir },
      { prompts: scripted.prompts, docker: recording.docker },
    )

    expect(exitCode).toBe(0)
    expect(recording.calls).toEqual(["inspect:work", "logs:work"])
    expect(recording.logsParams).toEqual([
      { instanceName: "work", follow: false, since: undefined },
    ])
  })

  it("logs names the instance and its start command when its container is absent", async () => {
    const targetDir = makeTempTargetDir("vault-cli-named-")
    writeNamedLocalEnv(targetDir)
    const scripted = createScriptedPrompts()

    const exitCode = await runLogs(
      { dir: targetDir },
      {
        prompts: scripted.prompts,
        docker: { ...dockerReady, lookUpInstallContainer: () => ({ kind: "none" }) },
      },
    )

    expect(exitCode).toBe(1)
    expect(scripted.errors).toEqual([
      `No work container — start it with: npx vault-cortex@latest start --dir '${targetDir}'`,
    ])
  })

  it("restart names the instance in the remove hint when removal fails", async () => {
    const targetDir = makeTempTargetDir("vault-cli-named-")
    writeNamedLocalEnv(targetDir)
    const dockerRun = vi.fn(() => true)
    const scripted = createScriptedPrompts()

    const exitCode = await runRestart(
      { dir: targetDir },
      {
        prompts: scripted.prompts,
        docker: { ...dockerReady, stopAndRemoveContainer: () => false, dockerRun },
        clipboard: workingClipboard,
        fetchFn: fetchNever,
      },
    )

    expect(exitCode).toBe(1)
    expect(scripted.errors).toEqual(["Could not remove the container — check: docker rm -f work"])
    expect(dockerRun).not.toHaveBeenCalled()
  })

  it.each([
    { label: "start", run: runStart },
    { label: "restart", run: runRestart },
  ])("$label re-creates the instance's own container", async ({ run }) => {
    const targetDir = makeTempTargetDir("vault-cli-named-")
    writeNamedLocalEnv(targetDir)
    const recording = createRecordingDocker()
    const scripted = createScriptedPrompts()

    const exitCode = await run(
      { dir: targetDir },
      {
        prompts: scripted.prompts,
        ...terminalWithClipboard,
        docker: recording.docker,
        fetchFn: fetchOk,
      },
    )

    expect(exitCode).toBe(0)
    expect(recording.calls).toEqual(["inspect:work", "rm:work", "run:work"])
    expect(recording.runParams).toEqual([
      {
        mode: "local",
        instanceName: "work",
        envFilePath: join(targetDir, ".env"),
        targetDir,
        publicUrl: "http://localhost:8001",
        port: 8001,
        bindAddress: "127.0.0.1",
        vaultPath: join(targetDir, "WorkVault"),
      },
    ])
  })

  it("restart names the instance in the logs hint when the health check times out", async () => {
    const targetDir = makeTempTargetDir("vault-cli-named-")
    writeNamedLocalEnv(targetDir)
    const scripted = createScriptedPrompts()

    const exitCode = await runOnFakeTimers(() => {
      return runRestart(
        { dir: targetDir },
        {
          prompts: scripted.prompts,
          docker: dockerReady,
          clipboard: workingClipboard,
          fetchFn: fetchNever,
        },
      )
    })

    expect(exitCode).toBe(1)
    expect(scripted.spinnerMessages).toEqual([
      "start: Waiting for the server to come up",
      "stop: Server did not respond within 2 minutes — check: docker logs work",
    ])
  })

  it.each([
    { label: "down", run: runDown },
    { label: "logs", run: runLogs },
    { label: "start", run: runStart },
  ])("$label stops on an invalid INSTANCE_NAME before any docker call", async ({ run }) => {
    const targetDir = makeTempTargetDir("vault-cli-named-")
    const vaultDir = makeVaultDir(targetDir)
    writeFileSync(
      join(targetDir, ".env"),
      `MCP_AUTH_TOKEN=abc123\nVAULT_PATH=${vaultDir}\nPUBLIC_URL=http://localhost:8000\nINSTANCE_NAME=Work Vault\n`,
    )
    const recording = createRecordingDocker()
    const scripted = createScriptedPrompts()

    const exitCode = await run(
      { dir: targetDir },
      {
        prompts: scripted.prompts,
        ...terminalWithoutClipboard,
        docker: recording.docker,
        fetchFn: fetchOk,
      },
    )

    expect(exitCode).toBe(1)
    expect(recording.calls).toEqual([])
    expect(scripted.errors).toEqual([
      `INSTANCE_NAME "Work Vault" is not a valid instance name — use at least two lowercase letters, digits, hyphens or underscores, starting with a letter or digit. Fix it in ${targetDir}/.env.`,
    ])
  })
})

describe("a container under the install's name that runs another image", () => {
  const createForeignContainerDocker = (): { docker: DockerRunner; calls: string[] } => {
    const recording = createRecordingDocker()
    const docker: DockerRunner = {
      ...recording.docker,
      lookUpInstallContainer: (instanceName) => {
        recording.calls.push(`inspect:${instanceName}`)
        return {
          kind: "found",
          container: cliContainer(instanceName, { id: "db", image: "postgres:16" }),
        }
      },
    }
    return { docker, calls: recording.calls }
  }

  it("down leaves it in place and exits 1", async () => {
    const targetDir = makeTempTargetDir("vault-cli-foreign-")
    writeLocalEnv(targetDir)
    const foreign = createForeignContainerDocker()
    const scripted = createScriptedPrompts()

    const exitCode = await runDown(
      { dir: targetDir },
      { prompts: scripted.prompts, docker: foreign.docker },
    )

    expect(exitCode).toBe(1)
    expect(foreign.calls).toEqual(["inspect:vault-cortex"])
    expect(scripted.errors).toEqual([
      `A container named "vault-cortex" runs postgres:16, not Vault Cortex, so this command leaves it alone.\n` +
        `To keep this install's data, rename that container: docker rename vault-cortex <new-name>\n` +
        `Or change INSTANCE_NAME in ${targetDir}/.env: the install then starts on new, empty volumes.`,
    ])
  })

  it("logs refuses to stream it", async () => {
    const targetDir = makeTempTargetDir("vault-cli-foreign-")
    writeLocalEnv(targetDir)
    const foreign = createForeignContainerDocker()
    const scripted = createScriptedPrompts()

    const exitCode = await runLogs(
      { dir: targetDir },
      { prompts: scripted.prompts, docker: foreign.docker },
    )

    expect(exitCode).toBe(1)
    expect(foreign.calls).toEqual(["inspect:vault-cortex"])
    expect(scripted.errors).toEqual([
      `A container named "vault-cortex" runs postgres:16, not Vault Cortex, so this command leaves it alone.\n` +
        `To keep this install's data, rename that container: docker rename vault-cortex <new-name>\n` +
        `Or change INSTANCE_NAME in ${targetDir}/.env: the install then starts on new, empty volumes.`,
    ])
  })

  it("restart leaves it in place and starts nothing", async () => {
    const targetDir = makeTempTargetDir("vault-cli-foreign-")
    writeLocalEnv(targetDir)
    const foreign = createForeignContainerDocker()
    const scripted = createScriptedPrompts()

    const exitCode = await runRestart(
      { dir: targetDir },
      {
        prompts: scripted.prompts,
        docker: foreign.docker,
        clipboard: workingClipboard,
        fetchFn: fetchNever,
      },
    )

    expect(exitCode).toBe(1)
    expect(foreign.calls).toEqual(["inspect:vault-cortex"])
    expect(scripted.errors).toEqual([
      `A container named "vault-cortex" runs postgres:16, not Vault Cortex, so this command leaves it alone.\n` +
        `To keep this install's data, rename that container: docker rename vault-cortex <new-name>\n` +
        `Or change INSTANCE_NAME in ${targetDir}/.env: the install then starts on new, empty volumes.`,
    ])
  })
})

describe("commands on a local install whose VAULT_PATH names no folder", () => {
  const writeEnvWithVaultLine = (targetDir: string, vaultLine: string): void => {
    writeFileSync(
      join(targetDir, ".env"),
      `MCP_AUTH_TOKEN=abc123\n${vaultLine}\nPUBLIC_URL=http://localhost:8000\n`,
    )
  }

  it("start exits 1 before touching the running container when the vault folder is missing", async () => {
    const targetDir = makeTempTargetDir("vault-cli-vault-")
    const missingVaultDir = join(targetDir, "moved-away")
    writeEnvWithVaultLine(targetDir, `VAULT_PATH=${missingVaultDir}`)
    const recording = createRecordingDocker()
    const scripted = createScriptedPrompts()

    const exitCode = await runStart(
      { dir: targetDir },
      {
        prompts: scripted.prompts,
        ...terminalWithoutClipboard,
        docker: recording.docker,
        fetchFn: fetchOk,
      },
    )

    expect(exitCode).toBe(1)
    expect(scripted.errors).toEqual([
      `VAULT_PATH can't be used: Path does not exist: ${missingVaultDir}. Fix it in ${targetDir}/.env.`,
    ])
    expect(recording.calls).toEqual([])
  })

  it("restart exits 1 when VAULT_PATH names a file", async () => {
    const targetDir = makeTempTargetDir("vault-cli-vault-")
    const notePath = join(targetDir, "note.md")
    writeFileSync(notePath, "# hi")
    writeEnvWithVaultLine(targetDir, `VAULT_PATH=${notePath}`)
    const recording = createRecordingDocker()
    const scripted = createScriptedPrompts()

    const exitCode = await runRestart(
      { dir: targetDir },
      {
        prompts: scripted.prompts,
        docker: recording.docker,
        clipboard: workingClipboard,
        fetchFn: fetchOk,
      },
    )

    expect(exitCode).toBe(1)
    expect(scripted.errors).toEqual([
      `VAULT_PATH can't be used: Path is not a directory: ${notePath}. Fix it in ${targetDir}/.env.`,
    ])
    expect(recording.calls).toEqual([])
  })

  it("logs still streams when the vault folder is missing", async () => {
    const targetDir = makeTempTargetDir("vault-cli-vault-")
    writeEnvWithVaultLine(targetDir, `VAULT_PATH=${join(targetDir, "moved-away")}`)
    const recording = createRecordingDocker()
    const scripted = createScriptedPrompts()

    const exitCode = await runLogs(
      { dir: targetDir },
      { prompts: scripted.prompts, docker: recording.docker },
    )

    expect(exitCode).toBe(0)
    expect(recording.calls).toEqual(["inspect:vault-cortex", "logs:vault-cortex"])
  })

  it("down still removes the container when the vault folder is missing", async () => {
    const targetDir = makeTempTargetDir("vault-cli-vault-")
    writeEnvWithVaultLine(targetDir, `VAULT_PATH=${join(targetDir, "moved-away")}`)
    const recording = createRecordingDocker()
    const scripted = createScriptedPrompts()

    const exitCode = await runDown(
      { dir: targetDir },
      { prompts: scripted.prompts, docker: recording.docker },
    )

    expect(exitCode).toBe(0)
    expect(recording.calls).toEqual(["inspect:vault-cortex", "rm:vault-cortex"])
  })
})

describe("the vault folder a local start mounts", () => {
  const startAndReadMountedVault = async (
    targetDir: string,
    vaultLine: string,
  ): Promise<{ mountedVaultPaths: Array<string | undefined>; warnings: string[] }> => {
    writeFileSync(
      join(targetDir, ".env"),
      `MCP_AUTH_TOKEN=abc123\n${vaultLine}\nPUBLIC_URL=http://localhost:8000\n`,
    )
    const recording = createRecordingDocker()
    const scripted = createScriptedPrompts()

    const exitCode = await runStart(
      { dir: targetDir },
      {
        prompts: scripted.prompts,
        ...terminalWithClipboard,
        docker: recording.docker,
        fetchFn: fetchOk,
      },
    )

    expect(exitCode).toBe(0)
    return {
      mountedVaultPaths: recording.runParams.map(mountedVaultPath),
      warnings: scripted.warnings,
    }
  }

  // Glob characters are refused at init, but the container never sees the
  // host path, so a .env that names such a folder still starts.
  it("mounts a folder whose name holds a glob character", async () => {
    const targetDir = makeTempTargetDir("vault-cli-vault-")
    const vaultDir = makeVaultDir(targetDir, "Notes [old]")

    const started = await startAndReadMountedVault(targetDir, `VAULT_PATH=${vaultDir}`)

    expect(started.mountedVaultPaths).toEqual([vaultDir])
  })

  it("mounts a folder without .obsidian and warns about nothing", async () => {
    const targetDir = makeTempTargetDir("vault-cli-vault-")
    const vaultDir = makeVaultDir(targetDir, "Plain Markdown")

    const started = await startAndReadMountedVault(targetDir, `VAULT_PATH=${vaultDir}`)

    expect(started).toEqual({ mountedVaultPaths: [vaultDir], warnings: [] })
  })

  it("mounts the trimmed folder when a quoted VAULT_PATH ends with a space", async () => {
    const targetDir = makeTempTargetDir("vault-cli-vault-")
    const vaultDir = makeVaultDir(targetDir)

    const started = await startAndReadMountedVault(targetDir, `VAULT_PATH="${vaultDir} "`)

    expect(started.mountedVaultPaths).toEqual([vaultDir])
  })

  it("resolves a relative VAULT_PATH against the working folder, not the install folder", async () => {
    const targetDir = makeTempTargetDir("vault-cli-vault-")
    makeVaultDir(targetDir, "notes")
    const workingDir = makeTempTargetDir("vault-cli-cwd-")
    const workingVaultDir = makeVaultDir(workingDir, "notes")
    vi.spyOn(process, "cwd").mockReturnValue(workingDir)
    onTestFinished(() => {
      vi.restoreAllMocks()
    })

    const started = await startAndReadMountedVault(targetDir, "VAULT_PATH=./notes")

    expect(started.mountedVaultPaths).toEqual([workingVaultDir])
  })

  it("mounts the absolute folder a VAULT_PATH starting with ~/ names", async () => {
    const targetDir = makeTempTargetDir("vault-cli-vault-")
    const homeDir = makeTempTargetDir("vault-cli-home-")
    const vaultDir = makeVaultDir(homeDir, "Notes")
    vi.stubEnv("HOME", homeDir)
    onTestFinished(() => {
      vi.unstubAllEnvs()
    })

    const started = await startAndReadMountedVault(targetDir, "VAULT_PATH=~/Notes")

    expect(started.mountedVaultPaths).toEqual([vaultDir])
  })
})

const LOCAL_GUIDE = "https://github.com/aliasunder/vault-cortex/blob/main/deploy/local/README.md"

describe("start and restart on an install the CLI does not run", () => {
  it.each([
    { command: "start", run: runStart },
    { command: "restart", run: runRestart },
  ])(
    "$command refuses a Compose container under the install's name, touching nothing",
    async ({ run }) => {
      const targetDir = makeTempTargetDir("vault-cli-compose-")
      writeLocalEnv(targetDir)
      // A start takes the quotes off, so they prove it never reached the file.
      appendFileSync(join(targetDir, ".env"), 'VAULT_NAME="My Vault"\n')
      const envBefore = readFileSync(join(targetDir, ".env"), "utf8")
      const { docker, calls } = createRecordingDockerHolding({
        container: { installFolder: { managedBy: "compose", path: targetDir } },
      })
      const scripted = createScriptedPrompts()

      const exitCode = await run(
        { dir: targetDir },
        { prompts: scripted.prompts, ...terminalWithoutClipboard, docker, fetchFn: fetchNever },
      )

      expect(exitCode).toBe(1)
      expect(scripted.errors).toEqual([
        `Docker Compose runs this install from ${targetDir}, so the CLI leaves the server to Compose. Run these with the Compose files and options you started it with:\n` +
          "  docker compose up -d   start the server, or apply a changed .env\n" +
          "  docker compose pull    run this first to upgrade\n" +
          "  docker compose logs    show the server's logs\n" +
          "  docker compose down    stop the server\n" +
          `Setup guide: ${LOCAL_GUIDE}#updating\n` +
          "To have the CLI run it instead: https://github.com/aliasunder/vault-cortex/blob/main/cli/README.md#compose-installs",
      ])
      expect(calls).toEqual(["inspect:vault-cortex"])
      expect(readFileSync(join(targetDir, ".env"), "utf8")).toBe(envBefore)
    },
  )

  it("restart refuses when only labels tie a Compose project to the folder", async () => {
    const targetDir = makeTempTargetDir("vault-cli-compose-")
    writeLocalEnv(targetDir)
    const { docker, calls } = createRecordingDockerHolding({
      container: undefined,
      composeLookup: "found",
    })
    const scripted = createScriptedPrompts()

    const exitCode = await runRestart(
      { dir: targetDir },
      { prompts: scripted.prompts, docker, clipboard: workingClipboard, fetchFn: fetchNever },
    )

    expect(exitCode).toBe(1)
    expect(scripted.errors).toEqual([
      `A Docker Compose project, which may be stopped, uses ${targetDir} or its .env, so the CLI leaves the server to Compose. Run these with the Compose files and options you started it with:\n` +
        "  docker compose up -d   start the server, or apply a changed .env\n" +
        "  docker compose pull    run this first to upgrade\n" +
        "  docker compose logs    show the server's logs\n" +
        "  docker compose down    stop the server\n" +
        `Setup guide: ${LOCAL_GUIDE}#updating\n` +
        "To have the CLI run it instead: https://github.com/aliasunder/vault-cortex/blob/main/cli/README.md#compose-installs",
    ])
    expect(calls).toEqual(["inspect:vault-cortex"])
  })

  it("start warns beside a Compose file before it runs a container, then goes ahead", async () => {
    const targetDir = makeTempTargetDir("vault-cli-compose-")
    writeLocalEnv(targetDir)
    writeFileSync(join(targetDir, "compose.yaml"), "services: {}\n")
    const { docker, calls } = createRecordingDockerHolding({ container: undefined })
    const scripted = createScriptedPrompts()
    const warningsAtRun: string[][] = []

    const exitCode = await runStart(
      { dir: targetDir },
      {
        prompts: scripted.prompts,
        ...terminalWithClipboard,
        docker: {
          ...docker,
          dockerRun: (params) => {
            warningsAtRun.push([...scripted.warnings])
            return docker.dockerRun(params)
          },
        },
        fetchFn: fetchOk,
      },
    )

    expect(exitCode).toBe(0)
    expect(warningsAtRun).toEqual([
      [
        `${targetDir} holds a Docker Compose file. Starting here makes the CLI run this install, and docker compose up then fails on the container's name or its port.\n` +
          "To go back to Compose, stop the CLI's container first:\n" +
          `  npx vault-cortex@latest down --dir '${targetDir}'`,
      ],
    ])
    expect(calls).toEqual(["inspect:vault-cortex", "run:vault-cortex"])
  })

  it("restart refuses a container on other storage, touching nothing", async () => {
    const targetDir = makeTempTargetDir("vault-cli-storage-")
    writeLocalEnv(targetDir)
    const { docker, calls } = createRecordingDockerHolding({
      container: { mounts: [{ type: "volume", name: "vault-cortex", destination: "/persist" }] },
    })
    const scripted = createScriptedPrompts()

    const exitCode = await runRestart(
      { dir: targetDir },
      { prompts: scripted.prompts, docker, clipboard: workingClipboard, fetchFn: fetchNever },
    )

    expect(exitCode).toBe(1)
    expect(scripted.errors).toEqual([
      'The container named "vault-cortex" keeps its data somewhere other than the volumes the CLI uses. Re-creating it on those volumes would start the server without that data. The server was not changed.\n' +
        `To start or restart it as it is, use docker start or docker restart. To change a setting or a member, edit ${targetDir}/.env yourself; to apply that or a new image, remove the container and create it again with the command you first used.\n` +
        `Setup guide: ${LOCAL_GUIDE}`,
    ])
    expect(calls).toEqual(["inspect:vault-cortex"])
  })

  it.each([
    { command: "start", run: runStart },
    { command: "restart", run: runRestart },
  ])("$command refuses an answer about the container it can't read", async ({ run }) => {
    const targetDir = makeTempTargetDir("vault-cli-unread-")
    writeLocalEnv(targetDir)
    const recording = createRecordingDocker()
    const scripted = createScriptedPrompts()

    const exitCode = await run(
      { dir: targetDir },
      {
        prompts: scripted.prompts,
        ...terminalWithoutClipboard,
        docker: { ...recording.docker, lookUpInstallContainer: () => ({ kind: "unknown" }) },
        fetchFn: fetchNever,
      },
    )

    expect(exitCode).toBe(1)
    expect(scripted.errors).toEqual([
      "Docker did not say which tool runs this install, so the server was not changed. Check that Docker is working, then run the command again.",
    ])
    expect(recording.calls).toEqual([])
  })
})

describe("down and logs on an install the CLI does not run", () => {
  it("down removes the checked container by its ID, not its name", async () => {
    const targetDir = makeTempTargetDir("vault-cli-down-")
    writeLocalEnv(targetDir)
    const { docker, calls } = createRecordingDockerHolding({ container: { id: "3f9c2b" } })
    const scripted = createScriptedPrompts()

    const exitCode = await runDown({ dir: targetDir }, { prompts: scripted.prompts, docker })

    expect(exitCode).toBe(0)
    expect(calls).toEqual(["inspect:vault-cortex", "rm:3f9c2b"])
    expect(scripted.outros).toEqual([
      `Start again with: npx vault-cortex@latest start --dir '${targetDir}'`,
    ])
  })

  it.each([
    {
      label: "a Compose container, naming Compose's way to start again",
      container: { installFolder: { managedBy: "compose" as const, path: "/srv/vault-cortex" } },
      outro:
        "Start again with: docker compose up -d, with the Compose files and options you started it with",
    },
    {
      label: "a container on other storage, sending its owner to their first command",
      container: { mounts: [] },
      outro:
        "Create the container again with the command you first used: the CLI's start would not use its data.",
    },
  ])("down removes $label", async ({ container, outro }) => {
    const targetDir = makeTempTargetDir("vault-cli-down-")
    writeLocalEnv(targetDir)
    const { docker, calls } = createRecordingDockerHolding({ container })
    const scripted = createScriptedPrompts()

    const exitCode = await runDown({ dir: targetDir }, { prompts: scripted.prompts, docker })

    expect(exitCode).toBe(0)
    expect(calls).toEqual(["inspect:vault-cortex", "rm:own-container-id"])
    expect(scripted.outros).toEqual([outro])
  })

  it("logs streams a Compose container under the install's name", async () => {
    const targetDir = makeTempTargetDir("vault-cli-logs-")
    writeLocalEnv(targetDir)
    const { docker, calls } = createRecordingDockerHolding({
      container: { installFolder: { managedBy: "compose", path: targetDir } },
    })
    const scripted = createScriptedPrompts()

    const exitCode = await runLogs({ dir: targetDir }, { prompts: scripted.prompts, docker })

    expect(exitCode).toBe(0)
    expect(calls).toEqual(["inspect:vault-cortex", "logs:vault-cortex"])
  })

  it.each([
    { command: "down", run: runDown },
    { command: "logs", run: runLogs },
  ])(
    "$command exits 1 with Compose's commands when only labels tie a project to the folder",
    async ({ run }) => {
      const targetDir = makeTempTargetDir("vault-cli-labels-")
      writeLocalEnv(targetDir)
      const { docker, calls } = createRecordingDockerHolding({
        container: undefined,
        composeLookup: "found",
      })
      const scripted = createScriptedPrompts()

      const exitCode = await run({ dir: targetDir }, { prompts: scripted.prompts, docker })

      expect(exitCode).toBe(1)
      expect(scripted.errors).toEqual([
        `A Docker Compose project, which may be stopped, uses ${targetDir} or its .env, so the CLI leaves the server to Compose. Run these with the Compose files and options you started it with:\n` +
          "  docker compose up -d   start the server, or apply a changed .env\n" +
          "  docker compose pull    run this first to upgrade\n" +
          "  docker compose logs    show the server's logs\n" +
          "  docker compose down    stop the server\n" +
          `Setup guide: ${LOCAL_GUIDE}#updating\n` +
          "To have the CLI run it instead: https://github.com/aliasunder/vault-cortex/blob/main/cli/README.md#compose-installs",
      ])
      expect(calls).toEqual(["inspect:vault-cortex"])
    },
  )

  it("down finds nothing to stop in a folder with only a Compose file", async () => {
    const targetDir = makeTempTargetDir("vault-cli-down-")
    writeLocalEnv(targetDir)
    writeFileSync(join(targetDir, "docker-compose.yml"), "services: {}\n")
    const { docker } = createRecordingDockerHolding({ container: undefined })
    const scripted = createScriptedPrompts()

    const exitCode = await runDown({ dir: targetDir }, { prompts: scripted.prompts, docker })

    expect(exitCode).toBe(0)
    expect(scripted.logs).toEqual(["No vault-cortex container found — nothing to stop."])
  })

  it("logs names both ways to start in a folder with only a Compose file", async () => {
    const targetDir = makeTempTargetDir("vault-cli-logs-")
    writeLocalEnv(targetDir)
    writeFileSync(join(targetDir, "docker-compose.yml"), "services: {}\n")
    const { docker } = createRecordingDockerHolding({ container: undefined })
    const scripted = createScriptedPrompts()

    const exitCode = await runLogs({ dir: targetDir }, { prompts: scripted.prompts, docker })

    expect(exitCode).toBe(1)
    expect(scripted.errors).toEqual([
      "No vault-cortex container — start it with:\n" +
        `  CLI install:     npx vault-cortex@latest start --dir '${targetDir}'\n` +
        "  Compose install: docker compose up -d, with the Compose files and options you started it with",
    ])
  })

  it.each([
    { command: "down", run: runDown },
    { command: "logs", run: runLogs },
  ])("$command refuses an answer about the container it can't read", async ({ run }) => {
    const targetDir = makeTempTargetDir("vault-cli-unread-")
    writeLocalEnv(targetDir)
    const recording = createRecordingDocker()
    const scripted = createScriptedPrompts()

    const exitCode = await run(
      { dir: targetDir },
      {
        prompts: scripted.prompts,
        docker: { ...recording.docker, lookUpInstallContainer: () => ({ kind: "unknown" }) },
      },
    )

    expect(exitCode).toBe(1)
    expect(scripted.errors).toEqual([
      "Docker did not say which tool runs this install, so the server was not changed. Check that Docker is working, then run the command again.",
    ])
    expect(recording.calls).toEqual([])
  })
})
