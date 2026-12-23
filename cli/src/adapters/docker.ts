/** Runs the docker CLI, for one install or for every container and volume on the machine, and reads what it prints. */

import { execFile, spawn, spawnSync, type SpawnSyncReturns } from "node:child_process"
import { realpathSync } from "node:fs"
import { dirname, join, resolve } from "node:path"
import { promisify } from "node:util"

const execFileAsync = promisify(execFile)

/** The deployment mode, which picks the image and its volumes. */
export type Mode = "local" | "remote"

export const LOCAL_IMAGE = "ghcr.io/aliasunder/vault-cortex:latest"
export const REMOTE_IMAGE = "ghcr.io/aliasunder/vault-cortex:remote"

export const imageForMode = (mode: Mode): string => {
  return mode === "local" ? LOCAL_IMAGE : REMOTE_IMAGE
}

type ContainerSettings = {
  /** The install's INSTANCE_NAME: the container name and the volume prefix. */
  instanceName: string
  envFilePath: string
  port: number
  /**
   * The .env's BIND_ADDRESS: the host address Docker publishes the port on.
   * Empty publishes on every address, IPv4 and IPv6.
   */
  bindAddress: string
}

export type DockerRunParams =
  | (ContainerSettings & {
      mode: "local"
      /** The absolute host vault folder, bind-mounted at /vault. */
      vaultPath: string
    })
  | (ContainerSettings & { mode: "remote" })

export type DockerLogsParams = {
  instanceName: string
  /** Stream new output until interrupted (`docker logs --follow`). */
  follow: boolean
  /** Passed through to `docker logs --since` (e.g. "10m", "2h", or a timestamp). */
  since?: string
}

/**
 * Named volumes per mode, mounted in this order. The volume names are
 * `<instance>_<volume>`, the names Compose gives a project's volumes, so a
 * CLI install and a Compose install with the same name share their data.
 */
const VOLUME_MOUNTS: Readonly<Record<Mode, ReadonlyArray<{ volume: string; mountPath: string }>>> =
  {
    local: [{ volume: "mcp_data", mountPath: "/data" }],
    remote: [
      { volume: "vault_data", mountPath: "/vault" },
      { volume: "mcp_data", mountPath: "/data" },
      { volume: "obsidian_config", mountPath: "/home/obsidian/.config" },
    ],
  }

const buildVolumeName = (instanceName: string, volume: string): string => {
  return `${instanceName}_${volume}`
}

/** A named volume the CLI mounts for an install, and where in the container. */
export type InstallVolumeMount = { name: string; mountPath: string }

/** The named volumes an install of this mode and name mounts, each at its path in the container. */
export const instanceVolumeMounts = (params: {
  mode: Mode
  instanceName: string
}): InstallVolumeMount[] => {
  const { mode, instanceName } = params
  return VOLUME_MOUNTS[mode].map(({ volume, mountPath }) => {
    return { name: buildVolumeName(instanceName, volume), mountPath }
  })
}

/** The named volumes an install of this mode and name mounts. */
export const instanceVolumeNames = (params: { mode: Mode; instanceName: string }): string[] => {
  return instanceVolumeMounts(params).map((volumeMount) => volumeMount.name)
}

const volumeMountArgs = (mode: Mode, instanceName: string): string[] => {
  return instanceVolumeMounts({ mode, instanceName }).flatMap((volumeMount) => [
    "-v",
    `${volumeMount.name}:${volumeMount.mountPath}`,
  ])
}

/**
 * Container-runtime reachability: "running" (daemon answered), "not-running"
 * (binary exists but the daemon didn't answer), "permission-denied" (the
 * runtime refused this user), or "not-installed" (no docker binary on PATH).
 * The split decides whether guidance says "start it", "get access" or
 * "install one".
 */
export type DaemonStatus = "running" | "not-running" | "permission-denied" | "not-installed"

/** What a search for a Compose project reading an install folder's .env found. */
export type ComposeProjectLookup = "found" | "none" | "unknown"

/** One host port a container publishes, from its run settings. */
export type PublishedPort = {
  hostPort: number
  containerName: string
  /** The host address it is published on; empty for every address. */
  hostAddress: string
  /** "tcp" or "udp". */
  protocol: string
  /** Whether the container is running now, so the port is held. */
  running: boolean
}

/** The container that holds an install's name. */
export type FoundContainer = { id: string; image: string }

/** One mount of a container, under the JSON keys Docker and Podman both print. */
export type InspectedMount = {
  /** "bind" or "volume" (others pass through as printed). */
  type: string
  /** The volume's name; empty for a bind. */
  name: string
  /** The path inside the container. */
  destination: string
}

/**
 * Whether a container runs: "running", "restarting" (Docker is about to run
 * it again), or "stopped" for every other Docker status (created, exited,
 * paused, dead).
 */
export type InspectedContainerState = "running" | "restarting" | "stopped"

/** One container, whatever its image, as `list` and the member commands need it. */
export type InspectedContainer = {
  name: string
  /** The image it was created from, as Docker prints it. */
  image: string
  state: InspectedContainerState
  /** The first host port published for the server's port, when there is one. */
  hostPort: number | undefined
  /** The install's folder and the tool that manages it, from the CLI's label or Compose's, when either is set. */
  installFolder: InstallFolder | undefined
  mounts: ReadonlyArray<InspectedMount>
}

/** An install's folder, and whether the CLI or Docker Compose manages the install from it. */
export type InstallFolder = {
  managedBy: "cli" | "compose"
  path: string
}

/** The container that holds an install's name, with the ID a later removal targets. */
export type InstallContainer = InspectedContainer & { id: string }

/**
 * Who holds an install's name. "unknown" is an answer the CLI could not read,
 * which a command that changes the install treats as a refusal.
 */
export type InstallContainerLookup =
  { kind: "none" } | { kind: "found"; container: InstallContainer } | { kind: "unknown" }

/** A container's current run, from `docker container inspect`. */
export type ContainerState = {
  /**
   * Whether a run is in progress. False while Docker waits to restart the
   * container: restartCount already counts the exit, but startedAt still
   * names the run that exited.
   */
  running: boolean
  /** How many times Docker has restarted the container since `docker run`. */
  restartCount: number
  /** When the current run started, as Docker prints it (RFC 3339, UTC). */
  startedAt: string
  /** When the last run that exited ended, in the same format. */
  finishedAt: string
}

export type DockerRunner = {
  /** Whether the container runtime is reachable, stopped, refusing this user, or absent. */
  daemonStatus: () => DaemonStatus
  /** Runs `docker run -d` with mode-specific flags. */
  dockerRun: (params: DockerRunParams) => boolean
  /** Pulls the latest image from the registry. */
  pullImage: (image: string) => boolean
  /**
   * Stops and removes a container by name or ID. False when that fails,
   * which engines older than 23 also report when no container matches.
   */
  stopAndRemoveContainer: (nameOrId: string) => boolean
  /**
   * The container with this exact name, running or stopped: its full ID and
   * the image it was created from. Undefined when no container has the name.
   */
  findContainer: (instanceName: string) => FoundContainer | undefined
  /**
   * The container with this exact name, with its state, image and manager. Unlike
   * findContainer, a failed or unreadable answer is "unknown", never "none".
   */
  lookUpInstallContainer: (instanceName: string) => InstallContainerLookup
  /**
   * When a local image was built, as the runtime prints it (RFC 3339).
   * Undefined when the image is not on the machine or the read fails.
   */
  imageCreatedAt: (image: string) => string | undefined
  /**
   * Whether a container Docker Compose created reads this install folder's
   * .env: its project folder label names the folder, or its env-file label
   * names the folder's .env. "unknown" when Docker's answer can't be read.
   */
  lookUpComposeProjectReading: (installDir: string) => ComposeProjectLookup
  /** True when a named volume exists. */
  volumeExists: (volumeName: string) => boolean
  /**
   * Host ports that existing containers publish, stopped ones included: one
   * entry per container and port. Undefined unless the runtime accounts for
   * every container.
   */
  publishedHostPorts: () => ReadonlyArray<PublishedPort> | undefined
  /**
   * Every container on the machine, any image, running or stopped. Undefined
   * when the runtime can't list them.
   */
  listContainers: () => ReadonlyArray<InspectedContainer> | undefined
  /** Every volume's name. Undefined when the runtime can't list them. */
  listVolumeNames: () => ReadonlyArray<string> | undefined
  /**
   * Streams `docker logs` to the terminal; resolves with the docker
   * process's exit code once the stream ends.
   */
  streamLogs: (params: DockerLogsParams) => Promise<number>
  /**
   * The named container's current run, or undefined when no container has
   * the name, the inspect fails, or it outlasts timeoutMs. It runs
   * asynchronously, so a spinner keeps turning while it waits.
   */
  containerState: (params: {
    instanceName: string
    timeoutMs: number
  }) => Promise<ContainerState | undefined>
  /**
   * The log lines the container printed before `until` (its earlier runs),
   * stdout and stderr in the order they were printed, without timestamps.
   * Undefined when the read fails or outlasts timeoutMs.
   */
  earlierRunLogLines: (params: {
    instanceName: string
    until: string
    timeoutMs: number
  }) => Promise<ReadonlyArray<string> | undefined>
}

/** The port the server listens on inside the container; the host port maps to it. */
const CONTAINER_PORT = 8000

/**
 * Container-internal env vars that must override the user's .env values.
 * VAULT_PATH in .env is the host path (for the vault mount); the container
 * must see /vault. PORT/HOST/INDEX_DB_PATH are hardcoded infrastructure.
 */
const CONTAINER_ENV_OVERRIDES = [
  "VAULT_PATH=/vault",
  `PORT=${CONTAINER_PORT}`,
  "HOST=0.0.0.0",
  "INDEX_DB_PATH=/data/index.db",
]

/**
 * The `--mount` value for the vault. Docker reads it as CSV, where quotes wrap
 * a whole field, so when the source holds a comma or a quote, the whole `src=`
 * field is quoted and its quotes doubled. A plain source stays unquoted,
 * because Podman before 4.1 and nerdctl split on bare commas and would read a
 * quoted `"src` as an unknown key.
 */
const buildVaultMountSpec = (vaultPath: string): string => {
  const sourceField = `src=${vaultPath}`
  const needsQuoting = /[,"]/.test(vaultPath)
  const csvSourceField = needsQuoting ? `"${sourceField.replaceAll('"', '""')}"` : sourceField
  return `type=bind,${csvSourceField},dst=/vault`
}

/**
 * The label that records an install's folder (where its .env is), so `list`
 * can show it. A container that has it counts as the CLI's, not Compose's, in
 * `list` and in the member commands. No command compares the folder with the
 * one it runs in.
 */
const INSTALL_DIR_LABEL = "vault-cortex.install-dir"

/** The label Docker Compose sets to the project's folder. */
const COMPOSE_WORKING_DIR_LABEL = "com.docker.compose.project.working_dir"

/** The label Docker Compose sets, when `--env-file` is given, to the env files it read, joined by commas. */
const COMPOSE_ENV_FILE_LABEL = "com.docker.compose.project.environment_file"

/** Node one-liner matching the compose healthcheck — exits 0 on HTTP 200. */
const HEALTH_CMD = `node -e "fetch('http://127.0.0.1:${CONTAINER_PORT}/healthz').then(r=>process.exit(r.ok?0:1)).catch(()=>process.exit(1))"`

/** The health check settings that differ by mode, matching each mode's compose file. */
const HEALTH_CHECK_SETTINGS_BY_MODE: Readonly<
  Record<Mode, { retries: string; startPeriod: string }>
> = {
  local: { retries: "3", startPeriod: "20s" },
  // The remote start period is long because the image's init chain runs the
  // first vault sync to completion before the MCP server boots, so /healthz
  // appears late on fresh deploys.
  remote: { retries: "5", startPeriod: "180s" },
}

/**
 * Builds the `docker run` args array. Pure function — no I/O — so it's
 * testable without spawning processes.
 */
export const buildDockerRunArgs = (params: DockerRunParams): string[] => {
  const { mode, instanceName, envFilePath, port, bindAddress } = params
  const image = imageForMode(mode)
  const portMapping = bindAddress
    ? `${bindAddress}:${port}:${CONTAINER_PORT}`
    : `${port}:${CONTAINER_PORT}`

  const args = [
    "run",
    "-d",
    "--name",
    instanceName,
    "--restart",
    "unless-stopped",
    "--env-file",
    envFilePath,
    ...CONTAINER_ENV_OVERRIDES.flatMap((override) => ["-e", override]),
    "-p",
    portMapping,
    "--label",
    `${INSTALL_DIR_LABEL}=${dirname(envFilePath)}`,
  ]

  if (params.mode === "local") {
    // --mount, unlike -v, refuses a missing source instead of creating it
    // empty, at docker run and at every restart after a reboot.
    args.push("--mount", buildVaultMountSpec(params.vaultPath))
  } else {
    // The init chain names the Sync device after the hostname when the .env
    // sets no DEVICE_NAME; a fixed name keeps it from being a container ID.
    args.push("--hostname", instanceName)
  }
  args.push(...volumeMountArgs(mode, instanceName))

  const { retries, startPeriod } = HEALTH_CHECK_SETTINGS_BY_MODE[mode]
  args.push("--health-cmd", HEALTH_CMD)
  args.push("--health-interval", "15s")
  args.push("--health-timeout", "5s")
  args.push("--health-retries", retries)
  args.push("--health-start-period", startPeriod)

  // Docker keeps a container's log for as long as the container exists, so
  // without rotation it grows until the disk is full. Three files of 10 MB
  // each are the values every deployment compose file sets.
  args.push("--log-driver", "json-file")
  args.push("--log-opt", "max-size=10m")
  args.push("--log-opt", "max-file=3")

  args.push(image)
  return args
}

/**
 * Builds the `docker logs` args array. Pure function — no I/O — so it's
 * testable without spawning processes.
 */
export const buildDockerLogsArgs = (params: DockerLogsParams): string[] => {
  const { instanceName, follow, since } = params
  return [
    "logs",
    ...(follow ? ["--follow"] : []),
    ...(since ? ["--since", since] : []),
    instanceName,
  ]
}

/**
 * How many log lines the earlier-run read asks for. Docker takes the tail of
 * the whole log before it applies `--until`, so the tail must hold the
 * current run's lines as well as the earlier run's; one boot of the image
 * prints well under a thousand.
 */
const EARLIER_RUN_LOG_TAIL = "1000"

export const buildEarlierRunLogsArgs = (params: {
  instanceName: string
  until: string
}): string[] => {
  const { instanceName, until } = params
  return ["logs", "--timestamps", "--until", until, "--tail", EARLIER_RUN_LOG_TAIL, instanceName]
}

/**
 * Go template that prints a container's run state:
 * "true 2 2026-12-19T14:33:43.629243585Z 2026-12-19T14:33:42.1Z".
 * The first field reads Status, not State.Running, which Docker keeps true
 * while the container waits to restart.
 */
const CONTAINER_STATE_FORMAT =
  '{{eq .State.Status "running"}} {{.RestartCount}} {{.State.StartedAt}} {{.State.FinishedAt}}'

/** Reads CONTAINER_STATE_FORMAT output, or undefined when it has another shape. */
export const parseContainerState = (inspectOutput: string): ContainerState | undefined => {
  const [runningText, restartCountText, startedAt, finishedAt] = inspectOutput.trim().split(/\s+/)
  const restartCount = Number(restartCountText)
  const runningKnown = runningText === "true" || runningText === "false"

  if (!runningKnown || !Number.isInteger(restartCount) || !startedAt || !finishedAt) {
    return undefined
  }
  return { running: runningText === "true", restartCount, startedAt, finishedAt }
}

/**
 * A `docker logs --timestamps` line: an RFC 3339 timestamp, whose fraction
 * Docker trims of trailing zeros, then a space and the text.
 */
const TIMESTAMPED_LINE_PATTERN =
  /^(?<seconds>\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d)(?:\.(?<fraction>\d+))?Z (?<text>.*)$/

type TimestampedLine = { sortKey: string; text: string }

/**
 * A line's timestamp as a string that sorts in time order: the fraction is
 * padded to nanoseconds, so "…40.5Z" sorts after "…40.45Z".
 */
const readTimestampedLine = (line: string): TimestampedLine | undefined => {
  const match = TIMESTAMPED_LINE_PATTERN.exec(line)

  if (!match?.groups) return undefined
  const { seconds, fraction = "", text } = match.groups
  return { sortKey: `${seconds}.${fraction.padEnd(9, "0")}`, text }
}

/** Orders two lines by timestamp, by code unit rather than locale, so digits compare as digits. */
const compareTimestamps = (first: TimestampedLine, second: TimestampedLine): number => {
  if (first.sortKey < second.sortKey) return -1
  if (first.sortKey > second.sortKey) return 1
  return 0
}

/**
 * Merges what `docker logs --timestamps` printed to stdout and stderr (the
 * container's two streams) into one list in time order, without the
 * timestamps. A line with no timestamp is dropped.
 */
export const mergeTimestampedLogLines = (output: { stdout: string; stderr: string }): string[] => {
  const timestampedLines = [...output.stdout.split("\n"), ...output.stderr.split("\n")]
    .map(readTimestampedLine)
    .filter((line) => line !== undefined)
  // The CLI's TypeScript lib predates toSorted, so this sorts the fresh
  // array built above in place.
  return timestampedLines.sort(compareTimestamps).map((line) => line.text)
}

/**
 * Matches what `docker info` prints when the runtime refuses this user:
 * - Docker 29 says "permission denied while trying to connect to the docker API";
 * - older engines say "Got permission denied while trying to connect to the
 *   Docker daemon socket";
 * - Docker Desktop on Windows, for a user outside docker-users, says
 *   "open //./pipe/docker_engine: Access is denied."
 */
const PERMISSION_DENIED_PATTERN = /permission denied|access is denied/i

/**
 * Classifies a `docker info` spawnSync result, in this order:
 * 1. exit 0 is "running";
 * 2. ENOENT on the spawn itself means the `docker` binary is absent;
 * 3. no exit status (a timeout or a signal kill) means the binary exists but
 *    the daemon isn't answering. `status` alone can't tell this from ENOENT,
 *    which is null too, so step 2 keys on the error code;
 * 4. a non-zero exit whose stderr says permission or access is denied is a
 *    runtime that refuses this user;
 * 5. any other non-zero exit is a daemon that isn't answering.
 */
export const classifyDaemonStatus = (spawnResult: {
  status: number | null
  error?: Error
  stderr: string
}): DaemonStatus => {
  if (spawnResult.status === 0) return "running"
  const spawnErrorCode =
    spawnResult.error && "code" in spawnResult.error ? spawnResult.error.code : undefined

  if (spawnErrorCode === "ENOENT") return "not-installed"
  if (spawnResult.status === null) return "not-running"
  if (PERMISSION_DENIED_PATTERN.test(spawnResult.stderr)) return "permission-denied"
  return "not-running"
}

/**
 * The container name in what `docker container inspect` printed for `.Name`.
 * Docker prints it with a leading slash; Podman and nerdctl print it bare.
 */
const readContainerName = (inspectedName: string): string => inspectedName.replace(/^\//, "")

/** Whether the name `docker container inspect` printed is this name. */
export const isContainerNamed = (params: {
  inspectedName: string
  instanceName: string
}): boolean => {
  const { inspectedName, instanceName } = params
  return readContainerName(inspectedName.trim()) === instanceName
}

/**
 * Go template that prints a container's name, image and full ID:
 * "/work ghcr.io/aliasunder/vault-cortex:latest 3f9c…".
 */
const NAME_IMAGE_AND_ID_FORMAT = "{{.Name}} {{.Config.Image}} {{.Id}}"

/** Reads NAME_IMAGE_AND_ID_FORMAT output, or undefined when it names another container. */
export const parseFoundContainer = (params: {
  inspectOutput: string
  instanceName: string
}): FoundContainer | undefined => {
  const [inspectedName, image, id] = params.inspectOutput.trim().split(/\s+/)

  if (!image || !id || !isContainerNamed({ inspectedName, instanceName: params.instanceName })) {
    return undefined
  }
  return { id, image }
}

/**
 * Go template that prints a container's full ID, its name, whether it runs,
 * and its port bindings as JSON:
 * `3f9c… /work true {"8000/tcp":[{"HostIp":"127.0.0.1","HostPort":"8001"}]}`.
 * - The ID is the bare `{{.Id}}`, the only form Podman accepts (see
 *   INSTALL_CONTAINER_FORMAT).
 * - The bindings print through `json` because Podman's Go field is HostIP
 *   where Docker's is HostIp, so a template naming either field fails on the
 *   other runtime; both marshal the field to the JSON key HostIp.
 * - PortBindings is the container's run setting, so a stopped container's
 *   ports print too. A container with none prints `{}` or `null`.
 */
const PUBLISHED_PORTS_FORMAT =
  "{{.Id}} {{.Name}} {{.State.Running}} {{json .HostConfig.PortBindings}}"

/**
 * Splits one PUBLISHED_PORTS_FORMAT line into the container's ID and name, its
 * running flag, and the rest of the line, which holds the bindings' JSON.
 */
const PUBLISHED_PORTS_LINE_PATTERN =
  /^(?<containerId>\S+)\s+(?<inspectedName>\S+)\s+(?<runningText>true|false)\s+(?<bindingsJson>.+)$/

/**
 * Matches the line that names a container removed since it was listed:
 * Docker's "Error response from daemon: No such container: 3f9c…", and
 * Podman's `no such container "3f9c…"`, with or without "Error: " before it.
 */
const REMOVED_CONTAINER_LINE_PATTERN = /no such container:?\s+"?(?<containerId>[^\s"]+)"?$/i

/** Matches a PortBindings key, which names the container port and its protocol ("8000/tcp"). */
const CONTAINER_PORT_KEY_PATTERN = /^\d+\/(?<protocol>\w+)$/

/**
 * A published host port ("8000"), or a range ("8000-8010") the runtime picks one
 * port from at start. An empty HostPort means the runtime picks any port.
 */
const HOST_PORT_PATTERN = /^(?<firstPortText>\d+)(?:-(?<lastPortText>\d+))?$/

/** Every port a HostPort value can claim; a range counts whole, since any of its ports may be the one in use. */
const expandHostPort = (hostPort: string): number[] => {
  const portFields = HOST_PORT_PATTERN.exec(hostPort)?.groups

  if (!portFields) return []
  const { firstPortText, lastPortText } = portFields
  const firstPort = Number(firstPortText)
  const lastPort = lastPortText ? Number(lastPortText) : firstPort
  return Array.from({ length: lastPort - firstPort + 1 }, (_, offset) => firstPort + offset)
}

/** One host binding of a container port, under the JSON keys both runtimes print. */
type HostPortBinding = { HostIp: string; HostPort: string }

const isJsonObject = (value: unknown): value is Record<string, unknown> => {
  return typeof value === "object" && value !== null && !Array.isArray(value)
}

const isHostPortBinding = (value: unknown): value is HostPortBinding => {
  return (
    isJsonObject(value) && typeof value.HostIp === "string" && typeof value.HostPort === "string"
  )
}

/** The parsed value, or undefined when the text is not JSON. */
const parseJsonOrUndefined = (text: string): unknown => {
  try {
    return JSON.parse(text)
  } catch {
    // Each caller treats text that does not parse as output it could not read.
    return undefined
  }
}

/**
 * Reads one PortBindings entry into its host ports. A key that is not
 * `<port>/<protocol>`, a value that is not an array, and an element without
 * string HostIp and HostPort give nothing.
 */
const readContainerPortBindings = (params: {
  containerPort: string
  bindings: unknown
  container: { containerName: string; running: boolean }
}): PublishedPort[] => {
  const { containerPort, bindings, container } = params
  const protocol = CONTAINER_PORT_KEY_PATTERN.exec(containerPort)?.groups?.protocol

  if (!protocol || !Array.isArray(bindings)) return []
  return bindings.filter(isHostPortBinding).flatMap((binding) => {
    return expandHostPort(binding.HostPort).map((hostPort) => {
      return { hostPort, hostAddress: binding.HostIp, protocol, ...container }
    })
  })
}

/** One container's ports, from one PUBLISHED_PORTS_FORMAT line; none when it publishes none. */
type PublishedPortsRecord = { containerId: string; ports: ReadonlyArray<PublishedPort> }

/** Reads one PUBLISHED_PORTS_FORMAT line, or undefined when it does not match the format. */
const readPublishedPortsLine = (line: string): PublishedPortsRecord | undefined => {
  const lineFields = PUBLISHED_PORTS_LINE_PATTERN.exec(line.trim())?.groups

  if (!lineFields) return undefined
  const { containerId, inspectedName, runningText, bindingsJson } = lineFields
  const portBindings = parseJsonOrUndefined(bindingsJson)

  if (portBindings === null) return { containerId, ports: [] }
  if (!isJsonObject(portBindings)) return undefined
  const container = {
    containerName: readContainerName(inspectedName),
    running: runningText === "true",
  }
  const ports = Object.entries(portBindings).flatMap(([containerPort, bindings]) => {
    return readContainerPortBindings({ containerPort, bindings, container })
  })
  return { containerId, ports }
}

/** The non-empty lines of a command's output. */
const readOutputLines = (output: string): string[] => {
  return output.split("\n").filter((line) => line.trim())
}

/** The IDs an inspect's error output names as removed since the listing; its other lines are ignored. */
const readRemovedContainerIds = (stderr: string): string[] => {
  return readOutputLines(stderr)
    .map((line) => REMOVED_CONTAINER_LINE_PATTERN.exec(line.trim())?.groups?.containerId)
    .filter((containerId) => containerId !== undefined)
}

/** The statuses an inspect exits with when a listed container was removed: Docker's 1 and Podman's 125. */
const REMOVED_CONTAINER_EXIT_STATUSES: ReadonlyArray<number | null> = [1, 125]

/**
 * Reads an inspect of PUBLISHED_PORTS_FORMAT into one entry per container and
 * port, or undefined unless every listed container is accounted for exactly
 * once, by its line or by an error line that says it was removed. A start
 * removes the old container on this answer, so a partial list must never read
 * as a free port.
 * - An error line that names no container is ignored: Docker prints a warning
 *   about its config file, and Podman's docker wrapper prints a notice.
 * - Any other exit status leaves containers unread.
 */
export const parsePublishedHostPorts = (params: {
  containerIds: ReadonlyArray<string>
  exitStatus: number | null
  stdout: string
  stderr: string
}): ReadonlyArray<PublishedPort> | undefined => {
  const { containerIds, exitStatus, stdout, stderr } = params

  if (exitStatus !== 0 && !REMOVED_CONTAINER_EXIT_STATUSES.includes(exitStatus)) return undefined
  const outputLines = readOutputLines(stdout)
  const records = outputLines.map(readPublishedPortsLine).filter((record) => record !== undefined)

  if (records.length !== outputLines.length) return undefined
  const accountedIds = [
    ...records.map((record) => record.containerId),
    ...readRemovedContainerIds(stderr),
  ]
  const uniqueAccountedIds = new Set(accountedIds)
  const accountsForEachOnce =
    accountedIds.length === containerIds.length &&
    containerIds.every((containerId) => uniqueAccountedIds.has(containerId))

  if (!accountsForEachOnce) return undefined
  return records.flatMap((record) => record.ports)
}

/**
 * Go template that prints one container as one JSON object:
 * `{"name":"/work","image":"ghcr.io/…:latest","status":"running","ports":{…},"labels":{…},"mounts":[…]}`.
 * Every field prints through `json`, so a label value with spaces stays one
 * JSON string, and the keys inside ports and mounts are the JSON keys Docker
 * and Podman both marshal to.
 */
const INSPECTED_CONTAINER_FORMAT =
  '{"name":{{json .Name}},"image":{{json .Config.Image}},"status":{{json .State.Status}},' +
  '"ports":{{json .HostConfig.PortBindings}},"labels":{{json .Config.Labels}},"mounts":{{json .Mounts}}}'

/** The port the server publishes, as a PortBindings key. */
const SERVER_PORT_KEY = `${CONTAINER_PORT}/tcp`

const isInspectedMount = (
  value: unknown,
): value is { Type: string; Destination: string; Name?: unknown } => {
  return (
    isJsonObject(value) && typeof value.Type === "string" && typeof value.Destination === "string"
  )
}

const readInspectedMounts = (mountsJson: unknown): InspectedMount[] => {
  if (!Array.isArray(mountsJson)) return []
  return mountsJson.filter(isInspectedMount).map((mount) => {
    return {
      type: mount.Type,
      name: typeof mount.Name === "string" ? mount.Name : "",
      destination: mount.Destination,
    }
  })
}

/**
 * The host port the run settings publish the server's port on, from the first
 * binding that names one. For a range it is the range's first port, which may
 * not be the one Docker picked; an empty HostPort (a random port) names none.
 */
const readServerHostPort = (portsJson: unknown): number | undefined => {
  if (!isJsonObject(portsJson)) return undefined
  const bindings = portsJson[SERVER_PORT_KEY]

  if (!Array.isArray(bindings)) return undefined
  const publishedPorts = bindings
    .filter(isHostPortBinding)
    .flatMap((binding) => expandHostPort(binding.HostPort))
  return publishedPorts.at(0)
}

/** The install folder from the CLI's label, else Compose's, with the tool whose label it came from. Empty values count as missing. */
const readInstallFolder = (labelsJson: unknown): InstallFolder | undefined => {
  if (!isJsonObject(labelsJson)) return undefined
  const cliLabel = labelsJson[INSTALL_DIR_LABEL]
  const composeLabel = labelsJson[COMPOSE_WORKING_DIR_LABEL]

  if (typeof cliLabel === "string" && cliLabel) return { managedBy: "cli", path: cliLabel }
  if (typeof composeLabel === "string" && composeLabel) {
    return { managedBy: "compose", path: composeLabel }
  }
  return undefined
}

const readContainerState = (status: string): InspectedContainerState => {
  if (status === "running" || status === "restarting") return status
  return "stopped"
}

/** The container an INSPECTED_CONTAINER_FORMAT object describes, or undefined when the value is not that shape. */
const readInspectedContainer = (containerJson: unknown): InspectedContainer | undefined => {
  if (!isJsonObject(containerJson)) return undefined
  const { name, image, status, ports, labels, mounts } = containerJson

  if (typeof name !== "string" || typeof image !== "string" || typeof status !== "string") {
    return undefined
  }
  return {
    name: readContainerName(name),
    image,
    state: readContainerState(status),
    hostPort: readServerHostPort(ports),
    installFolder: readInstallFolder(labels),
    mounts: readInspectedMounts(mounts),
  }
}

const readInspectedContainerLine = (line: string): InspectedContainer | undefined => {
  return readInspectedContainer(parseJsonOrUndefined(line.trim()))
}

/** Reads INSPECTED_CONTAINER_FORMAT output, one container per line; other lines give nothing. */
export const parseInspectedContainers = (
  inspectOutput: string,
): ReadonlyArray<InspectedContainer> => {
  return inspectOutput
    .split("\n")
    .map(readInspectedContainerLine)
    .filter((container) => container !== undefined)
}

/**
 * Go template that prints the container holding a name as one JSON object,
 * its ID beside the object INSPECTED_CONTAINER_FORMAT prints:
 * `{"id":"3f9c…","container":{"name":"/work","image":"ghcr.io/…:latest","status":"exited",…}}`.
 * - The ID is the bare `{{.Id}}` inside quotes. Podman names the field `ID`
 *   and rewrites a bare `{{.Id}}` to it, but not `{{json .Id}}`, which fails
 *   on every Podman container.
 * - An ID is hex, so it needs no escaping inside the quotes.
 */
const INSTALL_CONTAINER_FORMAT = `{"id":"{{.Id}}","container":${INSPECTED_CONTAINER_FORMAT}}`

/**
 * Matches the errors Docker and Podman print for a name no container holds:
 * Docker's "Error: No such container: work" or "No such object", Podman's "no
 * such container", and Docker's "multiple IDs found with provided prefix",
 * which it gives for an all-hex name only after no container matched it by name.
 */
const NO_SUCH_CONTAINER_PATTERN =
  /no such (?:container|object)|multiple IDs found with provided prefix/i

/**
 * Reads an inspect of INSTALL_CONTAINER_FORMAT by name:
 * - a non-zero exit is "none" only with the not-found error, and "unknown" otherwise;
 * - output that is not that shape is "unknown";
 * - a container printed under another name is "none", because Docker falls
 *   back to container-ID prefixes, so an all-hex name ("cafe") can reach
 *   another container when no container holds the name.
 */
export const parseInstallContainerLookup = (params: {
  exitStatus: number | null
  stdout: string
  stderr: string
  instanceName: string
}): InstallContainerLookup => {
  const { exitStatus, stdout, stderr, instanceName } = params

  if (exitStatus !== 0) {
    return NO_SUCH_CONTAINER_PATTERN.test(stderr) ? { kind: "none" } : { kind: "unknown" }
  }
  const lookupJson = parseJsonOrUndefined(stdout.trim())

  if (!isJsonObject(lookupJson)) return { kind: "unknown" }
  const { id, container: containerJson } = lookupJson
  const container = readInspectedContainer(containerJson)

  if (typeof id !== "string" || !container) return { kind: "unknown" }
  if (container.name !== instanceName) return { kind: "none" }
  return { kind: "found", container: { ...container, id } }
}

/**
 * Go template that prints a container's env-file label, the env files
 * Compose read, joined by commas: "/srv/vault-cortex/.env,/srv/shared.env".
 */
const ENV_FILE_LABEL_FORMAT = `{{index .Config.Labels "${COMPOSE_ENV_FILE_LABEL}"}}`

/**
 * Whether one of the env-file label values in an inspect's output, one
 * container per line, names one of `envFilePaths`. Compose stores the paths
 * absolute, joined by commas.
 */
export const envFileLabelsName = (params: {
  inspectOutput: string
  envFilePaths: ReadonlyArray<string>
}): boolean => {
  // A folder's path can hold a comma itself, so splitting a label at commas
  // could cut a path in two. Each label is wrapped in commas, and a path
  // matches only whole, between two of them.
  const delimitedLabels = params.inspectOutput.split("\n").map((line) => `,${line.trim()},`)
  return delimitedLabels.some((delimitedLabel) => {
    return params.envFilePaths.some((envFilePath) => delimitedLabel.includes(`,${envFilePath},`))
  })
}

/** Reads `{{json .Created}}` output: the quoted creation time, or undefined when it is not one. */
export const parseImageCreatedAt = (inspectOutput: string): string | undefined => {
  const createdAt = parseJsonOrUndefined(inspectOutput.trim())
  return typeof createdAt === "string" ? createdAt : undefined
}

/**
 * How long one Docker read (the container list, a container inspect, the
 * volume list, an image inspect) may take. Docker can answer `docker info` and
 * then hang on a later call, so a read still running at this limit counts as
 * one Docker could not answer. A machine with hundreds of containers answers
 * in a few seconds.
 */
const DOCKER_LOOKUP_TIMEOUT_MS = 30_000

/**
 * The most output an inspect of every container keeps. Node's 1 MiB default
 * fails on a machine with a few hundred containers, or a few that publish
 * port ranges:
 * - An INSPECTED_CONTAINER_FORMAT line carries the image's labels, about
 *   1.7 KB for the Vault Cortex image.
 * - A PUBLISHED_PORTS_FORMAT line carries one entry per published port.
 * - An ENV_FILE_LABEL_FORMAT line carries each env file a Compose container
 *   was started with.
 */
const CONTAINER_INSPECT_MAX_BUFFER_BYTES = 16 * 1024 * 1024

/** Runs `docker container inspect` on the containers, printing each in `format`. */
const runContainerInspect = (params: {
  format: string
  namesOrIds: ReadonlyArray<string>
}): SpawnSyncReturns<string> => {
  const { format, namesOrIds } = params
  return spawnSync("docker", ["container", "inspect", "--format", format, ...namesOrIds], {
    encoding: "utf8",
    maxBuffer: CONTAINER_INSPECT_MAX_BUFFER_BYTES,
    timeout: DOCKER_LOOKUP_TIMEOUT_MS,
  })
}

/**
 * The full IDs of every container matching `filters` (`docker container ls -aq
 * --filter`), or undefined when Docker's answer can't be read. They are full
 * because the port read matches them against the IDs inspect prints.
 */
const listContainerIds = (filters: ReadonlyArray<string> = []): string[] | undefined => {
  const filterArgs = filters.flatMap((filter) => ["--filter", filter])
  const listResult = spawnSync("docker", ["container", "ls", "-aq", "--no-trunc", ...filterArgs], {
    encoding: "utf8",
    timeout: DOCKER_LOOKUP_TIMEOUT_MS,
  })

  if (listResult.status !== 0) return undefined
  return listResult.stdout.split("\n").filter(Boolean)
}

/**
 * Inspects the listed containers:
 * - A container removed after the listing makes inspect exit 1 while it still
 *   prints the others, so the output is read whatever the exit status.
 * - Every container prints a line here, so with IDs listed, no parsed line at
 *   all means the inspect failed (a template the runtime rejects, or a daemon
 *   that stopped answering): that is undefined, not an empty machine.
 * - No IDs means no inspect at all, since `docker container inspect` refuses
 *   to run without one.
 */
const inspectContainers = (
  containerIds: ReadonlyArray<string>,
): ReadonlyArray<InspectedContainer> | undefined => {
  if (containerIds.length === 0) return []
  const inspectResult = runContainerInspect({
    format: INSPECTED_CONTAINER_FORMAT,
    namesOrIds: containerIds,
  })

  if (inspectResult.error) return undefined
  const containers = parseInspectedContainers(inspectResult.stdout)
  return containers.length > 0 ? containers : undefined
}

/**
 * The paths a Compose label could hold for a folder: the folder as resolved,
 * and with its links followed when that can be read. Compose stores the path
 * it was run with, made absolute, so either can appear.
 */
const composeLabelPaths = (folder: string): ReadonlyArray<string> => {
  const resolvedFolder = resolve(folder)

  try {
    return [...new Set([resolvedFolder, realpathSync.native(resolvedFolder)])]
  } catch {
    // A folder whose links can't be followed is labelled, if at all, by its resolved path.
    return [resolvedFolder]
  }
}

/** Whether a container whose project folder label is one of `folderPaths` exists. */
const lookUpComposeWorkingDirLabels = (
  folderPaths: ReadonlyArray<string>,
): ComposeProjectLookup => {
  const idLists: Array<ReadonlyArray<string> | undefined> = []

  for (const folderPath of folderPaths) {
    const ids = listContainerIds([`label=${COMPOSE_WORKING_DIR_LABEL}=${folderPath}`])

    // A container under one path settles the search, whatever another path's listing does.
    if (ids && ids.length > 0) return "found"
    idLists.push(ids)
  }
  return idLists.some((ids) => !ids) ? "unknown" : "none"
}

/** Whether a container whose env-file label names one of `envFilePaths` exists. */
const lookUpComposeEnvFileLabels = (envFilePaths: ReadonlyArray<string>): ComposeProjectLookup => {
  const labelledIds = listContainerIds([`label=${COMPOSE_ENV_FILE_LABEL}`])

  if (!labelledIds) return "unknown"
  if (labelledIds.length === 0) return "none"
  const inspectResult = runContainerInspect({
    format: ENV_FILE_LABEL_FORMAT,
    namesOrIds: labelledIds,
  })

  if (inspectResult.error) return "unknown"
  if (envFileLabelsName({ inspectOutput: inspectResult.stdout, envFilePaths })) return "found"
  // A container removed after the listing makes inspect exit 1 with a
  // not-found line while it still prints the others; any other error line
  // (a daemon that stopped answering), or none at all (a docker killed by a
  // signal), leaves containers unread.
  const errorLines = readOutputLines(inspectResult.stderr)
  const onlyRemovedContainers =
    errorLines.length > 0 && errorLines.every((line) => NO_SUCH_CONTAINER_PATTERN.test(line))

  const everyContainerRead = inspectResult.status === 0 || onlyRemovedContainers

  return everyContainerRead ? "none" : "unknown"
}

/**
 * The most output one asynchronous docker read keeps. A thousand log lines
 * from the server, which caps each line it logs, fit well inside it.
 */
const ASYNC_READ_MAX_BUFFER_BYTES = 16 * 1024 * 1024

/**
 * Runs a docker command that only reads, without blocking the event loop.
 * Undefined when it exits non-zero, fails to start, or outlasts timeoutMs
 * (the child is then killed): every caller treats that as "no answer".
 */
const readDockerOutput = async (params: {
  args: ReadonlyArray<string>
  timeoutMs: number
}): Promise<{ stdout: string; stderr: string } | undefined> => {
  const { args, timeoutMs } = params
  try {
    return await execFileAsync("docker", args, {
      encoding: "utf8",
      timeout: timeoutMs,
      maxBuffer: ASYNC_READ_MAX_BUFFER_BYTES,
    })
  } catch {
    // A failed read has no outcome but "no answer", which the callers handle.
    return undefined
  }
}

/**
 * How long `docker info` may wait for the daemon. A daemon that has not
 * answered by then counts as not running (classifyDaemonStatus, step 3), so a
 * hung daemon cannot stall the check.
 */
const DAEMON_STATUS_TIMEOUT_MS = 5_000

export const createDockerRunner = (): DockerRunner => ({
  daemonStatus: () => {
    return classifyDaemonStatus(
      spawnSync("docker", ["info"], { timeout: DAEMON_STATUS_TIMEOUT_MS, encoding: "utf8" }),
    )
  },
  // stdout is discarded: `docker run -d` prints only the container ID there,
  // which lands as a raw hex line between the wizard's prompts. stderr stays
  // inherited — image-pull progress and error output print live, which the
  // "see output above" failure messages rely on.
  dockerRun: (params) => {
    return (
      spawnSync("docker", buildDockerRunArgs(params), {
        stdio: ["ignore", "ignore", "inherit"],
      }).status === 0
    )
  },
  pullImage: (image) => spawnSync("docker", ["pull", image], { stdio: "inherit" }).status === 0,
  stopAndRemoveContainer: (nameOrId) => {
    return spawnSync("docker", ["rm", "-f", nameOrId]).status === 0
  },
  // The printed name is compared because Docker falls back to container-ID
  // prefixes, so an all-hex name ("2025") could match another container.
  // It takes no timeout because callers read undefined as no container, so a
  // timed-out read would let `down` report nothing to stop. Waiting on a hung
  // Docker removes nothing.
  findContainer: (instanceName) => {
    const inspectResult = spawnSync(
      "docker",
      ["container", "inspect", "--format", NAME_IMAGE_AND_ID_FORMAT, instanceName],
      { encoding: "utf8" },
    )

    if (inspectResult.status !== 0) return undefined
    return parseFoundContainer({ inspectOutput: inspectResult.stdout, instanceName })
  },
  lookUpInstallContainer: (instanceName) => {
    const inspectResult = runContainerInspect({
      format: INSTALL_CONTAINER_FORMAT,
      namesOrIds: [instanceName],
    })

    // A timeout or a docker that would not start gives no answer to read.
    if (inspectResult.error) return { kind: "unknown" }
    return parseInstallContainerLookup({
      exitStatus: inspectResult.status,
      stdout: inspectResult.stdout,
      stderr: inspectResult.stderr,
      instanceName,
    })
  },
  imageCreatedAt: (image) => {
    const inspectResult = spawnSync(
      "docker",
      ["image", "inspect", "--format", "{{json .Created}}", image],
      { encoding: "utf8", timeout: DOCKER_LOOKUP_TIMEOUT_MS },
    )

    if (inspectResult.error || inspectResult.status !== 0) return undefined
    return parseImageCreatedAt(inspectResult.stdout)
  },
  // Compose reads .env only from the project folder or from an --env-file.
  // It labels its containers with the project folder, and with the env files
  // when --env-file is given, so a project that reads this .env under a name
  // other than INSTANCE_NAME carries one of those labels.
  lookUpComposeProjectReading: (installDir) => {
    const folderPaths = composeLabelPaths(installDir)
    const workingDirLookup = lookUpComposeWorkingDirLabels(folderPaths)

    if (workingDirLookup !== "none") return workingDirLookup
    return lookUpComposeEnvFileLabels(folderPaths.map((folderPath) => join(folderPath, ".env")))
  },
  volumeExists: (volumeName) => {
    return spawnSync("docker", ["volume", "inspect", volumeName]).status === 0
  },
  publishedHostPorts: () => {
    const containerIds = listContainerIds()

    if (!containerIds) return undefined
    if (containerIds.length === 0) return []
    const inspectResult = runContainerInspect({
      format: PUBLISHED_PORTS_FORMAT,
      namesOrIds: containerIds,
    })

    if (inspectResult.error) return undefined
    return parsePublishedHostPorts({
      containerIds,
      exitStatus: inspectResult.status,
      stdout: inspectResult.stdout,
      stderr: inspectResult.stderr,
    })
  },
  listContainers: () => {
    const containerIds = listContainerIds()

    if (!containerIds) return undefined
    return inspectContainers(containerIds)
  },
  listVolumeNames: () => {
    const listResult = spawnSync("docker", ["volume", "ls", "--format", "{{.Name}}"], {
      encoding: "utf8",
      timeout: DOCKER_LOOKUP_TIMEOUT_MS,
    })

    if (listResult.status !== 0) return undefined
    return listResult.stdout.split("\n").filter(Boolean)
  },
  // Async spawn, not spawnSync: --follow streams until interrupted, and the
  // exit code must be observable after the stream closes.
  streamLogs: (params) => {
    return new Promise((resolveExitCode) => {
      const child = spawn("docker", buildDockerLogsArgs(params), {
        stdio: ["ignore", "inherit", "inherit"],
      })
      // ctrl-C delivers SIGINT to the whole foreground process group. Node's
      // default disposition would kill this process before the child's
      // "close" event fires; this no-op keep-alive lets the docker child
      // exit on its own SIGINT, the streams flush, and the exit code
      // propagate. The listener goes once used or once the stream ends, so
      // later ctrl-Cs behave normally.
      const keepAliveOnSigint = (): void => {}
      process.once("SIGINT", keepAliveOnSigint)
      const finish = (exitCode: number): void => {
        process.off("SIGINT", keepAliveOnSigint)
        resolveExitCode(exitCode)
      }
      child.once("error", (spawnError) => {
        // Event handler, not a catch — but the same "never swallow" rule
        // applies: without this line a spawn failure is a bare exit 1.
        process.stderr.write(`vault-cortex: could not run docker logs — ${spawnError.message}\n`)
        finish(1)
      })
      // A null code means the child died to a signal — report the shell
      // convention for ctrl-C (128 + SIGINT = 130).
      child.once("close", (code) => finish(code ?? 130))
    })
  },
  containerState: async ({ instanceName, timeoutMs }) => {
    const inspectOutput = await readDockerOutput({
      args: ["container", "inspect", "--format", CONTAINER_STATE_FORMAT, instanceName],
      timeoutMs,
    })

    if (!inspectOutput) return undefined
    return parseContainerState(inspectOutput.stdout)
  },
  earlierRunLogLines: async ({ instanceName, until, timeoutMs }) => {
    const logsOutput = await readDockerOutput({
      args: buildEarlierRunLogsArgs({ instanceName, until }),
      timeoutMs,
    })

    if (!logsOutput) return undefined
    return mergeTimestampedLogLines(logsOutput)
  },
})
