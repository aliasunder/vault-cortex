import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { describe, expect, it, onTestFinished, vi } from "vitest"

import { runConfigure } from "../configure.js"
import { type DockerRunner } from "../../adapters/docker.js"

import {
  cliContainer,
  createRecordingDocker,
  createRecordingDockerHolding,
  createScriptedPrompts,
  dockerDown,
  dockerNotInstalled,
  dockerReady,
  fetchNever,
  fetchOk,
  runOnFakeTimers,
  noEnvFoundMessage,
} from "../../__tests__/command-stubs.js"

// The port check listens on the host; these tests treat every port as free.
vi.mock("../../adapters/host-port.js", () => ({ hostPort: { isInUse: vi.fn(async () => false) } }))

// Creates a temp target dir and registers its removal at creation time, so
// the suite self-cleans even when an assertion throws mid-test.
const makeTempTargetDir = (): string => {
  const targetDir = mkdtempSync(join(tmpdir(), "vault-cli-configure-"))
  onTestFinished(() => {
    rmSync(targetDir, { recursive: true, force: true })
  })
  return targetDir
}

// A restart refuses a VAULT_PATH that names no folder, so the fixtures point
// at a folder that always exists. The stub Docker never writes to it.
const FIXTURE_VAULT_PATH = tmpdir()

const LOCAL_ENV_CONTENT = `MCP_AUTH_TOKEN=abc123\nVAULT_PATH=${FIXTURE_VAULT_PATH}\nPUBLIC_URL=http://localhost:8000\nMEMORY_ENABLED=true\nPORT=8000\n`

const writeLocalEnv = (targetDir: string): string => {
  const envFilePath = join(targetDir, ".env")
  writeFileSync(envFilePath, LOCAL_ENV_CONTENT)
  return envFilePath
}

describe("runConfigure preconditions", () => {
  it("exits 1 when no .env exists in the target directory", async () => {
    const targetDir = join(tmpdir(), "vault-cli-configure-missing")
    const scripted = createScriptedPrompts([])

    const exitCode = await runConfigure(
      { dir: targetDir },
      { prompts: scripted.prompts, docker: dockerDown, fetchFn: fetchNever },
    )

    expect(exitCode).toBe(1)
    expect(scripted.errors).toEqual([noEnvFoundMessage(targetDir)])
  })
})

describe("runConfigure with nothing picked", () => {
  it("changes nothing and never offers a restart", async () => {
    const targetDir = makeTempTargetDir()
    const envFilePath = writeLocalEnv(targetDir)
    const scripted = createScriptedPrompts([[]])

    const exitCode = await runConfigure(
      { dir: targetDir },
      { prompts: scripted.prompts, docker: dockerDown, fetchFn: fetchNever },
    )

    expect(exitCode).toBe(0)
    expect(readFileSync(envFilePath, "utf8")).toBe(LOCAL_ENV_CONTENT)
    expect(scripted.logs).toEqual(["No changes to apply."])
    expect(scripted.asked).toEqual(["Any optional settings to change? (press enter to skip)"])
  })
})

describe("runConfigure with picked settings", () => {
  it("saves the changes and prints the restart hint when the daemon is down", async () => {
    const targetDir = makeTempTargetDir()
    const envFilePath = writeLocalEnv(targetDir)
    const scripted = createScriptedPrompts([
      ["MEMORY_ENABLED"],
      false, // disable the memory layer
    ])

    const exitCode = await runConfigure(
      { dir: targetDir },
      { prompts: scripted.prompts, docker: dockerDown, fetchFn: fetchNever },
    )

    expect(exitCode).toBe(0)
    expect(readFileSync(envFilePath, "utf8")).toBe(
      LOCAL_ENV_CONTENT.replace("MEMORY_ENABLED=true", "MEMORY_ENABLED=false"),
    )
    expect(scripted.logs).toEqual([`Updated MEMORY_ENABLED in ${targetDir}/.env.`])
    expect(scripted.warnings).toEqual([
      `Container runtime not running — settings saved.\nApply the new settings with: npx vault-cortex@latest restart --dir '${targetDir}'`,
    ])
    expect(scripted.asked).toEqual([
      "Any optional settings to change? (press enter to skip)",
      "Enable the memory layer (About Me/ folder + memory tools)?",
    ])
  })

  it("applies the new setting on top of an edit made while the prompts were open", async () => {
    const targetDir = makeTempTargetDir()
    const envFilePath = writeLocalEnv(targetDir)
    const editedEnv = `${LOCAL_ENV_CONTENT}SOME_EDIT=made-in-an-editor\n`
    // The first Docker check runs after configure first reads .env, where an
    // edit in another editor could land.
    const editThenReportDown = vi
      .fn<DockerRunner["daemonStatus"]>()
      .mockImplementationOnce(() => {
        writeFileSync(envFilePath, editedEnv)
        return "not-running"
      })
      .mockReturnValue("not-running")
    const scripted = createScriptedPrompts([
      ["MEMORY_ENABLED"],
      false, // disable the memory layer
    ])

    const exitCode = await runConfigure(
      { dir: targetDir },
      {
        prompts: scripted.prompts,
        docker: { ...dockerDown, daemonStatus: editThenReportDown },
        fetchFn: fetchNever,
      },
    )

    expect(exitCode).toBe(0)
    expect(readFileSync(envFilePath, "utf8")).toBe(
      editedEnv.replace("MEMORY_ENABLED=true", "MEMORY_ENABLED=false"),
    )
  })

  it("asks Docker again before offering the restart, in case it stopped during the prompts", async () => {
    const targetDir = makeTempTargetDir()
    writeLocalEnv(targetDir)
    const daemonStatus = vi
      .fn<DockerRunner["daemonStatus"]>()
      .mockReturnValueOnce("running") // before the first question
      .mockReturnValueOnce("running") // before the save
      .mockReturnValue("not-running")
    const scripted = createScriptedPrompts([
      ["MEMORY_ENABLED"],
      false, // disable the memory layer
    ])

    const exitCode = await runConfigure(
      { dir: targetDir },
      { prompts: scripted.prompts, docker: { ...dockerReady, daemonStatus }, fetchFn: fetchNever },
    )

    expect(exitCode).toBe(0)
    expect(daemonStatus).toHaveBeenCalledTimes(3)
    expect(scripted.warnings).toEqual([
      `Container runtime not running — settings saved.\nApply the new settings with: npx vault-cortex@latest restart --dir '${targetDir}'`,
    ])
    // The restart question is never asked.
    expect(scripted.asked).toEqual([
      "Any optional settings to change? (press enter to skip)",
      "Enable the memory layer (About Me/ folder + memory tools)?",
    ])
  })

  it("saves the changes and names the missing runtime when Docker is not installed", async () => {
    const targetDir = makeTempTargetDir()
    const envFilePath = writeLocalEnv(targetDir)
    const scripted = createScriptedPrompts([
      ["MEMORY_ENABLED"],
      false, // disable the memory layer
    ])

    const exitCode = await runConfigure(
      { dir: targetDir },
      {
        prompts: scripted.prompts,
        docker: dockerNotInstalled,
        fetchFn: fetchNever,
      },
    )

    expect(exitCode).toBe(0)
    expect(readFileSync(envFilePath, "utf8")).toBe(
      LOCAL_ENV_CONTENT.replace("MEMORY_ENABLED=true", "MEMORY_ENABLED=false"),
    )
    expect(scripted.warnings).toEqual([
      `No container runtime found — settings saved.\nApply the new settings with: npx vault-cortex@latest restart --dir '${targetDir}'`,
    ])
  })

  it("saves the changes and names the refusal when the runtime refuses this user", async () => {
    const targetDir = makeTempTargetDir()
    const envFilePath = writeLocalEnv(targetDir)
    const scripted = createScriptedPrompts([
      ["MEMORY_ENABLED"],
      false, // disable the memory layer
    ])

    const exitCode = await runConfigure(
      { dir: targetDir },
      {
        prompts: scripted.prompts,
        docker: { ...dockerDown, daemonStatus: () => "permission-denied" },
        fetchFn: fetchNever,
      },
    )

    expect(exitCode).toBe(0)
    expect(readFileSync(envFilePath, "utf8")).toBe(
      LOCAL_ENV_CONTENT.replace("MEMORY_ENABLED=true", "MEMORY_ENABLED=false"),
    )
    expect(scripted.warnings).toEqual([
      `The container runtime refused access to this user — settings saved.\nApply the new settings with: npx vault-cortex@latest restart --dir '${targetDir}'`,
    ])
  })

  it("saves the changes and prints the restart hint when the restart is declined", async () => {
    const targetDir = makeTempTargetDir()
    const envFilePath = writeLocalEnv(targetDir)
    const { docker, runParams } = createRecordingDocker()
    const scripted = createScriptedPrompts([
      ["MEMORY_ENABLED"],
      false, // disable the memory layer
      false, // decline the restart
    ])

    const exitCode = await runConfigure(
      { dir: targetDir },
      { prompts: scripted.prompts, docker, fetchFn: fetchNever },
    )

    expect(exitCode).toBe(0)
    expect(readFileSync(envFilePath, "utf8")).toBe(
      LOCAL_ENV_CONTENT.replace("MEMORY_ENABLED=true", "MEMORY_ENABLED=false"),
    )
    expect(runParams).toEqual([])
    expect(scripted.logs).toEqual([
      `Updated MEMORY_ENABLED in ${targetDir}/.env.`,
      `Apply the new settings with: npx vault-cortex@latest restart --dir '${targetDir}'`,
    ])
    expect(scripted.outros).toEqual(["Done."])
  })

  it("re-creates the container a custom INSTANCE_NAME names when the restart is accepted", async () => {
    const targetDir = makeTempTargetDir()
    const envFilePath = join(targetDir, ".env")
    writeFileSync(envFilePath, `${LOCAL_ENV_CONTENT}INSTANCE_NAME=work\n`)
    const { docker, runParams } = createRecordingDocker()
    const scripted = createScriptedPrompts([
      ["MEMORY_ENABLED"],
      false, // disable the memory layer
      true, // restart now
    ])

    const exitCode = await runConfigure(
      { dir: targetDir },
      { prompts: scripted.prompts, docker, fetchFn: fetchOk },
    )

    expect(exitCode).toBe(0)
    expect(runParams).toEqual([
      {
        mode: "local",
        instanceName: "work",
        envFilePath,
        targetDir,
        publicUrl: "http://localhost:8000",
        port: 8000,
        bindAddress: "127.0.0.1",
        vaultPath: FIXTURE_VAULT_PATH,
      },
    ])
  })

  it("re-creates the container on the new PORT when the restart is accepted", async () => {
    const targetDir = makeTempTargetDir()
    const envFilePath = writeLocalEnv(targetDir)
    const { docker, runParams } = createRecordingDocker()
    const fetchedUrls: string[] = []
    const fetchRecorder: typeof fetch = async (url) => {
      fetchedUrls.push(String(url))
      return new Response(null, { status: 200 })
    }
    const scripted = createScriptedPrompts([
      ["PORT"],
      "9100", // new host port
      true, // restart now
    ])

    const exitCode = await runConfigure(
      { dir: targetDir },
      { prompts: scripted.prompts, docker, fetchFn: fetchRecorder },
    )

    expect(exitCode).toBe(0)
    // The restart resolves the deployment from the .env written moments
    // before, so the new port drives both the port mapping and health URL.
    expect(runParams).toEqual([
      {
        mode: "local",
        instanceName: "vault-cortex",
        envFilePath,
        targetDir,
        publicUrl: "http://localhost:9100",
        port: 9100,
        bindAddress: "127.0.0.1",
        vaultPath: FIXTURE_VAULT_PATH,
      },
    ])
    expect(fetchedUrls).toEqual(["http://127.0.0.1:9100/healthz"])
    // The derived PUBLIC_URL follows the port and is reported as changed.
    expect(readFileSync(envFilePath, "utf8")).toBe(
      LOCAL_ENV_CONTENT.replace(
        "PUBLIC_URL=http://localhost:8000",
        "PUBLIC_URL=http://localhost:9100",
      ).replace("PORT=8000", "PORT=9100"),
    )
    expect(scripted.logs).toEqual([
      `Updated PORT, PUBLIC_URL in ${targetDir}/.env.`,
      "Starting container...",
      `MCP address: http://localhost:9100/mcp\nAuth token:  MCP_AUTH_TOKEN in ${targetDir}/.env`,
      "Applied the current .env settings.",
    ])
    expect(scripted.outros).toEqual(["Configure complete."])
  })

  it("neither claims an update nor offers a restart when the PORT is kept", async () => {
    // Enter on the pre-filled current port is not a change, so configure must
    // not derive PUBLIC_URL, rewrite a byte-identical file or offer a restart.
    const targetDir = makeTempTargetDir()
    const envFilePath = writeLocalEnv(targetDir)
    const { docker, runParams } = createRecordingDocker()
    const scripted = createScriptedPrompts([["PORT"], "8000"])

    const exitCode = await runConfigure(
      { dir: targetDir },
      { prompts: scripted.prompts, docker, fetchFn: fetchNever },
    )

    expect(exitCode).toBe(0)
    expect(readFileSync(envFilePath, "utf8")).toBe(LOCAL_ENV_CONTENT)
    expect(runParams).toEqual([])
    expect(scripted.logs).toEqual(["Kept the current value (8000).", "No changes to apply."])
    expect(scripted.confirmCalls).toEqual([])
  })

  it("asks again for a PORT another container publishes, and accepts this install's own", async () => {
    const targetDir = makeTempTargetDir()
    const envFilePath = writeLocalEnv(targetDir)
    const docker: DockerRunner = {
      ...createRecordingDocker().docker,
      publishedHostPorts: () => {
        return [
          {
            hostPort: 8000,
            containerName: "vault-cortex",
            hostAddress: "",
            protocol: "tcp",
            running: true,
          },
          {
            hostPort: 9100,
            containerName: "other-app",
            hostAddress: "",
            protocol: "tcp",
            running: true,
          },
        ]
      },
    }
    const scripted = createScriptedPrompts([
      ["PORT"],
      "9100", // taken by "other-app"
      "8000", // this install's own port
      false, // decline the restart
    ])

    const exitCode = await runConfigure(
      { dir: targetDir },
      { prompts: scripted.prompts, docker, fetchFn: fetchNever },
    )

    expect(exitCode).toBe(0)
    expect(scripted.errors).toEqual([
      'Port 9100 is already used by the "other-app" container on this machine. Pick another port.',
    ])
    expect(scripted.textCalls).toEqual([
      { message: "Host port for the server:", defaultValue: "8000", placeholder: "8000" },
      { message: "Host port for the server:", defaultValue: "8000", placeholder: "8000" },
    ])
    expect(readFileSync(envFilePath, "utf8")).toBe(LOCAL_ENV_CONTENT)
  })

  it("appends SYNC_MODE on a remote .env that predates the setting", async () => {
    const targetDir = makeTempTargetDir()
    const envFilePath = join(targetDir, ".env")
    writeFileSync(
      envFilePath,
      "MCP_AUTH_TOKEN=abc123\nOBSIDIAN_AUTH_TOKEN=sync-token\nVAULT_NAME=MyVault\nPUBLIC_URL=https://vault.example.com\n",
    )
    const scripted = createScriptedPrompts([["SYNC_MODE"], "pull-only"])

    const exitCode = await runConfigure(
      { dir: targetDir },
      { prompts: scripted.prompts, docker: dockerDown, fetchFn: fetchNever },
    )

    expect(exitCode).toBe(0)
    expect(readFileSync(envFilePath, "utf8")).toBe(
      "MCP_AUTH_TOKEN=abc123\nOBSIDIAN_AUTH_TOKEN=sync-token\nVAULT_NAME=MyVault\nPUBLIC_URL=https://vault.example.com\n\nSYNC_MODE=pull-only\n",
    )
  })

  it("replaces an active daily notes folder with a new value", async () => {
    const targetDir = makeTempTargetDir()
    const envFilePath = join(targetDir, ".env")
    const envWithDailyNotes = `${LOCAL_ENV_CONTENT}DAILY_NOTES_FOLDER=Journal\n`
    writeFileSync(envFilePath, envWithDailyNotes)
    const scripted = createScriptedPrompts([["DAILY_NOTES_FOLDER"], "Planner"])

    const exitCode = await runConfigure(
      { dir: targetDir },
      { prompts: scripted.prompts, docker: dockerDown, fetchFn: fetchNever },
    )

    expect(exitCode).toBe(0)
    expect(readFileSync(envFilePath, "utf8")).toBe(
      `${LOCAL_ENV_CONTENT}DAILY_NOTES_FOLDER=Planner\n`,
    )
    expect(scripted.logs).toEqual([`Updated DAILY_NOTES_FOLDER in ${targetDir}/.env.`])
  })

  it("uncomments the template's daily notes folder line on a typed value", async () => {
    // The generated .env carries the var as a commented template line — the
    // chooser's value must land by uncommenting it, not by appending a
    // duplicate.
    const targetDir = makeTempTargetDir()
    const envFilePath = join(targetDir, ".env")
    writeFileSync(
      envFilePath,
      `${LOCAL_ENV_CONTENT}\n# DAILY_NOTES_FOLDER=Journal\n# DAILY_NOTES_FORMAT=YYYY-MM-DD\n`,
    )
    const scripted = createScriptedPrompts([["DAILY_NOTES_FOLDER"], "Planner"])

    const exitCode = await runConfigure(
      { dir: targetDir },
      { prompts: scripted.prompts, docker: dockerDown, fetchFn: fetchNever },
    )

    expect(exitCode).toBe(0)
    expect(readFileSync(envFilePath, "utf8")).toBe(
      `${LOCAL_ENV_CONTENT}\nDAILY_NOTES_FOLDER=Planner\n# DAILY_NOTES_FORMAT=YYYY-MM-DD\n`,
    )
  })

  it("treats a picked-then-blanked daily notes setting as no changes to apply", async () => {
    const targetDir = makeTempTargetDir()
    const envFilePath = writeLocalEnv(targetDir)
    const scripted = createScriptedPrompts([["DAILY_NOTES_FOLDER"], ""])

    const exitCode = await runConfigure(
      { dir: targetDir },
      { prompts: scripted.prompts, docker: dockerDown, fetchFn: fetchNever },
    )

    expect(exitCode).toBe(0)
    expect(readFileSync(envFilePath, "utf8")).toBe(LOCAL_ENV_CONTENT)
    expect(scripted.logs).toEqual([
      "Left unset — the server reads this setting from your vault's own config.",
      "No changes to apply.",
    ])
  })

  it("neither claims an update nor offers a restart when a set daily notes folder is blank-kept", async () => {
    // A blank submit on a set value keeps it — configure must not log
    // "Updated ..." or offer a restart for a byte-identical file.
    const targetDir = makeTempTargetDir()
    const envFilePath = join(targetDir, ".env")
    const envWithDailyNotes = `${LOCAL_ENV_CONTENT}DAILY_NOTES_FOLDER=Journal\n`
    writeFileSync(envFilePath, envWithDailyNotes)
    const scripted = createScriptedPrompts([["DAILY_NOTES_FOLDER"], ""])

    const exitCode = await runConfigure(
      { dir: targetDir },
      { prompts: scripted.prompts, docker: dockerDown, fetchFn: fetchNever },
    )

    expect(exitCode).toBe(0)
    expect(readFileSync(envFilePath, "utf8")).toBe(envWithDailyNotes)
    expect(scripted.logs).toEqual(["Kept the current value (Journal).", "No changes to apply."])
    expect(scripted.warnings).toEqual([])
  })

  it("keeps the saved change and exits 1 when the .env cannot start a container", async () => {
    const targetDir = makeTempTargetDir()
    const envFilePath = join(targetDir, ".env")
    // Passes the light init'd-dir gate (detectMode sees a local .env) but
    // fails resolveDeployment's start validation: no PUBLIC_URL.
    writeFileSync(
      envFilePath,
      `MCP_AUTH_TOKEN=abc123\nVAULT_PATH=${FIXTURE_VAULT_PATH}\nMEMORY_ENABLED=true\n`,
    )
    const { docker, runParams } = createRecordingDocker()
    const scripted = createScriptedPrompts([
      ["MEMORY_ENABLED"],
      false, // disable the memory layer
      true, // restart now
    ])

    const exitCode = await runConfigure(
      { dir: targetDir },
      { prompts: scripted.prompts, docker, fetchFn: fetchNever },
    )

    expect(exitCode).toBe(1)
    expect(scripted.errors).toEqual([
      `PUBLIC_URL is empty or missing — the server requires it. Fix it in ${targetDir}/.env.\n` +
        `Set this line:\n  PUBLIC_URL=http://localhost:8000`,
    ])
    expect(runParams).toEqual([])
    // The settings edit itself succeeded before the restart failed — and the
    // user is told so, with the way to apply once the .env issue is fixed.
    expect(readFileSync(envFilePath, "utf8")).toBe(
      `MCP_AUTH_TOKEN=abc123\nVAULT_PATH=${FIXTURE_VAULT_PATH}\nMEMORY_ENABLED=false\n`,
    )
    expect(scripted.warnings).toEqual([
      `The restart did not run — your settings are saved. Fix the issue above, then apply them with: npx vault-cortex@latest restart --dir '${targetDir}'`,
    ])
  })

  it("keeps the saved change and exits 1 when the vault folder is missing", async () => {
    const targetDir = makeTempTargetDir()
    const envFilePath = join(targetDir, ".env")
    const missingVaultDir = join(targetDir, "moved-away")
    writeFileSync(
      envFilePath,
      `MCP_AUTH_TOKEN=abc123\nVAULT_PATH=${missingVaultDir}\nPUBLIC_URL=http://localhost:8000\nMEMORY_ENABLED=true\n`,
    )
    const { docker, calls } = createRecordingDocker()
    const scripted = createScriptedPrompts([
      ["MEMORY_ENABLED"],
      false, // disable the memory layer
      true, // restart now
    ])

    const exitCode = await runConfigure(
      { dir: targetDir },
      { prompts: scripted.prompts, docker, fetchFn: fetchNever },
    )

    expect(exitCode).toBe(1)
    expect(scripted.errors).toEqual([
      `VAULT_PATH can't be used: Path does not exist: ${missingVaultDir}. Fix it in ${targetDir}/.env.`,
    ])
    // Configure checks who runs the install before its questions and before
    // its save; the refused restart touches nothing.
    expect(calls).toEqual(["inspect:vault-cortex", "inspect:vault-cortex"])
    expect(readFileSync(envFilePath, "utf8")).toBe(
      `MCP_AUTH_TOKEN=abc123\nVAULT_PATH=${missingVaultDir}\nPUBLIC_URL=http://localhost:8000\nMEMORY_ENABLED=false\n`,
    )
    expect(scripted.warnings).toEqual([
      `The restart did not run — your settings are saved. Fix the issue above, then apply them with: npx vault-cortex@latest restart --dir '${targetDir}'`,
    ])
  })

  it("warns when a PORT change leaves a custom PUBLIC_URL untouched", async () => {
    const targetDir = makeTempTargetDir()
    const envFilePath = join(targetDir, ".env")
    writeFileSync(
      envFilePath,
      `MCP_AUTH_TOKEN=abc123\nVAULT_PATH=${FIXTURE_VAULT_PATH}\nPUBLIC_URL=https://vault.example.com\nPORT=8000\n`,
    )
    const scripted = createScriptedPrompts([
      ["PORT"],
      "9100", // new host port
    ])

    const exitCode = await runConfigure(
      { dir: targetDir },
      { prompts: scripted.prompts, docker: dockerDown, fetchFn: fetchNever },
    )

    expect(exitCode).toBe(0)
    // A custom PUBLIC_URL is the user's own — never rewritten, only flagged.
    expect(readFileSync(envFilePath, "utf8")).toBe(
      `MCP_AUTH_TOKEN=abc123\nVAULT_PATH=${FIXTURE_VAULT_PATH}\nPUBLIC_URL=https://vault.example.com\nPORT=9100\n`,
    )
    expect(scripted.warnings).toEqual([
      "PORT changed — make sure PUBLIC_URL (https://vault.example.com) still reaches the server.",
      `Container runtime not running — settings saved.\nApply the new settings with: npx vault-cortex@latest restart --dir '${targetDir}'`,
    ])
  })

  it("exits 1 when the restarted container never becomes healthy", async () => {
    const targetDir = makeTempTargetDir()
    writeLocalEnv(targetDir)
    const { docker } = createRecordingDocker()
    const scripted = createScriptedPrompts([
      ["MEMORY_ENABLED"],
      false, // disable the memory layer
      true, // restart now
    ])

    const exitCode = await runOnFakeTimers(() => {
      return runConfigure(
        { dir: targetDir },
        { prompts: scripted.prompts, docker, fetchFn: fetchNever },
      )
    })

    expect(exitCode).toBe(1)
    // Pins the exit to the health check, not an earlier bail-out — the
    // container started (spinner ran) and the poll timed out.
    expect(scripted.spinnerMessages).toEqual([
      "start: Waiting for the server to come up",
      "stop: Server did not respond within 2 minutes — check: docker logs vault-cortex",
    ])
  })

  it("propagates a failed container start as exit 1", async () => {
    const targetDir = makeTempTargetDir()
    writeLocalEnv(targetDir)
    const dockerRunFails: DockerRunner = {
      ...dockerReady,
      lookUpInstallContainer: () => ({ kind: "none" }),
      dockerRun: () => false,
    }
    const scripted = createScriptedPrompts([
      ["MEMORY_ENABLED"],
      false, // disable the memory layer
      true, // restart now
    ])

    const exitCode = await runConfigure(
      { dir: targetDir },
      { prompts: scripted.prompts, docker: dockerRunFails, fetchFn: fetchOk },
    )

    expect(exitCode).toBe(1)
    expect(scripted.errors).toEqual([
      "docker run failed — see output above.\n" +
        "If it says the port is in use or already allocated, choose another with:\n" +
        `  npx vault-cortex@latest configure --dir '${targetDir}'`,
    ])
  })
})

describe("runConfigure on an install the CLI does not run", () => {
  const LOCAL_GUIDE = "https://github.com/aliasunder/vault-cortex/blob/main/deploy/local/README.md"

  const composeRefusal = (lead: string, targetDir: string): string => {
    return (
      `${lead} Nothing was changed.\n` +
      "To change its settings, edit the .env your Compose project reads, as the setup guide shows, then run this with the Compose files and options you started it with:\n" +
      "  docker compose up -d\n" +
      `Setup guide: ${LOCAL_GUIDE}#configuration\n` +
      "To have the CLI run it instead, stop the project with docker compose down and the same files and options, then run:\n" +
      `  npx vault-cortex@latest start --dir '${targetDir}'\n` +
      `  npx vault-cortex@latest configure --dir '${targetDir}'`
    )
  }

  // Each run has no scripted answers, so a question asked before the refusal fails the test.
  it("refuses a Compose container before its first question", async () => {
    const targetDir = makeTempTargetDir()
    const envFilePath = writeLocalEnv(targetDir)
    const { docker } = createRecordingDockerHolding({
      container: { installFolder: { managedBy: "compose", path: targetDir } },
    })
    const scripted = createScriptedPrompts()

    const exitCode = await runConfigure(
      { dir: targetDir },
      { prompts: scripted.prompts, docker, fetchFn: fetchNever },
    )

    expect(exitCode).toBe(1)
    expect(scripted.errors).toEqual([
      composeRefusal("Docker Compose runs this install, so the CLI leaves it alone.", targetDir),
    ])
    expect(readFileSync(envFilePath, "utf8")).toBe(LOCAL_ENV_CONTENT)
  })

  it("refuses when only labels tie a Compose project to a folder with no Compose file", async () => {
    const targetDir = makeTempTargetDir()
    const envFilePath = writeLocalEnv(targetDir)
    const { docker } = createRecordingDockerHolding({
      container: undefined,
      composeLookup: "found",
    })
    const scripted = createScriptedPrompts()

    const exitCode = await runConfigure(
      { dir: targetDir },
      { prompts: scripted.prompts, docker, fetchFn: fetchNever },
    )

    expect(exitCode).toBe(1)
    expect(scripted.errors).toEqual([
      composeRefusal(
        `A Docker Compose project uses ${targetDir} or its .env (the project may be stopped), so the CLI leaves this install alone.`,
        targetDir,
      ),
    ])
    expect(readFileSync(envFilePath, "utf8")).toBe(LOCAL_ENV_CONTENT)
  })

  it("refuses beside a Compose file with no container, with both tools' steps", async () => {
    const targetDir = makeTempTargetDir()
    const envFilePath = writeLocalEnv(targetDir)
    writeFileSync(join(targetDir, "docker-compose.yml"), "services: {}\n")
    const { docker } = createRecordingDockerHolding({ container: undefined })
    const scripted = createScriptedPrompts()

    const exitCode = await runConfigure(
      { dir: targetDir },
      { prompts: scripted.prompts, docker, fetchFn: fetchNever },
    )

    expect(exitCode).toBe(1)
    expect(scripted.errors).toEqual([
      `${targetDir} holds a Docker Compose file, and no container shows that the CLI runs this install. Compose reads some .env values differently from the CLI, so nothing was changed.\n` +
        "If Compose runs it, edit .env as the setup guide shows, then run docker compose up -d with the Compose files and options you started it with:\n" +
        `  ${LOCAL_GUIDE}#configuration\n` +
        "If the CLI runs it, start it, then configure it:\n" +
        `  npx vault-cortex@latest start --dir '${targetDir}'\n` +
        `  npx vault-cortex@latest configure --dir '${targetDir}'`,
    ])
    expect(readFileSync(envFilePath, "utf8")).toBe(LOCAL_ENV_CONTENT)
  })

  it("refuses beside a Compose file while Docker is stopped, and says to wait for Docker", async () => {
    const targetDir = makeTempTargetDir()
    const envFilePath = writeLocalEnv(targetDir)
    writeFileSync(join(targetDir, "docker-compose.yml"), "services: {}\n")
    const scripted = createScriptedPrompts()

    const exitCode = await runConfigure(
      { dir: targetDir },
      { prompts: scripted.prompts, docker: dockerDown, fetchFn: fetchNever },
    )

    expect(exitCode).toBe(1)
    expect(scripted.errors).toEqual([
      `${targetDir} holds a Docker Compose file, and Docker did not answer, so the CLI can't tell whether it or Compose runs this install. Compose reads some .env values differently from the CLI, so nothing was changed.\n` +
        "If Compose runs it, edit .env as the setup guide shows, then run docker compose up -d with the Compose files and options you started it with:\n" +
        `  ${LOCAL_GUIDE}#configuration\n` +
        "If the CLI runs it, run configure again once Docker answers.",
    ])
    expect(readFileSync(envFilePath, "utf8")).toBe(LOCAL_ENV_CONTENT)
  })

  it("refuses a container on other storage before its first question", async () => {
    const targetDir = makeTempTargetDir()
    const envFilePath = writeLocalEnv(targetDir)
    const { docker } = createRecordingDockerHolding({ container: { mounts: [] } })
    const scripted = createScriptedPrompts()

    const exitCode = await runConfigure(
      { dir: targetDir },
      { prompts: scripted.prompts, docker, fetchFn: fetchNever },
    )

    expect(exitCode).toBe(1)
    expect(scripted.errors).toEqual([
      'The container named "vault-cortex" keeps its data somewhere other than the volumes the CLI uses (vault-cortex_mcp_data at /data). Re-creating it on those volumes would start the server without that data, so the search index would rebuild, and every MCP client would have to sign in again. Nothing was changed.\n' +
        `To change its settings, edit ${targetDir}/.env yourself, then remove the container and create it again with the command you first used. The setup guide lists the settings:\n` +
        `  ${LOCAL_GUIDE}#configuration`,
    ])
    expect(readFileSync(envFilePath, "utf8")).toBe(LOCAL_ENV_CONTENT)
  })

  it("refuses an answer about the container it can't read", async () => {
    const targetDir = makeTempTargetDir()
    writeLocalEnv(targetDir)
    const scripted = createScriptedPrompts()

    const exitCode = await runConfigure(
      { dir: targetDir },
      {
        prompts: scripted.prompts,
        docker: { ...dockerReady, lookUpInstallContainer: () => ({ kind: "unknown" }) },
        fetchFn: fetchNever,
      },
    )

    expect(exitCode).toBe(1)
    expect(scripted.errors).toEqual([
      'Docker did not say whether a container named "vault-cortex" exists, so nothing was changed. Check that Docker is working, then run the command again.',
    ])
  })

  it("saves nothing when a Compose container appears while the prompts are open", async () => {
    const targetDir = makeTempTargetDir()
    const envFilePath = writeLocalEnv(targetDir)
    const composeContainer = cliContainer("vault-cortex", {
      installFolder: { managedBy: "compose", path: targetDir },
    })
    const lookUpInstallContainer = vi
      .fn<DockerRunner["lookUpInstallContainer"]>()
      .mockReturnValueOnce({ kind: "none" })
      .mockReturnValue({ kind: "found", container: composeContainer })
    const scripted = createScriptedPrompts([
      ["MEMORY_ENABLED"],
      false, // disable the memory layer
    ])

    const exitCode = await runConfigure(
      { dir: targetDir },
      {
        prompts: scripted.prompts,
        docker: { ...dockerReady, lookUpInstallContainer },
        fetchFn: fetchNever,
      },
    )

    expect(exitCode).toBe(1)
    expect(scripted.errors).toEqual([
      composeRefusal("Docker Compose runs this install, so the CLI leaves it alone.", targetDir),
    ])
    expect(readFileSync(envFilePath, "utf8")).toBe(LOCAL_ENV_CONTENT)
  })

  it("says the settings are saved when Compose takes the name over before the restart", async () => {
    const targetDir = makeTempTargetDir()
    const envFilePath = writeLocalEnv(targetDir)
    const { docker, calls } = createRecordingDocker()
    const composeContainer = cliContainer("vault-cortex", {
      installFolder: { managedBy: "compose", path: targetDir },
    })
    const lookUpInstallContainer = vi
      .fn<DockerRunner["lookUpInstallContainer"]>()
      .mockReturnValueOnce({ kind: "none" })
      .mockReturnValueOnce({ kind: "none" })
      .mockReturnValue({ kind: "found", container: composeContainer })
    const scripted = createScriptedPrompts([
      ["MEMORY_ENABLED"],
      false, // disable the memory layer
      true, // restart now
    ])

    const exitCode = await runConfigure(
      { dir: targetDir },
      {
        prompts: scripted.prompts,
        docker: { ...docker, lookUpInstallContainer },
        fetchFn: fetchNever,
      },
    )

    expect(exitCode).toBe(1)
    expect(calls).toEqual([])
    expect(readFileSync(envFilePath, "utf8")).toBe(
      LOCAL_ENV_CONTENT.replace("MEMORY_ENABLED=true", "MEMORY_ENABLED=false"),
    )
    expect(scripted.errors).toEqual([
      "Docker Compose runs this install, so the CLI leaves it alone. Your settings are saved in .env, and the server was not restarted.\n" +
        "To restart the server, run this with the Compose files and options you started it with:\n" +
        "  docker compose up -d\n" +
        `Setup guide: ${LOCAL_GUIDE}#updating\n` +
        "To have the CLI run it instead, stop the project with docker compose down and the same files and options, then run:\n" +
        `  npx vault-cortex@latest restart --dir '${targetDir}'`,
    ])
  })
})
