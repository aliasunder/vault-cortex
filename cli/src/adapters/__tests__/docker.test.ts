import { chmodSync, mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { describe, expect, it, onTestFinished, vi } from "vitest"

import {
  buildDockerLogsArgs,
  buildDockerRunArgs,
  classifyDaemonStatus,
  createDockerRunner,
  isContainerNamed,
  isVaultCortexImage,
  LOCAL_IMAGE,
  parseContainerImage,
  parsePublishedHostPorts,
  pollHealth,
  probeHealth,
  REMOTE_IMAGE,
} from "../docker.js"

const okResponse = new Response(null, { status: 200 })
const failResponse = new Response(null, { status: 500 })

/** The container health check: an in-container fetch of /healthz on the container's own port. */
const HEALTH_CMD =
  "node -e \"fetch('http://127.0.0.1:8000/healthz').then(r=>process.exit(r.ok?0:1)).catch(()=>process.exit(1))\""

describe("buildDockerRunArgs", () => {
  it("produces the correct args for local mode", () => {
    const args = buildDockerRunArgs({
      mode: "local",
      instanceName: "vault-cortex",
      envFilePath: "/home/user/vault-cortex/.env",
      port: 8000,
      bindAddress: "127.0.0.1",
      vaultPath: "/home/user/MyVault",
    })

    expect(args).toEqual([
      "run",
      "-d",
      "--name",
      "vault-cortex",
      "--restart",
      "unless-stopped",
      "--env-file",
      "/home/user/vault-cortex/.env",
      "-e",
      "VAULT_PATH=/vault",
      "-e",
      "PORT=8000",
      "-e",
      "HOST=0.0.0.0",
      "-e",
      "INDEX_DB_PATH=/data/index.db",
      "-p",
      "127.0.0.1:8000:8000",
      "--mount",
      "type=bind,src=/home/user/MyVault,dst=/vault",
      "-v",
      "vault-cortex_mcp_data:/data",
      "--health-cmd",
      HEALTH_CMD,
      "--health-interval",
      "15s",
      "--health-timeout",
      "5s",
      "--health-retries",
      "3",
      "--health-start-period",
      "20s",
      "--log-driver",
      "json-file",
      "--log-opt",
      "max-size=10m",
      "--log-opt",
      "max-file=3",
      LOCAL_IMAGE,
    ])
  })

  // Docker reads the --mount value as CSV: a comma would end the field and a
  // bare quote would break it, so such a source is quoted with quotes doubled.
  it.each([
    {
      label: "a plain path, unquoted",
      vaultPath: "/home/user/My Vault",
      mountSpec: "type=bind,src=/home/user/My Vault,dst=/vault",
    },
    {
      label: "a path with a comma, quoted",
      vaultPath: "/home/user/Notes, Work",
      mountSpec: 'type=bind,"src=/home/user/Notes, Work",dst=/vault',
    },
    {
      label: "a path with quotes, quoted with each quote doubled",
      vaultPath: '/home/user/My "Vault"',
      mountSpec: 'type=bind,"src=/home/user/My ""Vault""",dst=/vault',
    },
    {
      label: "a Windows path, unquoted with its backslashes as written",
      vaultPath: "C:\\Users\\you\\MyVault",
      mountSpec: "type=bind,src=C:\\Users\\you\\MyVault,dst=/vault",
    },
  ])("mounts the vault with --mount for $label", ({ vaultPath, mountSpec }) => {
    const args = buildDockerRunArgs({
      mode: "local",
      instanceName: "vault-cortex",
      envFilePath: "/tmp/.env",
      port: 8000,
      bindAddress: "127.0.0.1",
      vaultPath,
    })

    const mountIndex = args.indexOf("--mount")
    expect(args.slice(mountIndex, mountIndex + 2)).toEqual(["--mount", mountSpec])
  })

  it("produces the correct args for remote mode", () => {
    const args = buildDockerRunArgs({
      mode: "remote",
      instanceName: "vault-cortex",
      envFilePath: "/opt/vault-cortex/.env",
      port: 8000,
      bindAddress: "",
    })

    expect(args).toEqual([
      "run",
      "-d",
      "--name",
      "vault-cortex",
      "--restart",
      "unless-stopped",
      "--env-file",
      "/opt/vault-cortex/.env",
      "-e",
      "VAULT_PATH=/vault",
      "-e",
      "PORT=8000",
      "-e",
      "HOST=0.0.0.0",
      "-e",
      "INDEX_DB_PATH=/data/index.db",
      "-p",
      "8000:8000",
      "--hostname",
      "vault-cortex",
      "-v",
      "vault-cortex_vault_data:/vault",
      "-v",
      "vault-cortex_mcp_data:/data",
      "-v",
      "vault-cortex_obsidian_config:/home/obsidian/.config",
      "--health-cmd",
      HEALTH_CMD,
      "--health-interval",
      "15s",
      "--health-timeout",
      "5s",
      "--health-retries",
      "5",
      "--health-start-period",
      "180s",
      "--log-driver",
      "json-file",
      "--log-opt",
      "max-size=10m",
      "--log-opt",
      "max-file=3",
      REMOTE_IMAGE,
    ])
  })

  it.each([
    {
      label: "a custom port on loopback in local mode",
      modeFields: { mode: "local" as const, vaultPath: "/home/user/MyVault" },
      bindAddress: "127.0.0.1",
      port: 9000,
      published: "127.0.0.1:9000:8000",
    },
    {
      label: "a custom port on every IPv4 and IPv6 address when no address is given",
      modeFields: { mode: "remote" as const },
      bindAddress: "",
      port: 9000,
      published: "9000:8000",
    },
    {
      label: "every IPv4 address in remote mode",
      modeFields: { mode: "remote" as const },
      bindAddress: "0.0.0.0",
      port: 8000,
      published: "0.0.0.0:8000:8000",
    },
    {
      label: "every address in local mode",
      modeFields: { mode: "local" as const, vaultPath: "/home/user/MyVault" },
      bindAddress: "0.0.0.0",
      port: 8000,
      published: "0.0.0.0:8000:8000",
    },
    {
      label: "loopback in remote mode",
      modeFields: { mode: "remote" as const },
      bindAddress: "127.0.0.1",
      port: 8000,
      published: "127.0.0.1:8000:8000",
    },
    {
      label: "a bracketed IPv6 address",
      modeFields: { mode: "local" as const, vaultPath: "/home/user/MyVault" },
      bindAddress: "[::1]",
      port: 8000,
      published: "[::1]:8000:8000",
    },
  ])("publishes $label", ({ modeFields, bindAddress, port, published }) => {
    const args = buildDockerRunArgs({
      ...modeFields,
      instanceName: "vault-cortex",
      envFilePath: "/tmp/.env",
      port,
      bindAddress,
    })

    const portIndex = args.indexOf("-p")
    expect(args[portIndex + 1]).toBe(published)
  })

  it("overrides VAULT_PATH so the host path does not leak into the container", () => {
    const args = buildDockerRunArgs({
      mode: "local",
      instanceName: "vault-cortex",
      envFilePath: "/tmp/.env",
      port: 8000,
      bindAddress: "127.0.0.1",
      vaultPath: "/Users/me/My Vault",
    })

    const envOverrideIndex = args.indexOf("VAULT_PATH=/vault")
    expect(envOverrideIndex).toBeGreaterThan(0)
    expect(args[envOverrideIndex - 1]).toBe("-e")
  })

  it("uses compose-prefixed volume names for backward compatibility", () => {
    const localArgs = buildDockerRunArgs({
      mode: "local",
      instanceName: "vault-cortex",
      envFilePath: "/tmp/.env",
      port: 8000,
      bindAddress: "127.0.0.1",
      vaultPath: "/vault",
    })
    expect(localArgs).toContain("vault-cortex_mcp_data:/data")

    const remoteArgs = buildDockerRunArgs({
      mode: "remote",
      instanceName: "vault-cortex",
      envFilePath: "/tmp/.env",
      port: 8000,
      bindAddress: "",
    })
    expect(remoteArgs).toContain("vault-cortex_vault_data:/vault")
    expect(remoteArgs).toContain("vault-cortex_mcp_data:/data")
    expect(remoteArgs).toContain("vault-cortex_obsidian_config:/home/obsidian/.config")
  })

  it("names the container and every volume after a custom instance in local mode", () => {
    const args = buildDockerRunArgs({
      mode: "local",
      instanceName: "work",
      envFilePath: "/home/user/work/.env",
      port: 8001,
      bindAddress: "127.0.0.1",
      vaultPath: "/home/user/WorkVault",
    })

    expect(args).toEqual([
      "run",
      "-d",
      "--name",
      "work",
      "--restart",
      "unless-stopped",
      "--env-file",
      "/home/user/work/.env",
      "-e",
      "VAULT_PATH=/vault",
      "-e",
      "PORT=8000",
      "-e",
      "HOST=0.0.0.0",
      "-e",
      "INDEX_DB_PATH=/data/index.db",
      "-p",
      "127.0.0.1:8001:8000",
      "--mount",
      "type=bind,src=/home/user/WorkVault,dst=/vault",
      "-v",
      "work_mcp_data:/data",
      "--health-cmd",
      HEALTH_CMD,
      "--health-interval",
      "15s",
      "--health-timeout",
      "5s",
      "--health-retries",
      "3",
      "--health-start-period",
      "20s",
      "--log-driver",
      "json-file",
      "--log-opt",
      "max-size=10m",
      "--log-opt",
      "max-file=3",
      LOCAL_IMAGE,
    ])
  })

  it("names the container, hostname and every volume after a custom instance in remote mode", () => {
    const args = buildDockerRunArgs({
      mode: "remote",
      instanceName: "work",
      envFilePath: "/opt/work/.env",
      port: 8001,
      bindAddress: "",
    })

    expect(args).toEqual([
      "run",
      "-d",
      "--name",
      "work",
      "--restart",
      "unless-stopped",
      "--env-file",
      "/opt/work/.env",
      "-e",
      "VAULT_PATH=/vault",
      "-e",
      "PORT=8000",
      "-e",
      "HOST=0.0.0.0",
      "-e",
      "INDEX_DB_PATH=/data/index.db",
      "-p",
      "8001:8000",
      "--hostname",
      "work",
      "-v",
      "work_vault_data:/vault",
      "-v",
      "work_mcp_data:/data",
      "-v",
      "work_obsidian_config:/home/obsidian/.config",
      "--health-cmd",
      HEALTH_CMD,
      "--health-interval",
      "15s",
      "--health-timeout",
      "5s",
      "--health-retries",
      "5",
      "--health-start-period",
      "180s",
      "--log-driver",
      "json-file",
      "--log-opt",
      "max-size=10m",
      "--log-opt",
      "max-file=3",
      REMOTE_IMAGE,
    ])
  })

  it.each([
    {
      label: "local",
      modeFields: { mode: "local" as const, vaultPath: "/home/user/MyVault" },
      vaultMountArgs: ["--mount", "type=bind,src=/home/user/MyVault,dst=/vault"],
      image: LOCAL_IMAGE,
    },
    {
      label: "remote",
      modeFields: { mode: "remote" as const },
      vaultMountArgs: [],
      image: REMOTE_IMAGE,
    },
  ])(
    "rotates the container log at three files of 10 MB in $label mode",
    ({ modeFields, vaultMountArgs, image }) => {
      const args = buildDockerRunArgs({
        ...modeFields,
        instanceName: "vault-cortex",
        envFilePath: "/tmp/.env",
        port: 8000,
        bindAddress: "127.0.0.1",
      })

      const mountIndex = args.indexOf("--mount")
      const mountedArgs = mountIndex === -1 ? [] : args.slice(mountIndex, mountIndex + 2)
      expect(mountedArgs).toEqual(vaultMountArgs)
      expect(args.slice(-7)).toEqual([
        "--log-driver",
        "json-file",
        "--log-opt",
        "max-size=10m",
        "--log-opt",
        "max-file=3",
        image,
      ])
    },
  )

  it("uses longer health check timings in remote mode", () => {
    const args = buildDockerRunArgs({
      mode: "remote",
      instanceName: "vault-cortex",
      envFilePath: "/tmp/.env",
      port: 8000,
      bindAddress: "",
    })

    const retriesIndex = args.indexOf("--health-retries")
    expect(args[retriesIndex + 1]).toBe("5")
    const startPeriodIndex = args.indexOf("--health-start-period")
    expect(args[startPeriodIndex + 1]).toBe("180s")
  })
})

describe("pollHealth", () => {
  it("returns true as soon as the endpoint responds ok", async () => {
    const fetchStub = async (): Promise<Response> => okResponse

    const healthy = await pollHealth(
      { url: "http://127.0.0.1:8000/healthz", timeoutMs: 100, intervalMs: 1 },
      fetchStub,
    )

    expect(healthy).toBe(true)
  })

  it("keeps polling through connection errors until the endpoint comes up", async () => {
    const responses: Array<() => Promise<Response>> = [
      () => Promise.reject(new Error("ECONNREFUSED")),
      () => Promise.resolve(failResponse),
      () => Promise.resolve(okResponse),
    ]
    const fetchStub: typeof fetch = () => {
      const nextResponse = responses.shift()

      if (nextResponse === undefined) throw new Error("fetch called after success")
      return nextResponse()
    }

    const healthy = await pollHealth(
      {
        url: "http://127.0.0.1:8000/healthz",
        timeoutMs: 1_000,
        intervalMs: 1,
      },
      fetchStub,
    )

    expect(healthy).toBe(true)
    expect(responses).toHaveLength(0)
  })

  it("returns false when the endpoint never responds within the timeout", async () => {
    const fetchStub = async (): Promise<Response> => {
      throw new Error("ECONNREFUSED")
    }

    const healthy = await pollHealth(
      { url: "http://127.0.0.1:8000/healthz", timeoutMs: 20, intervalMs: 1 },
      fetchStub,
    )

    expect(healthy).toBe(false)
  })
})

describe("buildDockerLogsArgs", () => {
  it("targets the container with no flags by default", () => {
    expect(buildDockerLogsArgs({ instanceName: "vault-cortex", follow: false })).toEqual([
      "logs",
      "vault-cortex",
    ])
  })

  it("adds --follow when requested", () => {
    expect(buildDockerLogsArgs({ instanceName: "vault-cortex", follow: true })).toEqual([
      "logs",
      "--follow",
      "vault-cortex",
    ])
  })

  it("adds --since with its value when provided", () => {
    expect(
      buildDockerLogsArgs({ instanceName: "vault-cortex", follow: false, since: "10m" }),
    ).toEqual(["logs", "--since", "10m", "vault-cortex"])
  })

  it("combines --follow and --since in flag order", () => {
    expect(
      buildDockerLogsArgs({ instanceName: "vault-cortex", follow: true, since: "2h" }),
    ).toEqual(["logs", "--follow", "--since", "2h", "vault-cortex"])
  })
})

describe("buildDockerLogsArgs with a custom instance", () => {
  it("targets the instance's container", () => {
    expect(buildDockerLogsArgs({ instanceName: "work", follow: true })).toEqual([
      "logs",
      "--follow",
      "work",
    ])
  })
})

describe("classifyDaemonStatus", () => {
  it("classifies a zero exit as running", () => {
    expect(classifyDaemonStatus({ status: 0 })).toBe("running")
  })

  it("classifies a non-zero exit as not-running", () => {
    expect(classifyDaemonStatus({ status: 1 })).toBe("not-running")
  })

  it("classifies a missing docker binary (ENOENT) as not-installed", () => {
    const spawnError = Object.assign(new Error("spawn docker ENOENT"), {
      code: "ENOENT",
    })

    expect(classifyDaemonStatus({ status: null, error: spawnError })).toBe("not-installed")
  })

  it("classifies a spawn timeout as not-running, not not-installed", () => {
    // A timeout also yields status null — only the ENOENT code may mean
    // "not installed"; a wedged daemon must get start guidance, not install.
    const spawnError = Object.assign(new Error("spawnSync docker ETIMEDOUT"), {
      code: "ETIMEDOUT",
    })

    expect(classifyDaemonStatus({ status: null, error: spawnError })).toBe("not-running")
  })
})

describe("parsePublishedHostPorts", () => {
  it("lists each published host port with its container, with or without a leading slash", () => {
    const inspectOutput = [
      "/vault-cortex 8000",
      "/work 8001 9443",
      "podman-app 7000",
      "/no-ports",
      "/runtime-picked ",
      "",
    ].join("\n")

    expect(parsePublishedHostPorts(inspectOutput)).toEqual([
      { hostPort: 8000, containerName: "vault-cortex" },
      { hostPort: 8001, containerName: "work" },
      { hostPort: 9443, containerName: "work" },
      { hostPort: 7000, containerName: "podman-app" },
    ])
  })

  it("counts every port of a published host-port range", () => {
    expect(parsePublishedHostPorts("/ranged 18690-18692\n")).toEqual([
      { hostPort: 18690, containerName: "ranged" },
      { hostPort: 18691, containerName: "ranged" },
      { hostPort: 18692, containerName: "ranged" },
    ])
  })

  it("keeps every container that publishes the same host port", () => {
    const inspectOutput = ["/vault-cortex 8000", "/stopped-test 8000"].join("\n")

    expect(parsePublishedHostPorts(inspectOutput)).toEqual([
      { hostPort: 8000, containerName: "vault-cortex" },
      { hostPort: 8000, containerName: "stopped-test" },
    ])
  })
})

describe("isContainerNamed", () => {
  it.each([
    { label: "Docker's slash-prefixed name", inspectedName: "/2025\n" },
    { label: "Podman's bare name", inspectedName: "2025\n" },
  ])("matches $label", ({ inspectedName }) => {
    expect(isContainerNamed({ inspectedName, instanceName: "2025" })).toBe(true)
  })

  it("rejects a container that inspect found by an ID prefix", () => {
    expect(
      isContainerNamed({ inspectedName: "/remote-boot-relative-index-db\n", instanceName: "2025" }),
    ).toBe(false)
  })
})

describe("parseContainerImage", () => {
  it("reads the image of the container with the exact name", () => {
    expect(
      parseContainerImage({
        inspectOutput: "/work ghcr.io/aliasunder/vault-cortex:remote\n",
        instanceName: "work",
      }),
    ).toBe("ghcr.io/aliasunder/vault-cortex:remote")
  })

  it("returns undefined for a container that inspect found by an ID prefix", () => {
    expect(
      parseContainerImage({
        inspectOutput: "/remote-boot-relative-index-db postgres:16\n",
        instanceName: "2025",
      }),
    ).toBeUndefined()
  })
})

describe("isVaultCortexImage", () => {
  it.each([
    { label: "the local tag on GHCR", image: "ghcr.io/aliasunder/vault-cortex:latest" },
    { label: "the remote tag on GHCR", image: "ghcr.io/aliasunder/vault-cortex:remote" },
    { label: "an untagged GHCR name", image: "ghcr.io/aliasunder/vault-cortex" },
    { label: "a Docker Hub tag", image: "aliasunder/vault-cortex:remote" },
    { label: "a fully named Docker Hub tag", image: "docker.io/aliasunder/vault-cortex:0.54.16" },
    { label: "a digest", image: "ghcr.io/aliasunder/vault-cortex@sha256:0123abcd" },
  ])("accepts $label", ({ image }) => {
    expect(isVaultCortexImage(image)).toBe(true)
  })

  it.each([
    { label: "another image", image: "postgres:16" },
    {
      label: "a repository that only starts with the name",
      image: "aliasunder/vault-cortex-fork:1",
    },
    { label: "another owner's image", image: "ghcr.io/someone/vault-cortex:latest" },
  ])("rejects $label", ({ image }) => {
    expect(isVaultCortexImage(image)).toBe(false)
  })
})

describe("probeHealth", () => {
  it("returns true when the endpoint responds ok", async () => {
    const probeResult = await probeHealth(
      { url: "http://example.test/healthz" },
      async () => okResponse,
    )

    expect(probeResult).toBe(true)
  })

  it("returns false on a non-2xx response", async () => {
    const probeResult = await probeHealth(
      { url: "http://example.test/healthz" },
      async () => failResponse,
    )

    expect(probeResult).toBe(false)
  })

  it("returns false when the fetch throws", async () => {
    const failingFetch: typeof fetch = async () => {
      throw new Error("ECONNREFUSED")
    }

    const probeResult = await probeHealth({ url: "http://example.test/healthz" }, failingFetch)

    expect(probeResult).toBe(false)
  })

  it("passes an abort signal so a black-holed request cannot hang", async () => {
    const seenSignals: (AbortSignal | null | undefined)[] = []
    const recordingFetch: typeof fetch = async (_input, init) => {
      seenSignals.push(init?.signal)
      return okResponse
    }

    await probeHealth({ url: "http://example.test/healthz" }, recordingFetch)

    expect(seenSignals).toHaveLength(1)
    expect(seenSignals[0]).toBeInstanceOf(AbortSignal)
  })
})

describe("pollHealth deadline accuracy", () => {
  it("never sleeps past the deadline after a failed attempt", async () => {
    // timeoutMs 30 with intervalMs 1000: an uncapped pause would resolve
    // after ~1s; the deadline-capped pause resolves in well under 500ms.
    // Real timers with a generous margin — no scheduling internals mocked.
    const startedAt = Date.now()
    const healthy = await pollHealth(
      { url: "http://example.test/healthz", timeoutMs: 30, intervalMs: 1000 },
      async () => failResponse,
    )
    const elapsedMs = Date.now() - startedAt

    expect(healthy).toBe(false)
    expect(elapsedMs).toBeLessThan(500)
  })
})

describe("streamLogs", () => {
  it("removes its ctrl-C keep-alive listener once the stream ends", async () => {
    // A stand-in docker binary on PATH that exits at once with code 3.
    const binDir = mkdtempSync(join(tmpdir(), "vault-cli-docker-"))
    onTestFinished(() => {
      rmSync(binDir, { recursive: true, force: true })
    })
    const fakeDockerPath = join(binDir, "docker")
    writeFileSync(fakeDockerPath, "#!/bin/sh\nexit 3\n")
    chmodSync(fakeDockerPath, 0o755)
    vi.stubEnv("PATH", binDir)
    onTestFinished(() => {
      vi.unstubAllEnvs()
    })
    const sigintListenersBefore = process.listenerCount("SIGINT")

    const logsStream = createDockerRunner().streamLogs({
      instanceName: "vault-cortex",
      follow: false,
    })
    // This count proves the listener existed while the stream ran, so the
    // removal check below cannot pass when no listener was ever added.
    const sigintListenersWhileStreaming = process.listenerCount("SIGINT")
    const exitCode = await logsStream

    expect(sigintListenersWhileStreaming).toBe(sigintListenersBefore + 1)
    expect(exitCode).toBe(3)
    expect(process.listenerCount("SIGINT")).toBe(sigintListenersBefore)
  })
})
