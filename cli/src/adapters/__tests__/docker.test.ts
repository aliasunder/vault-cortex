import { spawnSync } from "node:child_process"
import {
  chmodSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { describe, expect, it, onTestFinished, vi } from "vitest"

// The real child_process functions run; the spy lets a test check the
// command, arguments and options of each spawnSync call.
vi.mock("node:child_process", { spy: true })

import {
  buildDockerLogsArgs,
  buildDockerRunArgs,
  buildEarlierRunLogsArgs,
  classifyDaemonStatus,
  createDockerRunner,
  envFileLabelsName,
  isContainerNamed,
  LOCAL_IMAGE,
  mergeTimestampedLogLines,
  parseFoundContainer,
  parseContainerState,
  parseImageCreatedAt,
  parseInstallContainerLookup,
  parseInspectedContainers,
  parsePublishedHostPorts,
  REMOTE_IMAGE,
} from "../docker.js"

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
      "--label",
      "vault-cortex.install-dir=/home/user/vault-cortex",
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
      "--label",
      "vault-cortex.install-dir=/opt/vault-cortex",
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
      "--label",
      "vault-cortex.install-dir=/home/user/work",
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
      "--label",
      "vault-cortex.install-dir=/opt/work",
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
    expect(classifyDaemonStatus({ status: 0, stderr: "" })).toBe("running")
  })

  it("classifies a non-zero exit with Docker 29's no-daemon text as not-running", () => {
    const stderr =
      "failed to connect to the docker API at unix:///nonexistent.sock; check if the path is correct and if the daemon is running: dial unix /nonexistent.sock: connect: no such file or directory\n"

    expect(classifyDaemonStatus({ status: 1, stderr })).toBe("not-running")
  })

  it("classifies Docker 29's refusal of a user outside the docker group as permission-denied", () => {
    const stderr =
      "permission denied while trying to connect to the docker API at unix:///var/run/docker.sock\n"

    expect(classifyDaemonStatus({ status: 1, stderr })).toBe("permission-denied")
  })

  it("classifies an older engine's socket refusal as permission-denied", () => {
    const stderr =
      "Got Permission Denied while trying to connect to the Docker daemon socket at unix:///var/run/docker.sock\n"

    expect(classifyDaemonStatus({ status: 1, stderr })).toBe("permission-denied")
  })

  it("classifies Docker Desktop's pipe refusal on Windows as permission-denied", () => {
    const stderr = "open //./pipe/docker_engine: Access is denied.\n"

    expect(classifyDaemonStatus({ status: 1, stderr })).toBe("permission-denied")
  })

  it("classifies a missing docker binary (ENOENT) as not-installed", () => {
    const spawnError = Object.assign(new Error("spawn docker ENOENT"), {
      code: "ENOENT",
    })

    expect(classifyDaemonStatus({ status: null, error: spawnError, stderr: "" })).toBe(
      "not-installed",
    )
  })

  it("classifies ENOENT as not-installed even when the error text says permission denied", () => {
    const spawnError = Object.assign(new Error("spawn docker ENOENT: permission denied"), {
      code: "ENOENT",
    })

    expect(
      classifyDaemonStatus({ status: null, error: spawnError, stderr: "permission denied" }),
    ).toBe("not-installed")
  })

  it("classifies a spawn timeout as not-running, not not-installed", () => {
    // A timeout also yields status null — only the ENOENT code may mean
    // "not installed"; a wedged daemon must get start guidance, not install.
    const spawnError = Object.assign(new Error("spawnSync docker ETIMEDOUT"), {
      code: "ETIMEDOUT",
    })

    expect(
      classifyDaemonStatus({ status: null, error: spawnError, stderr: "permission denied" }),
    ).toBe("not-running")
  })
})

describe("parsePublishedHostPorts", () => {
  /** A complete inspect of the containers these lines name, with nothing on stderr. */
  const parseCompleteInspect = (params: {
    containerIds: ReadonlyArray<string>
    lines: ReadonlyArray<string>
  }): ReturnType<typeof parsePublishedHostPorts> => {
    return parsePublishedHostPorts({
      containerIds: params.containerIds,
      exitStatus: 0,
      stdout: `${params.lines.join("\n")}\n`,
      stderr: "",
    })
  }

  const KEPT_LINE = 'aa11 /kept true {"8000/tcp":[{"HostIp":"","HostPort":"8000"}]}'
  const KEPT_PORT = {
    hostPort: 8000,
    containerName: "kept",
    hostAddress: "",
    protocol: "tcp",
    running: true,
  }

  it("lists each binding's host port, address and protocol with its container", () => {
    const publishedPorts = parseCompleteInspect({
      containerIds: ["aa11", "bb22", "cc33"],
      lines: [
        'aa11 /vault-cortex true {"8000/tcp":[{"HostIp":"127.0.0.1","HostPort":"8000"}]}',
        'bb22 /work false {"8000/tcp":[{"HostIp":"","HostPort":"8001"}],"9443/udp":[{"HostIp":"::1","HostPort":"9443"}]}',
        'cc33 podman-app true {"80/tcp":[{"HostIp":"0.0.0.0","HostPort":"7000"}]}',
      ],
    })

    expect(publishedPorts).toEqual([
      {
        hostPort: 8000,
        containerName: "vault-cortex",
        hostAddress: "127.0.0.1",
        protocol: "tcp",
        running: true,
      },
      { hostPort: 8001, containerName: "work", hostAddress: "", protocol: "tcp", running: false },
      {
        hostPort: 9443,
        containerName: "work",
        hostAddress: "::1",
        protocol: "udp",
        running: false,
      },
      {
        hostPort: 7000,
        containerName: "podman-app",
        hostAddress: "0.0.0.0",
        protocol: "tcp",
        running: true,
      },
    ])
  })

  it("counts every port of a published host-port range", () => {
    const publishedPorts = parseCompleteInspect({
      containerIds: ["aa11"],
      lines: ['aa11 /ranged true {"8000/tcp":[{"HostIp":"","HostPort":"18690-18692"}]}'],
    })

    expect(publishedPorts).toEqual([
      { hostPort: 18690, containerName: "ranged", hostAddress: "", protocol: "tcp", running: true },
      { hostPort: 18691, containerName: "ranged", hostAddress: "", protocol: "tcp", running: true },
      { hostPort: 18692, containerName: "ranged", hostAddress: "", protocol: "tcp", running: true },
    ])
  })

  it("keeps every container that publishes the same host port", () => {
    const publishedPorts = parseCompleteInspect({
      containerIds: ["aa11", "bb22"],
      lines: [KEPT_LINE, 'bb22 /stopped-test false {"8000/tcp":[{"HostIp":"","HostPort":"8000"}]}'],
    })

    expect(publishedPorts).toEqual([
      KEPT_PORT,
      {
        hostPort: 8000,
        containerName: "stopped-test",
        hostAddress: "",
        protocol: "tcp",
        running: false,
      },
    ])
  })

  it("accounts for a container whose bindings print as {} or null, with no port", () => {
    const publishedPorts = parseCompleteInspect({
      containerIds: ["bb22", "cc33", "aa11"],
      lines: ["bb22 /empty-bindings true {}", "cc33 /null-bindings false null", KEPT_LINE],
    })

    expect(publishedPorts).toEqual([KEPT_PORT])
  })

  it("lists no port for a binding whose host port the runtime picks", () => {
    const publishedPorts = parseCompleteInspect({
      containerIds: ["aa11"],
      lines: ['aa11 /runtime-picked true {"8000/tcp":[{"HostIp":"127.0.0.1","HostPort":""}]}'],
    })

    expect(publishedPorts).toEqual([])
  })

  it("skips a key that names no protocol and a binding without string HostIp and HostPort", () => {
    const oddShapesLine = [
      'aa11 /odd-shapes true {"8000":[{"HostIp":"","HostPort":"8000"}],',
      '"8001/tcp":[{"HostIP":"","HostPort":"8001"},{"HostIp":"","HostPort":8002}],',
      '"8003/tcp":{"HostIp":"","HostPort":"8003"},',
      '"8004/tcp":[{"HostIp":"","HostPort":"8004"}]}',
    ].join("")

    expect(parseCompleteInspect({ containerIds: ["aa11"], lines: [oddShapesLine] })).toEqual([
      {
        hostPort: 8004,
        containerName: "odd-shapes",
        hostAddress: "",
        protocol: "tcp",
        running: true,
      },
    ])
  })

  it.each([
    {
      label: "Docker's line for a container removed since the listing",
      exitStatus: 1,
      stderr: "Error response from daemon: No such container: bb22\n",
    },
    {
      label: "Podman's line for a container removed since the listing",
      exitStatus: 125,
      stderr: 'Error: no such container "bb22"\n',
    },
    {
      label: "Podman's line without its prefix, after its docker wrapper's notice",
      exitStatus: 125,
      stderr:
        "Emulate Docker CLI using podman. Create /etc/containers/nodocker to quiet msg.\n" +
        'no such container "bb22"\n',
    },
  ])("keeps the other containers' ports beside $label", ({ exitStatus, stderr }) => {
    const publishedPorts = parsePublishedHostPorts({
      containerIds: ["aa11", "bb22"],
      exitStatus,
      stdout: `${KEPT_LINE}\n`,
      stderr,
    })

    expect(publishedPorts).toEqual([KEPT_PORT])
  })

  it("lists no port when every listed container was removed since the listing", () => {
    const publishedPorts = parsePublishedHostPorts({
      containerIds: ["aa11", "bb22"],
      exitStatus: 125,
      stdout: "\n",
      stderr: 'no such container "bb22"\nError: no such container "aa11"\n',
    })

    expect(publishedPorts).toEqual([])
  })

  it("reads complete output beside Docker's warning about its config file", () => {
    const publishedPorts = parsePublishedHostPorts({
      containerIds: ["aa11"],
      exitStatus: 0,
      stdout: `${KEPT_LINE}\n`,
      stderr: "WARNING: Error loading config file: /home/you/.docker/config.json: EOF\n",
    })

    expect(publishedPorts).toEqual([KEPT_PORT])
  })

  it.each([
    {
      label: "a listed container has no line and no removal line",
      exitStatus: 0,
      stdout: `${KEPT_LINE}\n`,
      stderr: "",
    },
    {
      label: "a daemon error leaves a listed container unread",
      exitStatus: 1,
      stdout: `${KEPT_LINE}\n`,
      stderr: "Error response from daemon: context deadline exceeded\n",
    },
    {
      label: "the removal line names a container that was not listed",
      exitStatus: 1,
      stdout: `${KEPT_LINE}\n`,
      stderr: "Error response from daemon: No such container: cc33\n",
    },
    {
      label: "a line names a container that was not listed",
      exitStatus: 0,
      stdout: `${KEPT_LINE}\ncc33 /unlisted true {}\n`,
      stderr: "",
    },
    {
      label: "one listed container prints twice and the other not at all",
      exitStatus: 0,
      stdout: `${KEPT_LINE}\n${KEPT_LINE}\n`,
      stderr: "",
    },
    {
      label: "a listed container both prints and is named as removed",
      exitStatus: 1,
      stdout: `${KEPT_LINE}\nbb22 /other true {}\n`,
      stderr: "Error response from daemon: No such container: bb22\n",
    },
    {
      label: "a line's bindings are cut short",
      exitStatus: 0,
      stdout: `${KEPT_LINE}\nbb22 /cut true {"8000/tcp":[{"HostIp":"","HostPort":"8001"}\n`,
      stderr: "",
    },
    {
      label: "a line has no running flag",
      exitStatus: 0,
      stdout: `${KEPT_LINE}\nbb22 /old-template {}\n`,
      stderr: "",
    },
    {
      label: "the exit status is neither success nor a removed container's",
      exitStatus: 2,
      stdout: `${KEPT_LINE}\nbb22 /other true {}\n`,
      stderr: "",
    },
    {
      label: "a signal ended docker",
      exitStatus: null,
      stdout: `${KEPT_LINE}\nbb22 /other true {}\n`,
      stderr: "",
    },
  ])("gives no answer when $label", ({ exitStatus, stdout, stderr }) => {
    expect(
      parsePublishedHostPorts({ containerIds: ["aa11", "bb22"], exitStatus, stdout, stderr }),
    ).toBeUndefined()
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

describe("parseFoundContainer", () => {
  it("reads the image and ID of the container with the exact name", () => {
    expect(
      parseFoundContainer({
        inspectOutput: "/work ghcr.io/aliasunder/vault-cortex:remote 3f9c2b\n",
        instanceName: "work",
      }),
    ).toEqual({ id: "3f9c2b", image: "ghcr.io/aliasunder/vault-cortex:remote" })
  })

  it("returns undefined for a container that inspect found by an ID prefix", () => {
    expect(
      parseFoundContainer({
        inspectOutput: "/remote-boot-relative-index-db postgres:16 2025ab\n",
        instanceName: "2025",
      }),
    ).toBeUndefined()
  })

  it("returns undefined when the output has no ID", () => {
    expect(
      parseFoundContainer({ inspectOutput: "/work postgres:16\n", instanceName: "work" }),
    ).toBeUndefined()
  })
})

/**
 * Puts a stand-in docker binary with the given sh body first, and only, on
 * PATH, and returns the folder it is in.
 */
const installFakeDocker = (scriptBody: string): string => {
  const binDir = mkdtempSync(join(tmpdir(), "vault-cli-docker-"))
  onTestFinished(() => {
    rmSync(binDir, { recursive: true, force: true })
  })
  const fakeDockerPath = join(binDir, "docker")
  writeFileSync(fakeDockerPath, `#!/bin/sh\n${scriptBody}\n`)
  chmodSync(fakeDockerPath, 0o755)
  vi.stubEnv("PATH", binDir)
  onTestFinished(() => {
    vi.unstubAllEnvs()
  })
  return binDir
}

describe("streamLogs", () => {
  it("removes its ctrl-C keep-alive listener once the stream ends", async () => {
    installFakeDocker("exit 3")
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

describe("publishedHostPorts", () => {
  const PORTS_FORMAT = "{{.Id}} {{.Name}} {{.State.Running}} {{json .HostConfig.PortBindings}}"

  it("asks docker for every container's full ID, then each one's ports, with a 30-second limit", () => {
    installFakeDocker(
      [
        'if [ "$2" = "ls" ]; then echo aa11; echo bb22; exit 0; fi',
        "echo 'aa11 /one true {}'; echo 'bb22 /two false null'",
      ].join("\n"),
    )
    vi.mocked(spawnSync).mockClear()

    expect(createDockerRunner().publishedHostPorts()).toEqual([])
    expect(vi.mocked(spawnSync)).toHaveBeenCalledTimes(2)
    expect(vi.mocked(spawnSync)).toHaveBeenNthCalledWith(
      1,
      "docker",
      ["container", "ls", "-aq", "--no-trunc"],
      { encoding: "utf8", timeout: 30_000 },
    )
    expect(vi.mocked(spawnSync)).toHaveBeenNthCalledWith(
      2,
      "docker",
      ["container", "inspect", "--format", PORTS_FORMAT, "aa11", "bb22"],
      { encoding: "utf8", maxBuffer: 16 * 1024 * 1024, timeout: 30_000 },
    )
  })

  it("answers undefined when docker cannot list the containers", () => {
    installFakeDocker("exit 1")

    expect(createDockerRunner().publishedHostPorts()).toBeUndefined()
  })

  it("answers an empty list, with no inspect, on a machine with no containers", () => {
    installFakeDocker('if [ "$2" = "ls" ]; then exit 0; fi\nexit 9')

    expect(createDockerRunner().publishedHostPorts()).toEqual([])
  })

  it("answers undefined when the inspect outlasts its limit, though it printed every container", () => {
    installFakeDocker('if [ "$2" = "ls" ]; then echo aa11; exit 0; fi')
    vi.mocked(spawnSync)
      .mockImplementationOnce(() => {
        return { pid: 1, output: [], stdout: "aa11\n", stderr: "", status: 0, signal: null }
      })
      .mockImplementationOnce(() => {
        return {
          pid: 2,
          output: [],
          stdout: "aa11 /one true {}\n",
          stderr: "",
          status: 0,
          signal: null,
          error: new Error("spawnSync docker ETIMEDOUT"),
        }
      })

    expect(createDockerRunner().publishedHostPorts()).toBeUndefined()
  })

  it("keeps the ports inspect printed when it exits 1 for a container removed after the listing", () => {
    installFakeDocker(
      [
        'if [ "$2" = "ls" ]; then echo aa11; echo bb22; exit 0; fi',
        'echo \'aa11 /kept true {"8000/tcp":[{"HostIp":"","HostPort":"8000"}]}\'',
        "echo 'Error response from daemon: No such container: bb22' >&2",
        "exit 1",
      ].join("\n"),
    )

    expect(createDockerRunner().publishedHostPorts()).toEqual([
      { hostPort: 8000, containerName: "kept", hostAddress: "", protocol: "tcp", running: true },
    ])
  })

  it("reads a ports inspect larger than Node's 1 MiB default buffer", () => {
    // 600 containers of about 2 KB each, which is past 1 MiB, then the one
    // that publishes a port.
    const fillerFields = `/filler false {"${"9".repeat(2_000)}/tcp":null}`
    installFakeDocker(
      [
        "count=0",
        'if [ "$2" = "ls" ]; then',
        '  while [ "$count" -lt 600 ]; do echo "filler-$count"; count=$((count + 1)); done',
        "  echo aa11; exit 0",
        "fi",
        `while [ "$count" -lt 600 ]; do echo "filler-$count "'${fillerFields}'; count=$((count + 1)); done`,
        'echo \'aa11 /kept true {"8000/tcp":[{"HostIp":"","HostPort":"8000"}]}\'',
      ].join("\n"),
    )

    expect(createDockerRunner().publishedHostPorts()).toEqual([
      { hostPort: 8000, containerName: "kept", hostAddress: "", protocol: "tcp", running: true },
    ])
  })
})

describe("the start wait's docker reads", () => {
  it("reads the container state docker prints", async () => {
    installFakeDocker('echo "true 2 2026-12-19T14:33:43.629243585Z 2026-12-19T14:33:42.1Z"')

    const containerState = await createDockerRunner().containerState({
      instanceName: "vault-cortex",
      timeoutMs: 5_000,
    })

    expect(containerState).toEqual({
      running: true,
      restartCount: 2,
      startedAt: "2026-12-19T14:33:43.629243585Z",
      finishedAt: "2026-12-19T14:33:42.1Z",
    })
  })

  it("asks docker for the run state by Status, with the last run's end", async () => {
    // The stand-in writes each argument it receives on its own line to an
    // args file in its folder.
    const binDir = installFakeDocker(
      'printf "%s\\n" "$@" > "${0%/*}/args"\necho "true 0 2026-12-19T14:00:00Z 0001-01-01T00:00:00Z"',
    )

    await createDockerRunner().containerState({ instanceName: "work", timeoutMs: 5_000 })

    expect(readFileSync(join(binDir, "args"), "utf8")).toBe(
      "container\n" +
        "inspect\n" +
        "--format\n" +
        '{{eq .State.Status "running"}} {{.RestartCount}} {{.State.StartedAt}} {{.State.FinishedAt}}\n' +
        "work\n",
    )
  })

  it("reads the earlier run's lines from both streams in time order", async () => {
    // stdout holds the later line, so only a merge by time puts "first" first.
    installFakeDocker(
      'echo "2026-12-19T14:33:40.2Z second"\necho "2026-12-19T14:33:40.1Z first" >&2',
    )

    const reasonLines = await createDockerRunner().earlierRunLogLines({
      instanceName: "vault-cortex",
      until: "2026-12-19T14:33:43Z",
      timeoutMs: 5_000,
    })

    expect(reasonLines).toEqual(["first", "second"])
  })

  it("answers undefined for both reads when docker exits non-zero", async () => {
    installFakeDocker('echo "true 2 2026-12-19T14:33:43Z 2026-12-19T14:33:42Z"\nexit 1')
    const dockerRunner = createDockerRunner()

    const containerState = await dockerRunner.containerState({
      instanceName: "vault-cortex",
      timeoutMs: 5_000,
    })
    const reasonLines = await dockerRunner.earlierRunLogLines({
      instanceName: "vault-cortex",
      until: "2026-12-19T14:33:43Z",
      timeoutMs: 5_000,
    })

    expect(containerState).toBeUndefined()
    expect(reasonLines).toBeUndefined()
  })

  it("answers undefined for both reads when docker outlasts the time limit", async () => {
    // PATH holds only the stand-in, so sleep is named by its full path; exec
    // replaces the shell, so the kill on timeout reaches the sleeping process.
    installFakeDocker('echo "true 2 2026-12-19T14:33:43Z 2026-12-19T14:33:42Z"\nexec /bin/sleep 5')
    const dockerRunner = createDockerRunner()

    const containerState = await dockerRunner.containerState({
      instanceName: "vault-cortex",
      timeoutMs: 200,
    })
    const reasonLines = await dockerRunner.earlierRunLogLines({
      instanceName: "vault-cortex",
      until: "2026-12-19T14:33:43Z",
      timeoutMs: 200,
    })

    expect(containerState).toBeUndefined()
    expect(reasonLines).toBeUndefined()
  })
})

describe("buildEarlierRunLogsArgs", () => {
  it("asks for timestamped lines before the run start, with a tail long enough for a whole boot", () => {
    expect(
      buildEarlierRunLogsArgs({ instanceName: "work", until: "2026-12-19T14:33:43.629243585Z" }),
    ).toEqual([
      "logs",
      "--timestamps",
      "--until",
      "2026-12-19T14:33:43.629243585Z",
      "--tail",
      "1000",
      "work",
    ])
  })
})

describe("parseContainerState", () => {
  it("reads the running flag, restart count, run start and last run end", () => {
    expect(
      parseContainerState("true 2 2026-12-19T14:33:43.629243585Z 2026-12-19T14:33:42.1Z\n"),
    ).toEqual({
      running: true,
      restartCount: 2,
      startedAt: "2026-12-19T14:33:43.629243585Z",
      finishedAt: "2026-12-19T14:33:42.1Z",
    })
  })

  it("reads a container waiting to restart", () => {
    expect(parseContainerState("false 1 2026-12-19T14:00:00Z 2026-12-19T14:00:01Z")).toEqual({
      running: false,
      restartCount: 1,
      startedAt: "2026-12-19T14:00:00Z",
      finishedAt: "2026-12-19T14:00:01Z",
    })
  })

  it.each([
    { label: "empty output", inspectOutput: "" },
    {
      label: "a running flag that is not a boolean",
      inspectOutput: "yes 1 2026-12-19T14:00:00Z 2026-12-19T13:59:00Z",
    },
    {
      label: "a count that is not a number",
      inspectOutput: "true <no value> 2026-12-19T14:00:00Z 2026-12-19T13:59:00Z",
    },
    { label: "no run start", inspectOutput: "true 1" },
    { label: "no run end", inspectOutput: "true 1 2026-12-19T14:00:00Z" },
  ])("returns undefined for $label", ({ inspectOutput }) => {
    expect(parseContainerState(inspectOutput)).toBeUndefined()
  })
})

describe("mergeTimestampedLogLines", () => {
  it("interleaves the two streams in time order and drops the timestamps", () => {
    expect(
      mergeTimestampedLogLines({
        stdout:
          "2026-12-19T14:33:40.1Z [vault-cortex] VAULT_PATH=/vault\n" +
          "2026-12-19T14:33:42.5Z s6-rc: info: service init-check-auth: stopping\n",
        stderr:
          "2026-12-19T14:33:40.45Z [obsidian-sync] Login failed\n" +
          "2026-12-19T14:33:41Z [obsidian-sync] ERROR: could not log in\n",
      }),
    ).toEqual([
      "[vault-cortex] VAULT_PATH=/vault",
      "[obsidian-sync] Login failed",
      "[obsidian-sync] ERROR: could not log in",
      "s6-rc: info: service init-check-auth: stopping",
    ])
  })

  it("orders a shorter fraction by its value, not its length", () => {
    expect(
      mergeTimestampedLogLines({
        stdout: "2026-12-19T14:33:40.5Z later\n",
        stderr: "2026-12-19T14:33:40.45Z earlier\n",
      }),
    ).toEqual(["earlier", "later"])
  })

  it("drops lines without a timestamp, such as the empty line after the last newline", () => {
    expect(mergeTimestampedLogLines({ stdout: "no timestamp here\n", stderr: "" })).toEqual([])
  })
})

/** One line in the shape the list template prints, as Docker 29 printed it for these settings. */
const inspectedLine = (fields: {
  name: string
  image: string
  status: string | null
  ports: unknown
  labels: unknown
  mounts: unknown
}): string => JSON.stringify(fields)

const CLI_LOCAL_LINE = inspectedLine({
  name: "/work",
  image: "ghcr.io/aliasunder/vault-cortex:latest",
  status: "running",
  ports: { "8000/tcp": [{ HostIp: "127.0.0.1", HostPort: "8001" }] },
  labels: { "vault-cortex.install-dir": "/Users/Jane Doe/vaults/work" },
  mounts: [
    { Type: "bind", Source: "/Users/Jane Doe/Notes", Destination: "/vault" },
    { Type: "volume", Name: "work_mcp_data", Destination: "/data" },
  ],
})

const COMPOSE_REMOTE_LINE = inspectedLine({
  name: "/vault-cortex",
  image: "ghcr.io/aliasunder/vault-cortex:v1.7.3-remote",
  status: "exited",
  ports: { "8000/tcp": [{ HostIp: "", HostPort: "8000" }] },
  labels: { "com.docker.compose.project.working_dir": "/srv/vault-cortex" },
  mounts: [{ Type: "volume", Name: "vault-cortex_vault_data", Destination: "/vault" }],
})

const FOREIGN_LINE = inspectedLine({
  name: "/postgres",
  image: "postgres:17",
  status: "running",
  ports: null,
  labels: null,
  mounts: [{ Type: "volume", Name: "app_mcp_data", Destination: "/var/lib/postgresql/data" }],
})

const CLI_LOCAL_CONTAINER = {
  name: "work",
  image: "ghcr.io/aliasunder/vault-cortex:latest",
  state: "running",
  hostPort: 8001,
  installFolder: { managedBy: "cli", path: "/Users/Jane Doe/vaults/work" },
  mounts: [
    { type: "bind", name: "", destination: "/vault" },
    { type: "volume", name: "work_mcp_data", destination: "/data" },
  ],
}

const FOREIGN_CONTAINER = {
  name: "postgres",
  image: "postgres:17",
  state: "running",
  hostPort: undefined,
  installFolder: undefined,
  mounts: [{ type: "volume", name: "app_mcp_data", destination: "/var/lib/postgresql/data" }],
}

describe("parseInspectedContainers", () => {
  it("reads every container, whatever its image, with its folder and manager, port and mounts", () => {
    const inspectOutput = [CLI_LOCAL_LINE, COMPOSE_REMOTE_LINE, FOREIGN_LINE].join("\n")

    expect(parseInspectedContainers(inspectOutput)).toEqual([
      CLI_LOCAL_CONTAINER,
      {
        name: "vault-cortex",
        image: "ghcr.io/aliasunder/vault-cortex:v1.7.3-remote",
        state: "stopped",
        hostPort: 8000,
        installFolder: { managedBy: "compose", path: "/srv/vault-cortex" },
        mounts: [{ type: "volume", name: "vault-cortex_vault_data", destination: "/vault" }],
      },
      FOREIGN_CONTAINER,
    ])
  })

  it("prefers the CLI's folder label over Compose's, and names the CLI as the manager", () => {
    const inspectOutput = inspectedLine({
      name: "/work",
      image: LOCAL_IMAGE,
      status: "running",
      ports: {},
      labels: {
        "vault-cortex.install-dir": "/cli/folder",
        "com.docker.compose.project.working_dir": "/compose/folder",
      },
      mounts: [],
    })

    expect(
      parseInspectedContainers(inspectOutput).map((container) => container.installFolder),
    ).toEqual([{ managedBy: "cli", path: "/cli/folder" }])
  })

  it("gives no port for a random host port and no folder for an empty label", () => {
    const inspectOutput = inspectedLine({
      name: "/work",
      image: LOCAL_IMAGE,
      status: "created",
      ports: { "8000/tcp": [{ HostIp: "", HostPort: "" }] },
      labels: { "vault-cortex.install-dir": "" },
      mounts: null,
    })

    expect(parseInspectedContainers(inspectOutput)).toEqual([
      {
        name: "work",
        image: LOCAL_IMAGE,
        state: "stopped",
        hostPort: undefined,
        installFolder: undefined,
        mounts: [],
      },
    ])
  })

  it("gives the first port of a published range, and none for a port other than the server's", () => {
    const inspectOutput = [
      inspectedLine({
        name: "/ranged",
        image: LOCAL_IMAGE,
        status: "running",
        ports: { "8000/tcp": [{ HostIp: "", HostPort: "8005-8010" }] },
        labels: {},
        mounts: [],
      }),
      inspectedLine({
        name: "/other-port",
        image: LOCAL_IMAGE,
        status: "running",
        ports: { "9000/tcp": [{ HostIp: "", HostPort: "9000" }] },
        labels: {},
        mounts: [],
      }),
    ].join("\n")

    expect(
      parseInspectedContainers(inspectOutput).map((container) => [
        container.name,
        container.hostPort,
      ]),
    ).toEqual([
      ["ranged", 8005],
      ["other-port", undefined],
    ])
  })

  it("gives a later binding's port when the first binding's host port is random", () => {
    // Docker 29 printed these bindings for `-p 8000 -p 127.0.0.1:8001:8000`.
    const inspectOutput = inspectedLine({
      name: "/work",
      image: LOCAL_IMAGE,
      status: "running",
      ports: {
        "8000/tcp": [
          { HostIp: "", HostPort: "" },
          { HostIp: "127.0.0.1", HostPort: "8001" },
        ],
      },
      labels: {},
      mounts: [],
    })

    expect(parseInspectedContainers(inspectOutput).map((container) => container.hostPort)).toEqual([
      8001,
    ])
  })

  it("skips lines that are not the template's JSON object", () => {
    const inspectOutput = [
      "/work ghcr.io/aliasunder/vault-cortex:latest id",
      "{}",
      CLI_LOCAL_LINE,
    ].join("\n")

    expect(parseInspectedContainers(inspectOutput).map((container) => container.name)).toEqual([
      "work",
    ])
  })

  it.each([
    { label: "running", status: "running", state: "running" },
    { label: "restarting", status: "restarting", state: "restarting" },
    { label: "exited", status: "exited", state: "stopped" },
    { label: "created", status: "created", state: "stopped" },
    { label: "paused", status: "paused", state: "stopped" },
    { label: "dead", status: "dead", state: "stopped" },
  ])("reads Docker's $label status as $state", ({ status, state }) => {
    const inspectOutput = inspectedLine({
      name: "/work",
      image: LOCAL_IMAGE,
      status,
      ports: {},
      labels: {},
      mounts: [],
    })

    expect(parseInspectedContainers(inspectOutput).map((container) => container.state)).toEqual([
      state,
    ])
  })
})

describe("parseInstallContainerLookup", () => {
  /** What the lookup template prints: the ID beside the list template's object. */
  const lookupLine = (id: unknown, inspectedContainerLine: string): string => {
    return `{"id":${JSON.stringify(id)},"container":${inspectedContainerLine}}`
  }

  it("reads the container's ID beside what the list template reads", () => {
    expect(
      parseInstallContainerLookup({
        exitStatus: 0,
        stdout: `${lookupLine("3f9c0a", CLI_LOCAL_LINE)}\n`,
        stderr: "",
        instanceName: "work",
      }),
    ).toEqual({ kind: "found", container: { ...CLI_LOCAL_CONTAINER, id: "3f9c0a" } })
  })

  it("reads a Compose container's manager from Compose's label", () => {
    expect(
      parseInstallContainerLookup({
        exitStatus: 0,
        stdout: lookupLine("7b21", COMPOSE_REMOTE_LINE),
        stderr: "",
        instanceName: "vault-cortex",
      }),
    ).toEqual({
      kind: "found",
      container: {
        id: "7b21",
        name: "vault-cortex",
        image: "ghcr.io/aliasunder/vault-cortex:v1.7.3-remote",
        state: "stopped",
        hostPort: 8000,
        installFolder: { managedBy: "compose", path: "/srv/vault-cortex" },
        mounts: [{ type: "volume", name: "vault-cortex_vault_data", destination: "/vault" }],
      },
    })
  })

  it.each([
    { label: "Docker's not-found error", stderr: "Error: No such container: work\n" },
    { label: "Docker's not-found object error", stderr: "Error: No such object: work\n" },
    { label: "Podman's not-found error", stderr: 'Error: no such container "work"\n' },
    {
      label: "Docker's error for a name that starts several container IDs",
      stderr: "Error response from daemon: multiple IDs found with provided prefix: work\n",
    },
  ])("reads $label as no container", ({ stderr }) => {
    expect(
      parseInstallContainerLookup({ exitStatus: 1, stdout: "", stderr, instanceName: "work" }),
    ).toEqual({
      kind: "none",
    })
  })

  it("gives unknown for any other failed inspect", () => {
    expect(
      parseInstallContainerLookup({
        exitStatus: 1,
        stdout: "",
        stderr: "Cannot connect to the Docker daemon at unix:///var/run/docker.sock.\n",
        instanceName: "work",
      }),
    ).toEqual({ kind: "unknown" })
  })

  it("gives unknown for output that is not the template's JSON", () => {
    expect(
      parseInstallContainerLookup({
        exitStatus: 0,
        stdout: "/work ghcr.io/x 3f9c\n",
        stderr: "",
        instanceName: "work",
      }),
    ).toEqual({ kind: "unknown" })
  })

  it.each([
    {
      label: "a status that is not text",
      stdout: lookupLine(
        "3f9c0a",
        inspectedLine({
          name: "/work",
          image: LOCAL_IMAGE,
          status: null,
          ports: {},
          labels: {},
          mounts: [],
        }),
      ),
    },
    { label: "an ID that is not text", stdout: lookupLine(null, CLI_LOCAL_LINE) },
    { label: "no container object", stdout: JSON.stringify({ id: "3f9c0a" }) },
  ])("gives unknown for the template's JSON with $label", ({ stdout }) => {
    expect(
      parseInstallContainerLookup({ exitStatus: 0, stdout, stderr: "", instanceName: "work" }),
    ).toEqual({ kind: "unknown" })
  })

  it("reads a container printed under another name as no container, since Docker matched an ID prefix", () => {
    expect(
      parseInstallContainerLookup({
        exitStatus: 0,
        stdout: lookupLine("cafe0123", CLI_LOCAL_LINE),
        stderr: "",
        instanceName: "cafe",
      }),
    ).toEqual({ kind: "none" })
  })
})

describe("lookUpInstallContainer", () => {
  it("gives unknown for a docker that times out", () => {
    vi.mocked(spawnSync).mockClear()
    vi.mocked(spawnSync).mockImplementationOnce(() => {
      return {
        pid: 0,
        output: [],
        stdout: "",
        stderr: "",
        status: null,
        signal: "SIGTERM",
        error: new Error("spawnSync docker ETIMEDOUT"),
      }
    })

    expect(createDockerRunner().lookUpInstallContainer("work")).toEqual({ kind: "unknown" })
  })

  it("asks docker for the named container in the lookup template, with a 30-second limit", () => {
    installFakeDocker("echo 'Error: No such container: work' >&2; exit 1")
    vi.mocked(spawnSync).mockClear()

    const lookup = createDockerRunner().lookUpInstallContainer("work")

    expect(lookup).toEqual({ kind: "none" })
    expect(vi.mocked(spawnSync)).toHaveBeenCalledTimes(1)
    expect(vi.mocked(spawnSync)).toHaveBeenCalledWith(
      "docker",
      [
        "container",
        "inspect",
        "--format",
        // The bare {{.Id}}, which Podman rewrites to its ID field; {{json .Id}} fails there.
        '{"id":"{{.Id}}","container":{"name":{{json .Name}},"image":{{json .Config.Image}},' +
          '"status":{{json .State.Status}},"ports":{{json .HostConfig.PortBindings}},' +
          '"labels":{{json .Config.Labels}},"mounts":{{json .Mounts}}}}',
        "work",
      ],
      { encoding: "utf8", maxBuffer: 16 * 1024 * 1024, timeout: 30_000 },
    )
  })
})

describe("parseImageCreatedAt", () => {
  it("reads the quoted creation time", () => {
    expect(parseImageCreatedAt('"2026-12-11T20:04:31.123456789Z"\n')).toBe(
      "2026-12-11T20:04:31.123456789Z",
    )
  })

  it("reads output that is not a quoted time as undefined", () => {
    expect(parseImageCreatedAt("2026-12-11 20:04:31 +0000 UTC\n")).toBeUndefined()
  })
})

describe("imageCreatedAt", () => {
  it("reads a missing image as undefined", () => {
    installFakeDocker(
      "echo 'Error: No such image: ghcr.io/aliasunder/vault-cortex:latest' >&2; exit 1",
    )

    expect(createDockerRunner().imageCreatedAt(LOCAL_IMAGE)).toBeUndefined()
  })

  it("asks docker for the image's creation time in JSON", () => {
    installFakeDocker(`echo '"2026-12-11T20:04:31Z"'`)
    vi.mocked(spawnSync).mockClear()

    const createdAt = createDockerRunner().imageCreatedAt(LOCAL_IMAGE)

    expect(createdAt).toBe("2026-12-11T20:04:31Z")
    expect(vi.mocked(spawnSync)).toHaveBeenCalledWith(
      "docker",
      ["image", "inspect", "--format", "{{json .Created}}", LOCAL_IMAGE],
      { encoding: "utf8", timeout: 30_000 },
    )
  })
})

describe("envFileLabelsName", () => {
  it("finds a path among one container's comma-joined env files", () => {
    expect(
      envFileLabelsName({
        inspectOutput: "/srv/other/.env,/srv/vault-cortex/.env\n",
        envFilePaths: ["/srv/vault-cortex/.env"],
      }),
    ).toBe(true)
  })

  it("finds a path on the second container's line", () => {
    expect(
      envFileLabelsName({
        inspectOutput: "/srv/other/.env\n/srv/vault-cortex/.env\n",
        envFilePaths: ["/srv/vault-cortex/.env"],
      }),
    ).toBe(true)
  })

  it("finds a path whose folder name holds a comma", () => {
    expect(
      envFileLabelsName({
        inspectOutput: "/srv/shared.env,/srv/notes, work/.env\n",
        envFilePaths: ["/srv/notes, work/.env"],
      }),
    ).toBe(true)
  })

  it("finds none when a label only ends with the path", () => {
    expect(
      envFileLabelsName({
        inspectOutput: "/old/srv/vault-cortex/.env\n",
        envFilePaths: ["/srv/vault-cortex/.env"],
      }),
    ).toBe(false)
  })

  it("finds none when a label only starts with the path", () => {
    expect(
      envFileLabelsName({
        inspectOutput: "/srv/vault-cortex/.env.local\n",
        envFilePaths: ["/srv/vault-cortex/.env"],
      }),
    ).toBe(false)
  })

  it("finds none when every label names another folder's file", () => {
    expect(
      envFileLabelsName({
        inspectOutput: "/srv/other/.env\n/srv/vault-cortex-old/.env\n",
        envFilePaths: ["/srv/vault-cortex/.env"],
      }),
    ).toBe(false)
  })
})

describe("lookUpComposeProjectReading", () => {
  /** A real folder for the search, so following its links has something to read; removed when the test ends. */
  const makeInstallFolder = (): string => {
    const installDir = mkdtempSync(join(tmpdir(), "vault-cli-compose-search-"))
    onTestFinished(() => {
      rmSync(installDir, { recursive: true, force: true })
    })
    return realpathSync(installDir)
  }

  it("finds a container whose project folder label is the install folder", () => {
    const installDir = makeInstallFolder()
    installFakeDocker(
      `case "$*" in *"working_dir=${installDir}") echo compose-id; exit 0;; esac; exit 0`,
    )

    expect(createDockerRunner().lookUpComposeProjectReading(installDir)).toBe("found")
  })

  it("finds a container whose project folder label is the folder a link points to", () => {
    const installDir = makeInstallFolder()
    const linkDir = `${installDir}-link`
    symlinkSync(installDir, linkDir)
    onTestFinished(() => {
      rmSync(linkDir, { force: true })
    })
    installFakeDocker(
      `case "$*" in *"working_dir=${installDir}") echo compose-id; exit 0;; esac; exit 0`,
    )

    expect(createDockerRunner().lookUpComposeProjectReading(linkDir)).toBe("found")
  })

  it("finds a container whose env-file label names the install folder's .env", () => {
    const installDir = makeInstallFolder()
    installFakeDocker(
      [
        'case "$*" in *working_dir*) exit 0;; esac',
        'if [ "$1 $2" = "container ls" ]; then echo compose-id; exit 0; fi',
        `echo "/srv/other/.env,${installDir}/.env"`,
      ].join("\n"),
    )

    expect(createDockerRunner().lookUpComposeProjectReading(installDir)).toBe("found")
  })

  it("reads an env-file label inspect larger than Node's 1 MiB default buffer", () => {
    const installDir = makeInstallFolder()
    // 600 labels of about 2 KB each, which is past 1 MiB, then the install's.
    const otherEnvFile = `/srv/${"x".repeat(2_000)}/.env`
    installFakeDocker(
      [
        'case "$*" in *working_dir*) exit 0;; esac',
        'if [ "$1 $2" = "container ls" ]; then echo compose-id; exit 0; fi',
        `count=0; while [ "$count" -lt 600 ]; do echo '${otherEnvFile}'; count=$((count + 1)); done`,
        `echo "${installDir}/.env"`,
      ].join("\n"),
    )

    expect(createDockerRunner().lookUpComposeProjectReading(installDir)).toBe("found")
  })

  it("finds none when the only env-file label names another folder's .env", () => {
    const installDir = makeInstallFolder()
    installFakeDocker(
      [
        'case "$*" in *working_dir*) exit 0;; esac',
        'if [ "$1 $2" = "container ls" ]; then echo compose-id; exit 0; fi',
        'echo "/srv/other/.env"',
      ].join("\n"),
    )

    expect(createDockerRunner().lookUpComposeProjectReading(installDir)).toBe("none")
  })

  it("finds none, inspecting nothing, when no container has either label", () => {
    const installDir = makeInstallFolder()
    // An inspect would print the install's .env, so only skipping it gives none.
    installFakeDocker(
      `if [ "$1 $2" = "container inspect" ]; then echo "${installDir}/.env"; fi; exit 0`,
    )

    expect(createDockerRunner().lookUpComposeProjectReading(installDir)).toBe("none")
  })

  it("reads a failed listing as unknown", () => {
    installFakeDocker("echo 'Cannot connect to the Docker daemon' >&2; exit 1")

    expect(createDockerRunner().lookUpComposeProjectReading(makeInstallFolder())).toBe("unknown")
  })

  it("asks docker for each Compose label, then the env-file label of each labelled container, with a 30-second limit", () => {
    const installDir = makeInstallFolder()
    installFakeDocker(
      [
        'case "$*" in *working_dir*) exit 0;; esac',
        'if [ "$1 $2" = "container ls" ]; then echo compose-id; exit 0; fi',
        'echo "/srv/other/.env"',
      ].join("\n"),
    )
    vi.mocked(spawnSync).mockClear()

    expect(createDockerRunner().lookUpComposeProjectReading(installDir)).toBe("none")
    expect(vi.mocked(spawnSync)).toHaveBeenCalledTimes(3)
    expect(vi.mocked(spawnSync)).toHaveBeenNthCalledWith(
      1,
      "docker",
      [
        "container",
        "ls",
        "-aq",
        "--no-trunc",
        "--filter",
        `label=com.docker.compose.project.working_dir=${installDir}`,
      ],
      { encoding: "utf8", timeout: 30_000 },
    )
    expect(vi.mocked(spawnSync)).toHaveBeenNthCalledWith(
      2,
      "docker",
      [
        "container",
        "ls",
        "-aq",
        "--no-trunc",
        "--filter",
        "label=com.docker.compose.project.environment_file",
      ],
      { encoding: "utf8", timeout: 30_000 },
    )
    expect(vi.mocked(spawnSync)).toHaveBeenNthCalledWith(
      3,
      "docker",
      [
        "container",
        "inspect",
        "--format",
        '{{index .Config.Labels "com.docker.compose.project.environment_file"}}',
        "compose-id",
      ],
      { encoding: "utf8", timeout: 30_000, maxBuffer: 16 * 1024 * 1024 },
    )
  })

  it("reads a failed env-file listing as unknown", () => {
    const installDir = makeInstallFolder()
    installFakeDocker(
      [
        'case "$*" in *working_dir*) exit 0;; esac',
        "echo 'Cannot connect to the Docker daemon' >&2; exit 1",
      ].join("\n"),
    )

    expect(createDockerRunner().lookUpComposeProjectReading(installDir)).toBe("unknown")
  })

  it("finds a container under the link's own path though the listing for the folder it points to fails", () => {
    const installDir = makeInstallFolder()
    const linkDir = `${installDir}-link`
    symlinkSync(installDir, linkDir)
    onTestFinished(() => {
      rmSync(linkDir, { force: true })
    })
    installFakeDocker(
      [
        `case "$*" in *"working_dir=${linkDir}") echo compose-id; exit 0;; esac`,
        `case "$*" in *"working_dir=${installDir}") exit 1;; esac`,
        "exit 0",
      ].join("\n"),
    )

    expect(createDockerRunner().lookUpComposeProjectReading(linkDir)).toBe("found")
  })

  it("finds a container under the folder a link points to though the listing for the link's own path fails", () => {
    const installDir = makeInstallFolder()
    const linkDir = `${installDir}-link`
    symlinkSync(installDir, linkDir)
    onTestFinished(() => {
      rmSync(linkDir, { force: true })
    })
    installFakeDocker(
      [
        `case "$*" in *"working_dir=${linkDir}") exit 1;; esac`,
        `case "$*" in *"working_dir=${installDir}") echo compose-id; exit 0;; esac`,
        "exit 0",
      ].join("\n"),
    )

    expect(createDockerRunner().lookUpComposeProjectReading(linkDir)).toBe("found")
  })

  it("reads the search as unknown when the listing for the folder a link points to fails", () => {
    const installDir = makeInstallFolder()
    const linkDir = `${installDir}-link`
    symlinkSync(installDir, linkDir)
    onTestFinished(() => {
      rmSync(linkDir, { force: true })
    })
    installFakeDocker(`case "$*" in *"working_dir=${installDir}") exit 1;; esac; exit 0`)

    expect(createDockerRunner().lookUpComposeProjectReading(linkDir)).toBe("unknown")
  })

  it("reads the search as unknown when the listing for the link's own path fails and the folder it points to has none", () => {
    const installDir = makeInstallFolder()
    const linkDir = `${installDir}-link`
    symlinkSync(installDir, linkDir)
    onTestFinished(() => {
      rmSync(linkDir, { force: true })
    })
    installFakeDocker(`case "$*" in *"working_dir=${linkDir}") exit 1;; esac; exit 0`)

    expect(createDockerRunner().lookUpComposeProjectReading(linkDir)).toBe("unknown")
  })

  it("keeps the labels inspect printed when it exits 1 for a container removed after the listing", () => {
    const installDir = makeInstallFolder()
    installFakeDocker(
      [
        'case "$*" in *working_dir*) exit 0;; esac',
        'if [ "$1 $2" = "container ls" ]; then echo compose-id; echo gone-id; exit 0; fi',
        `echo "${installDir}/.env"; echo 'Error: No such container: gone-id' >&2; exit 1`,
      ].join("\n"),
    )

    expect(createDockerRunner().lookUpComposeProjectReading(installDir)).toBe("found")
  })

  it("finds none when inspect exits 1 only for a container removed after the listing", () => {
    const installDir = makeInstallFolder()
    installFakeDocker(
      [
        'case "$*" in *working_dir*) exit 0;; esac',
        'if [ "$1 $2" = "container ls" ]; then echo compose-id; echo gone-id; exit 0; fi',
        `echo "/srv/other/.env"; echo 'Error: No such container: gone-id' >&2; exit 1`,
      ].join("\n"),
    )

    expect(createDockerRunner().lookUpComposeProjectReading(installDir)).toBe("none")
  })

  it("reads an inspect that fails to reach Docker after the listing as unknown", () => {
    const installDir = makeInstallFolder()
    installFakeDocker(
      [
        'case "$*" in *working_dir*) exit 0;; esac',
        'if [ "$1 $2" = "container ls" ]; then echo compose-id; exit 0; fi',
        "echo 'failed to connect to the docker API at unix:///var/run/docker.sock' >&2; exit 1",
      ].join("\n"),
    )

    expect(createDockerRunner().lookUpComposeProjectReading(installDir)).toBe("unknown")
  })

  it("reads an inspect killed before it prints anything as unknown", () => {
    const installDir = makeInstallFolder()
    installFakeDocker(
      [
        'case "$*" in *working_dir*) exit 0;; esac',
        'if [ "$1 $2" = "container ls" ]; then echo compose-id; exit 0; fi',
        "kill -9 $$",
      ].join("\n"),
    )

    expect(createDockerRunner().lookUpComposeProjectReading(installDir)).toBe("unknown")
  })

  it("reads an inspect that times out after the listing as unknown", () => {
    const installDir = makeInstallFolder()
    installFakeDocker("exit 0")
    vi.mocked(spawnSync).mockClear()
    vi.mocked(spawnSync)
      .mockImplementationOnce(() => {
        return { pid: 0, output: [], stdout: "", stderr: "", status: 0, signal: null }
      })
      .mockImplementationOnce(() => {
        return { pid: 0, output: [], stdout: "compose-id\n", stderr: "", status: 0, signal: null }
      })
      .mockImplementationOnce(() => {
        return {
          pid: 0,
          output: [],
          stdout: "",
          stderr: "",
          status: null,
          signal: "SIGTERM",
          error: new Error("spawnSync docker ETIMEDOUT"),
        }
      })

    expect(createDockerRunner().lookUpComposeProjectReading(installDir)).toBe("unknown")
    expect(vi.mocked(spawnSync)).toHaveBeenCalledTimes(3)
  })
})

describe("listContainers", () => {
  /** A stand-in docker that lists two containers, with the inspect output given. */
  const containerListingDocker = (inspectScript: string): string => {
    return installFakeDocker(
      [
        'if [ "$1 $2" = "container ls" ]; then echo id-one; echo id-two; exit 0; fi',
        inspectScript,
      ].join("\n"),
    )
  }

  it("gives each of its reads a 30-second limit, so a Docker that hangs after docker info cannot stall list", () => {
    containerListingDocker(`echo '${CLI_LOCAL_LINE}'`)
    vi.mocked(spawnSync).mockClear()

    createDockerRunner().listContainers()

    expect(vi.mocked(spawnSync)).toHaveBeenCalledTimes(2)
    expect(vi.mocked(spawnSync)).toHaveBeenNthCalledWith(
      1,
      "docker",
      ["container", "ls", "-aq", "--no-trunc"],
      { encoding: "utf8", timeout: 30_000 },
    )
    expect(vi.mocked(spawnSync)).toHaveBeenNthCalledWith(
      2,
      "docker",
      [
        "container",
        "inspect",
        "--format",
        '{"name":{{json .Name}},"image":{{json .Config.Image}},"status":{{json .State.Status}},' +
          '"ports":{{json .HostConfig.PortBindings}},"labels":{{json .Config.Labels}},"mounts":{{json .Mounts}}}',
        "id-one",
        "id-two",
      ],
      { encoding: "utf8", maxBuffer: 16 * 1024 * 1024, timeout: 30_000 },
    )
  })

  it("returns every listed container, whatever its image", () => {
    containerListingDocker(`echo '${CLI_LOCAL_LINE}'; echo '${FOREIGN_LINE}'`)

    expect(createDockerRunner().listContainers()).toEqual([CLI_LOCAL_CONTAINER, FOREIGN_CONTAINER])
  })

  it("asks docker inspect for each listed container in the list template", () => {
    const binDir = containerListingDocker(
      `printf "%s\\n" "$@" > "\${0%/*}/args"; echo '${CLI_LOCAL_LINE}'`,
    )

    createDockerRunner().listContainers()

    expect(readFileSync(join(binDir, "args"), "utf8")).toBe(
      "container\n" +
        "inspect\n" +
        "--format\n" +
        '{"name":{{json .Name}},"image":{{json .Config.Image}},"status":{{json .State.Status}},' +
        '"ports":{{json .HostConfig.PortBindings}},"labels":{{json .Config.Labels}},"mounts":{{json .Mounts}}}\n' +
        "id-one\n" +
        "id-two\n",
    )
  })

  it("keeps the containers inspect printed when it exits 1 for a container removed after the listing", () => {
    containerListingDocker(
      `echo '${CLI_LOCAL_LINE}'; echo 'Error: No such container: id-two' >&2; exit 1`,
    )

    expect(createDockerRunner().listContainers()).toEqual([CLI_LOCAL_CONTAINER])
  })

  it("reads an inspect output larger than Node's 1 MiB default buffer", () => {
    // 600 containers of about 2.2 KB each, which is past 1 MiB.
    const paddedLine = inspectedLine({
      name: "/work",
      image: LOCAL_IMAGE,
      status: "running",
      ports: {},
      labels: { padding: "x".repeat(2_000) },
      mounts: [],
    })
    containerListingDocker(
      `count=0; while [ "$count" -lt 600 ]; do echo '${paddedLine}'; count=$((count + 1)); done`,
    )
    const paddedContainer = {
      name: "work",
      image: LOCAL_IMAGE,
      state: "running",
      hostPort: undefined,
      installFolder: undefined,
      mounts: [],
    }

    expect(createDockerRunner().listContainers()).toEqual(
      Array.from({ length: 600 }, () => paddedContainer),
    )
  })

  it("answers undefined when inspect prints no container for the listed IDs", () => {
    containerListingDocker("echo 'template parsing error' >&2; exit 1")

    expect(createDockerRunner().listContainers()).toBeUndefined()
  })

  it("answers undefined when docker cannot list the containers", () => {
    installFakeDocker(
      ['if [ "$1 $2" = "container ls" ]; then exit 1; fi', `echo '${CLI_LOCAL_LINE}'`].join("\n"),
    )

    expect(createDockerRunner().listContainers()).toBeUndefined()
  })

  it("answers an empty list, with no inspect, on a machine with no containers", () => {
    installFakeDocker(['if [ "$1 $2" = "container ls" ]; then exit 0; fi', "exit 9"].join("\n"))

    expect(createDockerRunner().listContainers()).toEqual([])
  })
})

describe("listVolumeNames", () => {
  it("asks docker for the volumes' names only, within the 30-second limit", () => {
    installFakeDocker("echo work_mcp_data; echo app_mcp_data")
    vi.mocked(spawnSync).mockClear()

    createDockerRunner().listVolumeNames()

    expect(vi.mocked(spawnSync)).toHaveBeenCalledTimes(1)
    expect(vi.mocked(spawnSync)).toHaveBeenCalledWith(
      "docker",
      ["volume", "ls", "--format", "{{.Name}}"],
      { encoding: "utf8", timeout: 30_000 },
    )
  })

  it("returns every volume's name", () => {
    installFakeDocker("echo work_mcp_data; echo app_mcp_data")

    expect(createDockerRunner().listVolumeNames()).toEqual(["work_mcp_data", "app_mcp_data"])
  })

  it("answers an empty list on a machine with no volumes", () => {
    installFakeDocker("exit 0")

    expect(createDockerRunner().listVolumeNames()).toEqual([])
  })

  it("answers undefined when docker cannot list the volumes", () => {
    installFakeDocker("exit 1")

    expect(createDockerRunner().listVolumeNames()).toBeUndefined()
  })
})
