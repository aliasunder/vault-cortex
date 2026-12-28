import { mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { describe, expect, it, onTestFinished, vi } from "vitest"

import { type DockerRunner } from "../../adapters/docker.js"
import { hostPort } from "../../adapters/host-port.js"
import { runUpgrade } from "../upgrade.js"

import {
  authTokenTexts,
  cliContainer,
  createRecordingDocker,
  createRecordingDockerHolding,
  createScriptedPrompts,
  dockerDown,
  dockerReady,
  fetchNever,
  fetchOk,
  notRunningGuidance,
  runOnFakeTimers,
  workingClipboard,
  noEnvFoundMessage,
} from "../../__tests__/command-stubs.js"

// The port check listens on the host; these tests treat every port as free.
vi.mock("../../adapters/host-port.js", () => ({ hostPort: { isInUse: vi.fn(async () => false) } }))

// Upgrade refuses a VAULT_PATH that names no folder, so the fixtures point at
// a folder that always exists. The stub Docker never writes to it.
const FIXTURE_VAULT_PATH = tmpdir()

const writeLocalEnv = (targetDir: string): void => {
  writeFileSync(
    join(targetDir, ".env"),
    `MCP_AUTH_TOKEN=abc123\nVAULT_PATH=${FIXTURE_VAULT_PATH}\nPUBLIC_URL=http://localhost:8000\n`,
  )
}

const writeRemoteEnv = (targetDir: string): void => {
  writeFileSync(
    join(targetDir, ".env"),
    "MCP_AUTH_TOKEN=abc123\nOBSIDIAN_AUTH_TOKEN=sync-token\nVAULT_NAME=MyVault\nPUBLIC_URL=https://vault.example.com\n",
  )
}

// Creates a temp folder and registers its removal at creation time, so the
// suite self-cleans even when an assertion throws mid-test.
const makeTempTargetDir = (): string => {
  const targetDir = mkdtempSync(join(tmpdir(), "vault-cli-upgrade-"))
  onTestFinished(() => {
    rmSync(targetDir, { recursive: true, force: true })
  })
  return targetDir
}

describe("runUpgrade", () => {
  it("exits 1 when no .env exists in the target directory", async () => {
    const targetDir = join(tmpdir(), "vault-cli-upgrade-missing")
    const scripted = createScriptedPrompts()

    const exitCode = await runUpgrade(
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

  it("exits 1 when Docker daemon is not running", async () => {
    const targetDir = makeTempTargetDir()
    writeLocalEnv(targetDir)
    const scripted = createScriptedPrompts()

    const exitCode = await runUpgrade(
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

  it("exits 1 when local .env has no VAULT_PATH", async () => {
    const targetDir = makeTempTargetDir()
    writeFileSync(join(targetDir, ".env"), "MCP_AUTH_TOKEN=abc123\n")
    const scripted = createScriptedPrompts()

    const exitCode = await runUpgrade(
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

  it("exits 1 before pulling when the vault folder is missing", async () => {
    const targetDir = makeTempTargetDir()
    const missingVaultDir = join(targetDir, "moved-away")
    writeFileSync(
      join(targetDir, ".env"),
      `MCP_AUTH_TOKEN=abc123\nVAULT_PATH=${missingVaultDir}\nPUBLIC_URL=http://localhost:8000\n`,
    )
    const dockerCalls: string[] = []
    const dockerSpy: DockerRunner = {
      ...dockerReady,
      pullImage: (image) => {
        dockerCalls.push(`pull:${image}`)
        return true
      },
      stopAndRemoveContainer: (instanceName) => {
        dockerCalls.push(`rm:${instanceName}`)
        return true
      },
      dockerRun: (params) => {
        dockerCalls.push(`run:${params.instanceName}`)
        return true
      },
    }
    const scripted = createScriptedPrompts()

    const exitCode = await runUpgrade(
      { dir: targetDir },
      {
        prompts: scripted.prompts,
        docker: dockerSpy,
        clipboard: workingClipboard,
        fetchFn: fetchNever,
      },
    )

    expect(exitCode).toBe(1)
    expect(scripted.errors).toEqual([
      `VAULT_PATH can't be used: Path does not exist: ${missingVaultDir}. Fix it in ${targetDir}/.env.`,
    ])
    expect(dockerCalls).toEqual([])
  })

  it("detects local mode and runs with the vault path from .env", async () => {
    const targetDir = makeTempTargetDir()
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

    const exitCode = await runUpgrade(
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
          vaultPath: FIXTURE_VAULT_PATH,
        },
      ],
    ])
  })

  it("re-creates the container a custom INSTANCE_NAME names", async () => {
    const targetDir = makeTempTargetDir()
    writeFileSync(
      join(targetDir, ".env"),
      "MCP_AUTH_TOKEN=abc123\nOBSIDIAN_AUTH_TOKEN=sync-token\nVAULT_NAME=Work\nPUBLIC_URL=https://work.example.com\nINSTANCE_NAME=work\n",
    )
    const recording = createRecordingDocker()
    const scripted = createScriptedPrompts()

    const exitCode = await runUpgrade(
      { dir: targetDir },
      {
        prompts: scripted.prompts,
        docker: recording.docker,
        clipboard: workingClipboard,
        fetchFn: fetchOk,
      },
    )

    expect(exitCode).toBe(0)
    // Inspected before the pull, then again by the re-create step.
    expect(recording.calls).toEqual(["inspect:work", "inspect:work", "rm:work", "run:work"])
    expect(recording.runParams.map((params) => params.instanceName)).toEqual(["work"])
  })

  it("detects remote mode and runs without a vault path", async () => {
    const targetDir = makeTempTargetDir()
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

    const exitCode = await runUpgrade(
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

  it.each([
    { label: "local", writeEnv: writeLocalEnv, image: "ghcr.io/aliasunder/vault-cortex:latest" },
    { label: "remote", writeEnv: writeRemoteEnv, image: "ghcr.io/aliasunder/vault-cortex:remote" },
  ])("pulls the image a $label install runs", async ({ writeEnv, image }) => {
    const targetDir = makeTempTargetDir()
    writeEnv(targetDir)
    const pulledImages: string[] = []
    const docker: DockerRunner = {
      ...dockerReady,
      pullImage: (pulledImage) => {
        pulledImages.push(pulledImage)
        return true
      },
    }
    const scripted = createScriptedPrompts()

    const exitCode = await runUpgrade(
      { dir: targetDir },
      { prompts: scripted.prompts, docker, clipboard: workingClipboard, fetchFn: fetchOk },
    )

    expect(exitCode).toBe(0)
    expect(pulledImages).toEqual([image])
  })

  it("probes the public URL after a remote upgrade", async () => {
    const targetDir = makeTempTargetDir()
    writeRemoteEnv(targetDir)
    const fetchedUrls: string[] = []
    const fetchRecorder: typeof fetch = async (input) => {
      fetchedUrls.push(String(input))
      return new Response(null, { status: 200 })
    }
    const scripted = createScriptedPrompts()

    const exitCode = await runUpgrade(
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
      "start: Pulling ghcr.io/aliasunder/vault-cortex:remote",
      "stop: Image pulled.",
      "start: Waiting for the server to come up",
      "stop: Server is up — health check passed.",
      "start: Checking the public URL (https://vault.example.com/healthz)",
      "stop: Public URL responds — https://vault.example.com/healthz answered from this machine.",
    ])
    expect(scripted.warnings).toEqual([])
  })

  it("keeps a successful remote upgrade at exit 0 when the public URL does not answer", async () => {
    const targetDir = makeTempTargetDir()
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

    const exitCode = await runUpgrade(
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
    expect(scripted.warnings).toEqual([
      "The server is up, but its public URL didn't answer from this machine.\n" +
        "That's expected until HTTPS access is set up — and\n" +
        "some networks keep a server from reaching its own public address even\n" +
        "when other devices can. Once access is set up, check from any device:\n" +
        "  curl https://vault.example.com/healthz",
    ])
  })

  it("refuses a container of another app before downloading the image", async () => {
    const targetDir = makeTempTargetDir()
    writeLocalEnv(targetDir)
    const pulledImages: string[] = []
    const docker: DockerRunner = {
      ...dockerReady,
      lookUpInstallContainer: (instanceName) => ({
        kind: "found",
        container: cliContainer(instanceName, { image: "postgres:16" }),
      }),
      pullImage: (image) => {
        pulledImages.push(image)
        return true
      },
    }
    const scripted = createScriptedPrompts()

    const exitCode = await runUpgrade(
      { dir: targetDir },
      { prompts: scripted.prompts, docker, clipboard: workingClipboard, fetchFn: fetchNever },
    )

    expect(exitCode).toBe(1)
    expect(pulledImages).toEqual([])
    expect(scripted.errors).toEqual([
      `A container named "vault-cortex" runs postgres:16, not Vault Cortex, so this command leaves it alone.\n` +
        "To keep this install's data, rename that container: docker rename vault-cortex <new-name>\n" +
        `Or change INSTANCE_NAME in ${targetDir}/.env: the install then starts on new, empty volumes.`,
    ])
  })

  it("exits 1 when image pull fails", async () => {
    const targetDir = makeTempTargetDir()
    writeLocalEnv(targetDir)
    const dockerPullFails: DockerRunner = {
      ...dockerReady,
      pullImage: () => false,
    }
    const scripted = createScriptedPrompts()

    const exitCode = await runUpgrade(
      { dir: targetDir },
      {
        prompts: scripted.prompts,
        docker: dockerPullFails,
        clipboard: workingClipboard,
        fetchFn: fetchNever,
      },
    )

    expect(exitCode).toBe(1)
    expect(scripted.spinnerMessages).toEqual([
      "start: Pulling ghcr.io/aliasunder/vault-cortex:latest",
      "stop: Image pull failed — see output above.",
    ])
  })

  it("exits 1 when docker run fails", async () => {
    const targetDir = makeTempTargetDir()
    writeLocalEnv(targetDir)
    const dockerRunFails: DockerRunner = {
      ...dockerReady,
      dockerRun: () => false,
    }
    const scripted = createScriptedPrompts()

    const exitCode = await runUpgrade(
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

  it("refuses a port another running container publishes before pulling", async () => {
    const targetDir = makeTempTargetDir()
    writeLocalEnv(targetDir)
    const pulledImages: string[] = []
    const dockerPortTaken: DockerRunner = {
      ...dockerReady,
      pullImage: (image) => {
        pulledImages.push(image)
        return true
      },
      publishedHostPorts: () => [
        {
          hostPort: 8000,
          containerName: "other-app",
          hostAddress: "",
          protocol: "tcp",
          running: true,
        },
      ],
    }
    const scripted = createScriptedPrompts()

    const exitCode = await runUpgrade(
      { dir: targetDir },
      {
        prompts: scripted.prompts,
        docker: dockerPortTaken,
        clipboard: workingClipboard,
        fetchFn: fetchNever,
      },
    )

    expect(exitCode).toBe(1)
    expect(pulledImages).toEqual([])
    expect(scripted.errors).toEqual([
      'Port 8000 is in use — the "other-app" container publishes it, so the server can\'t publish it.\n' +
        "Your current server, if any, is still running.\n" +
        "Free the port, or choose another with:\n" +
        `  npx vault-cortex@latest configure --dir '${targetDir}'\n` +
        "Then run:\n" +
        `  npx vault-cortex@latest upgrade --dir '${targetDir}'`,
    ])
  })

  it("reports success when the health check passes", async () => {
    const targetDir = makeTempTargetDir()
    writeLocalEnv(targetDir)
    const scripted = createScriptedPrompts()

    const exitCode = await runUpgrade(
      { dir: targetDir },
      {
        prompts: scripted.prompts,
        docker: dockerReady,
        clipboard: workingClipboard,
        fetchFn: fetchOk,
      },
    )

    expect(exitCode).toBe(0)
    expect(scripted.spinnerMessages).toEqual([
      "start: Pulling ghcr.io/aliasunder/vault-cortex:latest",
      "stop: Image pulled.",
      "start: Waiting for the server to come up",
      "stop: Server is up — health check passed.",
    ])
    expect(scripted.logs).toEqual([
      "Starting container...",
      "MCP address: http://localhost:8000/mcp",
      "Your vault data, search index, and settings are preserved.",
      authTokenTexts(targetDir).notCopied,
    ])
    expect(scripted.outros).toEqual(["Upgrade complete."])
  })

  it("reports failure when the health check times out", async () => {
    const targetDir = makeTempTargetDir()
    writeLocalEnv(targetDir)
    const scripted = createScriptedPrompts()

    const exitCode = await runOnFakeTimers(() => {
      return runUpgrade(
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
      "start: Pulling ghcr.io/aliasunder/vault-cortex:latest",
      "stop: Image pulled.",
      "start: Waiting for the server to come up",
      "stop: Server did not respond within 2 minutes — check: docker logs vault-cortex",
    ])
  })

  it("uses the PORT from .env for health polling", async () => {
    const targetDir = makeTempTargetDir()
    writeFileSync(
      join(targetDir, ".env"),
      `MCP_AUTH_TOKEN=abc123\nVAULT_PATH=${FIXTURE_VAULT_PATH}\nPORT=9000\nPUBLIC_URL=http://localhost:9000\n`,
    )
    const fetchedUrls: string[] = []
    const fetchRecorder: typeof fetch = async (url) => {
      fetchedUrls.push(String(url))
      return new Response(null, { status: 200 })
    }
    const scripted = createScriptedPrompts()

    const exitCode = await runUpgrade(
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
})

describe("runUpgrade on an install the CLI does not run", () => {
  const LOCAL_GUIDE = "https://github.com/aliasunder/vault-cortex/blob/main/deploy/local/README.md"

  it("refuses a Compose container before the pull, naming the project's folder", async () => {
    const targetDir = makeTempTargetDir()
    writeLocalEnv(targetDir)
    const { docker, calls } = createRecordingDockerHolding({
      container: { installFolder: { managedBy: "compose", path: "/srv/project" } },
    })
    const scripted = createScriptedPrompts()

    const exitCode = await runUpgrade(
      { dir: targetDir },
      { prompts: scripted.prompts, docker, clipboard: workingClipboard, fetchFn: fetchNever },
    )

    expect(exitCode).toBe(1)
    expect(scripted.errors).toEqual([
      `Docker Compose runs this install from /srv/project, so the CLI leaves the server to Compose. Run these with the Compose files and options you started it with:\n` +
        "  docker compose up -d   start the server, or apply a changed .env\n" +
        "  docker compose pull    run this first to upgrade\n" +
        "  docker compose logs    show the server's logs\n" +
        "  docker compose down    stop the server\n" +
        `Setup guide: ${LOCAL_GUIDE}#updating\n` +
        "To have the CLI run it instead: https://github.com/aliasunder/vault-cortex/blob/main/cli/README.md#compose-installs",
    ])
    expect(calls).toEqual(["inspect:vault-cortex"])
  })

  it("refuses a container on other storage before the pull", async () => {
    const targetDir = makeTempTargetDir()
    writeLocalEnv(targetDir)
    const { docker, calls } = createRecordingDockerHolding({ container: { mounts: [] } })
    const scripted = createScriptedPrompts()

    const exitCode = await runUpgrade(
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

  it("warns once beside a Compose file, before it runs a container", async () => {
    const targetDir = makeTempTargetDir()
    writeLocalEnv(targetDir)
    writeFileSync(join(targetDir, "docker-compose.yml"), "services: {}\n")
    const { docker, calls } = createRecordingDockerHolding({ container: undefined })
    const scripted = createScriptedPrompts()
    const warningsAtRun: string[][] = []

    const exitCode = await runUpgrade(
      { dir: targetDir },
      {
        prompts: scripted.prompts,
        docker: {
          ...docker,
          dockerRun: (params) => {
            warningsAtRun.push([...scripted.warnings])
            return docker.dockerRun(params)
          },
        },
        clipboard: workingClipboard,
        fetchFn: fetchOk,
      },
    )

    expect(exitCode).toBe(0)
    const composeFileWarning =
      `${targetDir} holds a Docker Compose file. Starting here makes the CLI run this install, and docker compose up then fails on the container's name or its port.\n` +
      "To go back to Compose, stop the CLI's container first:\n" +
      `  npx vault-cortex@latest down --dir '${targetDir}'`
    expect(warningsAtRun).toEqual([[composeFileWarning]])
    expect(scripted.warnings).toEqual([composeFileWarning])
    expect(calls).toEqual([
      "inspect:vault-cortex",
      "pull:ghcr.io/aliasunder/vault-cortex:latest",
      "inspect:vault-cortex",
      "run:vault-cortex",
    ])
  })

  it("leaves the server alone when Compose took the name over during the pull", async () => {
    const targetDir = makeTempTargetDir()
    writeLocalEnv(targetDir)
    const { docker, calls } = createRecordingDockerHolding({ container: undefined })
    const composeContainer = cliContainer("vault-cortex", {
      installFolder: { managedBy: "compose", path: targetDir },
    })
    const lookUpInstallContainer = vi
      .fn<DockerRunner["lookUpInstallContainer"]>()
      .mockReturnValueOnce({ kind: "none" })
      .mockReturnValueOnce({ kind: "found", container: composeContainer })
    const scripted = createScriptedPrompts()

    const exitCode = await runUpgrade(
      { dir: targetDir },
      {
        prompts: scripted.prompts,
        docker: { ...docker, lookUpInstallContainer },
        clipboard: workingClipboard,
        fetchFn: fetchNever,
      },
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
    expect(calls).toEqual(["pull:ghcr.io/aliasunder/vault-cortex:latest"])
  })

  it("refuses before the pull when Docker can't list its ports, and names upgrade as the next step", async () => {
    const targetDir = makeTempTargetDir()
    writeLocalEnv(targetDir)
    const { docker, calls } = createRecordingDockerHolding({ container: {} })
    const scripted = createScriptedPrompts()

    const exitCode = await runUpgrade(
      { dir: targetDir },
      {
        prompts: scripted.prompts,
        docker: { ...docker, publishedHostPorts: () => undefined },
        clipboard: workingClipboard,
        fetchFn: fetchNever,
      },
    )

    expect(exitCode).toBe(1)
    expect(scripted.errors).toEqual([
      "Docker did not say which ports its containers publish, so the CLI can't tell whether port 8000 is free.\n" +
        "Your current server, if any, is still running.\n" +
        "Check that Docker is working, then run:\n" +
        `  npx vault-cortex@latest upgrade --dir '${targetDir}'`,
    ])
    expect(calls).toEqual(["inspect:vault-cortex"])
  })

  it("names upgrade as the next step when another program holds the port before the pull", async () => {
    vi.mocked(hostPort.isInUse).mockResolvedValueOnce(true).mockResolvedValueOnce(true)
    const targetDir = makeTempTargetDir()
    writeLocalEnv(targetDir)
    const { docker, calls } = createRecordingDockerHolding({ container: {} })
    const scripted = createScriptedPrompts()

    const exitCode = await runOnFakeTimers(() => {
      return runUpgrade(
        { dir: targetDir },
        { prompts: scripted.prompts, docker, clipboard: workingClipboard, fetchFn: fetchNever },
      )
    })

    expect(exitCode).toBe(1)
    expect(scripted.errors).toEqual([
      "Port 8000 is in use — another program on this machine holds it, so the server can't publish it.\n" +
        "Your current server, if any, is still running.\n" +
        "If you just stopped a server, it can take a few seconds to release the port.\n" +
        "Free the port, or choose another with:\n" +
        `  npx vault-cortex@latest configure --dir '${targetDir}'\n` +
        "Then run:\n" +
        `  npx vault-cortex@latest upgrade --dir '${targetDir}'`,
    ])
    expect(calls).toEqual(["inspect:vault-cortex"])
  })
})
