/** Container harness shared by the image-boot and upgrade tiers.
 *
 *  - Every Docker call goes through `execFile` with an argv array, never a
 *    shell string, so container names, env values, and mount paths are
 *    passed verbatim.
 *  - Every container and named volume it creates carries the run's label
 *    (`RUN_LABEL_KEY`), which the run teardown uses to remove leftovers. */

import { execFile } from "node:child_process"
import { randomBytes } from "node:crypto"
import { resolve } from "node:path"
import { promisify } from "node:util"
import { setTimeout as sleep } from "node:timers/promises"
import { inject } from "vitest"

const execFileAsync = promisify(execFile)

/** The label every container and named volume of one test run carries. The
 *  global teardown (helpers/image-boot-global-setup.ts) removes exactly the
 *  objects whose label holds its run's ID. arch_smoke.yml finds every run's
 *  objects by the key alone. */
const RUN_LABEL_KEY = "vault-cortex.test-run"

/** The `key=value` label of the run with this ID. */
export const runLabel = (runId: string): string => `${RUN_LABEL_KEY}=${runId}`

/** This run's ID, read when called because `inject` works only inside a test
 *  worker, and the global setup imports this module too. */
const currentRunId = (): string => inject("dockerRunId")

export const runLabelArgs = (): string[] => ["--label", runLabel(currentRunId())]

/** A new container, volume or image name, which tells a reader of `docker ps` or
 *  of arch_smoke.yml's container diagnostics which run and scenario left it. */
export const uniqueRunObjectName = (imageTarget: "remote" | "local", scenario: string): string => {
  // The dashes go so that the run is one segment of the dash-separated name.
  // Twelve hex characters keep names short and still tell runs apart.
  const runNamePart = currentRunId().replaceAll("-", "").slice(0, 12)
  // The random suffix gives a second boot of one scenario in the same run (`--retry`)
  // its own name. Without it, the retry would collide with a container the failed
  // attempt left, or reuse that attempt's volumes.
  return `${imageTarget}-boot-${runNamePart}-${scenario}-${randomBytes(4).toString("hex")}`
}

const runLabelFilterArgs = (): string[] => ["--filter", `label=${runLabel(currentRunId())}`]

/** Lines of `docker` output, with blank lines dropped. */
export const outputLines = (output: string): string[] => output.split("\n").filter(Boolean)

/** Raised from execFile's 1 MB default so a long boot's logs are read whole.
 *  Output past this limit makes the call throw instead of returning. */
const DOCKER_OUTPUT_LIMIT_BYTES = 64 * 1024 * 1024

/** Path of the real obsidian-headless CLI inside the image — the target of
 *  the `.bin/ob` symlink on PATH. Mounting the stub here (not over the
 *  symlink) keeps the override explicit about which file it replaces. */
export const OB_CLI_PATH_IN_IMAGE = "/opt/obsidian-headless/node_modules/obsidian-headless/cli.js"

export const FIXTURES_PATH = resolve(import.meta.dirname, "fixtures")

const OB_STUB_PATH = resolve(FIXTURES_PATH, "ob")

/** Path of the server's built move module inside the image. */
const MOVER_PATH_IN_IMAGE = "/app/dist/src/vault-mcp/vault-operations/mover.js"

/** Port the MCP server listens on inside the container (Dockerfile `PORT`). */
const CONTAINER_PORT = 8000

export type CommandResult = {
  code: number
  stdout: string
  stderr: string
}

/** Run `docker <argv>` and capture the outcome without throwing on a non-zero
 *  exit — callers decide whether a failure is an error or the expected
 *  result (e.g. `test -e` returning 1). It still throws when Docker cannot
 *  start, is killed by a signal, or prints more than DOCKER_OUTPUT_LIMIT_BYTES. */
export const docker = async (argv: string[]): Promise<CommandResult> => {
  try {
    const { stdout, stderr } = await execFileAsync("docker", argv, {
      maxBuffer: DOCKER_OUTPUT_LIMIT_BYTES,
    })
    return { code: 0, stdout, stderr }
  } catch (error) {
    if (!isExecFileError(error)) throw error
    return { code: error.code, stdout: error.stdout, stderr: error.stderr }
  }
}

type ExecFileError = Error & { code: number; stdout: string; stderr: string }

const isExecFileError = (error: unknown): error is ExecFileError => {
  return (
    error instanceof Error &&
    typeof Reflect.get(error, "code") === "number" &&
    typeof Reflect.get(error, "stdout") === "string" &&
    typeof Reflect.get(error, "stderr") === "string"
  )
}

/** Run `docker <argv>` and throw with the captured stderr when it fails. */
export const dockerOrThrow = async (argv: string[]): Promise<string> => {
  const result = await docker(argv)

  if (result.code !== 0) {
    throw new Error(`docker ${argv.join(" ")} exited ${result.code}: ${result.stderr.trim()}`)
  }
  return result.stdout
}

type RunContainerOptions = {
  name: string
  image: string
  env: Record<string, string>
  /** `host-path-or-volume:container-path[:ro]` mount specs. */
  volumes: string[]
  /** Publish the MCP port on an OS-assigned loopback port. */
  publishPort: boolean
  /** Runs the server as this user in place of the image's. */
  user?: string
}

export type ContainerHandle = {
  name: string
  /** Remove the container and every volume it created. */
  cleanup: () => Promise<void>
}

/** Starts the image unchanged.
 *
 *  The returned cleanup removes the container together with its anonymous
 *  volumes (`rm -v`); named volumes passed in `volumes` are removed
 *  explicitly, since `rm -v` leaves those alone. A removal that fails
 *  throws, naming the container or volume, so the scenario that leaked the
 *  object fails. */
export const runImageContainer = async ({
  name,
  image,
  env,
  volumes,
  publishPort,
  user,
}: RunContainerOptions): Promise<ContainerHandle> => {
  const envArgs = Object.entries(env).flatMap(([key, value]) => ["-e", `${key}=${value}`])
  const volumeArgs = volumes.flatMap((spec) => ["-v", spec])
  // `127.0.0.1::<port>` leaves the host port to Docker; `publishedPort` reads
  // it back, so parallel runs never collide on a fixed port.
  const publishArgs = publishPort ? ["-p", `127.0.0.1::${CONTAINER_PORT}`] : []
  const userArgs = user ? ["--user", user] : []

  const namedVolumes = await createNamedVolumes(volumes)

  // - `--pull=never` keeps Docker off the registries. The image under test is
  //   always local, and a pull for a missing tag could run a published image
  //   instead of the branch's build.
  // - A start that fails after Docker created the container leaves it behind
  //   with the run label, so the run teardown prints its state and removes it.
  await dockerOrThrow([
    "run",
    "-d",
    "--pull=never",
    "--name",
    name,
    ...runLabelArgs(),
    ...envArgs,
    ...volumeArgs,
    ...publishArgs,
    ...userArgs,
    image,
  ])

  const cleanup = async (): Promise<void> => {
    // Sequential on purpose: a named volume is still in use until the
    // container is gone, so its removal only runs once `rm` succeeded.
    await dockerOrThrow(["rm", "-f", "-v", name])

    const runVolumes = await listRunVolumes()
    const ownedVolumes = namedVolumes.filter((volume) => runVolumes.has(volume))

    if (ownedVolumes.length > 0) {
      await dockerOrThrow(["volume", "rm", "-f", ...ownedVolumes])
    }
  }

  return { name, cleanup }
}

/** Start a detached container from the image under test with exactly one
 *  file swapped: the `ob` stub is bind-mounted read-only over the real Sync
 *  client's `cli.js`, so every `ob` call that the init chain makes hits the
 *  stub while the s6 chain, `init-first-sync`, and the volumes stay real.
 *  That single mount is what lets the tests run without Sync credentials. */
export const runContainer = (options: RunContainerOptions): Promise<ContainerHandle> => {
  // The upgrade tier mounts this stand-in in the last released image too.
  return runImageContainer({
    ...options,
    volumes: [`${OB_STUB_PATH}:${OB_CLI_PATH_IN_IMAGE}:ro`, ...options.volumes],
  })
}

/** Names of the volumes that carry this run's label. */
const listRunVolumes = async (): Promise<ReadonlySet<string>> => {
  const listing = await dockerOrThrow(["volume", "ls", "-q", ...runLabelFilterArgs()])
  return new Set(outputLines(listing))
}

/** Creates the named volume with this run's label, and throws when a volume of
 *  that name exists without it. `docker volume create` returns an existing
 *  volume unchanged, so without the check this run would seed, and its cleanup
 *  delete, a volume another run made. */
const ensureRunVolume = async (name: string): Promise<void> => {
  await dockerOrThrow(["volume", "create", ...runLabelArgs(), name])

  const runVolumes = await listRunVolumes()

  if (!runVolumes.has(name)) {
    throw new Error(`volume ${name} exists without this run's ${RUN_LABEL_KEY} label`)
  }
}

/** Creates the named volumes among the mount specs with this run's label, and
 *  returns their names. `docker run -v` would create a missing volume without the
 *  label, and the run teardown would never find that volume. */
const createNamedVolumes = async (volumes: ReadonlyArray<string>): Promise<string[]> => {
  const namedVolumes = volumes.map(findNamedVolume).filter((volume) => volume !== undefined)

  for (const volume of namedVolumes) {
    await ensureRunVolume(volume)
  }
  return namedVolumes
}

/** Runs one command in a throwaway container of the image, in place of the
 *  image's own entrypoint, and returns what the command prints. */
export const runCommandInImage = async (options: {
  image: string
  entrypoint: string
  args: ReadonlyArray<string>
  /** `docker run -v` specs. A named volume gets this run's label. */
  volumes: ReadonlyArray<string>
  /** When this is left out, the command runs as the image's own user. */
  user?: string
  /** When this is left out, Docker picks a name. */
  name?: string
}): Promise<string> => {
  const { image, entrypoint, args, volumes, user, name } = options
  await createNamedVolumes(volumes)

  return dockerOrThrow([
    "run",
    "--rm",
    // A pull could run a published image instead of the one under test.
    "--pull=never",
    ...runLabelArgs(),
    ...(name ? ["--name", name] : []),
    ...(user ? ["--user", user] : []),
    "--entrypoint",
    entrypoint,
    ...volumes.flatMap((spec) => ["-v", spec]),
    image,
    ...args,
  ])
}

/** Run fixtures/sync-engine-oracle.ts inside the image against the image's
 *  own obsidian-headless CLI, and return what it prints: one JSON line per
 *  scenario. Runs `node` with the entrypoint bypassed, so the s6 init chain
 *  never starts. */
const runOracleInImage = async (params: {
  image: string
  oracleArgs: string[]
}): Promise<string> => {
  return runCommandInImage({
    image: params.image,
    entrypoint: "node",
    args: ["--no-warnings", "/fixtures/sync-engine-oracle.ts", ...params.oracleArgs],
    volumes: [`${FIXTURES_PATH}:/fixtures:ro`],
  })
}

/** What the engine does with the files init-first-sync queues or drops. */
export const runSyncEngineOracle = async (image: string): Promise<string> => {
  return runOracleInImage({ image, oracleArgs: [OB_CLI_PATH_IN_IMAGE] })
}

/** What the engine pushes while the image's own server code renames a note. */
export const runRenameOracle = async (image: string): Promise<string> => {
  return runOracleInImage({ image, oracleArgs: [OB_CLI_PATH_IN_IMAGE, MOVER_PATH_IN_IMAGE] })
}

/** Node one-liner that prints how many files the sync state under a config
 *  directory records as present locally — the same query init-first-sync
 *  runs. Prints 0 when no store exists. Takes the config directory as its
 *  argument. */
const COUNT_SYNC_STATE_FILES_SCRIPT = `
  const { readdirSync, existsSync } = require("node:fs")
  const { join } = require("node:path")
  const { DatabaseSync } = require("node:sqlite")
  const syncRoot = join(process.argv[1], "obsidian-headless", "sync")
  const stores = existsSync(syncRoot)
    ? readdirSync(syncRoot).map((vaultId) => join(syncRoot, vaultId, "state.db")).filter(existsSync)
    : []
  const storeCounts = stores.map((file) => {
    const db = new DatabaseSync(file, { readOnly: true })
    const { count } = db.prepare("SELECT COUNT(*) AS count FROM local_files WHERE COALESCE(json_extract(data, ?), 0) = 0").get("$.folder")
    db.close()
    return count
  })
  const knownFiles = storeCounts.reduce((total, count) => total + count, 0)
  console.log(knownFiles)
`

/** How many files the device's sync state (under `configDir` inside the
 *  container) records as present locally. */
export const countSyncStateFiles = async ({
  name,
  configDir,
}: {
  name: string
  configDir: string
}): Promise<number> => {
  const output = await dockerOrThrow([
    "exec",
    name,
    "node",
    "--no-warnings",
    "-e",
    COUNT_SYNC_STATE_FILES_SCRIPT,
    configDir,
  ])
  return Number(output.trim())
}

/** The paths queued for download in the stub vault's sync state (under
 *  `configDir` inside the container), in the order the client takes them. */
export const readQueuedPaths = async ({
  name,
  configDir,
}: {
  name: string
  configDir: string
}): Promise<unknown> => {
  const output = await dockerOrThrow([
    "exec",
    name,
    "node",
    "--no-warnings",
    "-e",
    `
      const { DatabaseSync } = require("node:sqlite")
      const db = new DatabaseSync(process.argv[1], { readOnly: true })
      const rows = db.prepare("SELECT path FROM pending_files ORDER BY uid").all()
      console.log(JSON.stringify(rows.map((row) => row.path)))
    `,
    `${configDir}/obsidian-headless/sync/ci-vault-id/state.db`,
  ])
  return JSON.parse(output)
}

/** Seed a named config volume with sync state recording `knownFiles` local
 *  files before any container mounts it — how a scenario fakes a device
 *  that has synced before. Runs `node` from the image under test with its
 *  entrypoint bypassed, so the s6 init chain never starts and no other image
 *  has to be pulled. */
export const seedSyncState = async ({
  image,
  volume,
  mountPath,
  knownFiles,
}: {
  image: string
  volume: string
  /** Where the volume is mounted for the seeding run. */
  mountPath: string
  knownFiles: number
}): Promise<void> => {
  await runCommandInImage({
    image,
    entrypoint: "node",
    args: [
      "--no-warnings",
      "-e",
      `
      const { mkdirSync } = require("node:fs")
      const { join } = require("node:path")
      const { DatabaseSync } = require("node:sqlite")
      const stateDir = join(process.argv[1], "obsidian-headless", "sync", "seeded-vault-id")
      mkdirSync(stateDir, { recursive: true })
      const db = new DatabaseSync(join(stateDir, "state.db"))
      db.exec("CREATE TABLE local_files (path TEXT PRIMARY KEY, data TEXT NOT NULL)")
      const insert = db.prepare("INSERT INTO local_files VALUES (?, ?)")
      for (let i = 0; i < Number(process.argv[2]); i += 1) insert.run("note-" + i + ".md", "{}")
      db.close()
    `,
      mountPath,
      String(knownFiles),
    ],
    volumes: [`${volume}:${mountPath}`],
  })
}

/** Seed a named config volume with a Sync token file at the path the Sync
 *  client reads (`<config home>/obsidian-headless/auth_token`) — how a
 *  scenario fakes a device whose token came from the /setup page on an
 *  earlier boot. Runs `node` from the image under test with the entrypoint
 *  bypassed. */
export const seedSyncToken = async ({
  image,
  volume,
  mountPath,
  configDir,
  token,
}: {
  image: string
  volume: string
  /** Where the volume is mounted for the seeding run — the same path the
   *  scenario mounts it at. */
  mountPath: string
  /** The Sync client's config home inside that mount (XDG_CONFIG_HOME). */
  configDir: string
  token: string
}): Promise<void> => {
  await runCommandInImage({
    image,
    entrypoint: "node",
    args: [
      "--no-warnings",
      "-e",
      `
      const { mkdirSync, writeFileSync } = require("node:fs")
      const { join } = require("node:path")
      const tokenDir = join(process.argv[1], "obsidian-headless")
      mkdirSync(tokenDir, { recursive: true, mode: 0o700 })
      writeFileSync(join(tokenDir, "auth_token"), process.argv[2], { mode: 0o600 })
    `,
      configDir,
      token,
    ],
    volumes: [`${volume}:${mountPath}`],
  })
}

/** Seed a named config volume with one vault's Sync setup
 *  (`obsidian-headless/sync/<vaultId>/config.json`) before any container
 *  mounts it — how a scenario fakes a volume set up for another vault. Runs
 *  `node` from the image under test with the entrypoint bypassed. */
export const seedSyncSetup = async ({
  image,
  volume,
  mountPath,
  vaultId,
  configJson,
}: {
  image: string
  volume: string
  /** Where the volume is mounted for the seeding run, which is also the
   *  Sync client's config home. */
  mountPath: string
  vaultId: string
  configJson: string
}): Promise<void> => {
  await runCommandInImage({
    image,
    entrypoint: "node",
    args: [
      "--no-warnings",
      "-e",
      `
      const { mkdirSync, writeFileSync } = require("node:fs")
      const { join } = require("node:path")
      const setupDir = join(process.argv[1], "obsidian-headless", "sync", process.argv[2])
      mkdirSync(setupDir, { recursive: true })
      writeFileSync(join(setupDir, "config.json"), process.argv[3])
    `,
      mountPath,
      vaultId,
      configJson,
    ],
    volumes: [`${volume}:${mountPath}`],
  })
}

/** Raw bytes of a file on a named volume, read by a throwaway container from
 *  the image under test — how a scenario reads what a boot that stopped
 *  itself left on its volume. */
export const readVolumeFile = async ({
  image,
  volume,
  mountPath,
  path,
}: {
  image: string
  volume: string
  mountPath: string
  path: string
}): Promise<string> => {
  return runCommandInImage({
    image,
    entrypoint: "cat",
    args: [path],
    volumes: [`${volume}:${mountPath}`],
  })
}

/** Port the in-container stand-in for api.obsidian.md listens on; the
 *  setup-mode scenarios point OBSIDIAN_API_URL at it. */
export const FAKE_OBSIDIAN_API_PORT = 9797

/** Credentials the stand-in accepts, and the token it hands out. Deliberately
 *  low-entropy so secret scanners never flag them. */
export const FAKE_OBSIDIAN_ACCOUNT = {
  email: "ci@example.test",
  password: "ci-password",
  token: "fake-sync-token-from-setup-page",
  name: "CI User",
}

/** Node one-liner for the stand-in: /user/signin answers the fake account's
 *  token, /vault/list answers one unencrypted vault named by argv[1]. */
const FAKE_OBSIDIAN_API_SCRIPT = `
  const http = require("node:http")
  const vaultName = process.argv[1]
  const account = JSON.parse(process.argv[2])
  http.createServer((request, response) => {
    let body = ""
    request.on("data", (chunk) => { body += chunk })
    request.on("end", () => {
      const parsed = JSON.parse(body || "{}")
      response.setHeader("content-type", "application/json")
      if (request.url === "/user/signin") {
        const accepted = parsed.email === account.email && parsed.password === account.password
        response.end(JSON.stringify(accepted
          ? { token: account.token, name: account.name, email: account.email }
          : { error: "Invalid email or password" }))
        return
      }
      if (request.url === "/vault/list") {
        response.end(JSON.stringify({ vaults: [{ id: "v1", name: vaultName, password: "srv" }], shared: [] }))
        return
      }
      response.statusCode = 404
      response.end("{}")
    })
  }).listen(${FAKE_OBSIDIAN_API_PORT}, "127.0.0.1")
`

/** Start the api.obsidian.md stand-in inside the container (detached) and
 *  wait until it answers, so the setup server's sign-in call has somewhere
 *  to go without any host networking assumptions. */
export const startFakeObsidianApiInContainer = async ({
  name,
  vaultName,
}: {
  name: string
  vaultName: string
}): Promise<void> => {
  await dockerOrThrow([
    "exec",
    "-d",
    "--user",
    "obsidian",
    name,
    "node",
    "--no-warnings",
    "-e",
    FAKE_OBSIDIAN_API_SCRIPT,
    vaultName,
    JSON.stringify(FAKE_OBSIDIAN_ACCOUNT),
  ])
  const probeScript = `fetch("http://127.0.0.1:${FAKE_OBSIDIAN_API_PORT}/vault/list", { method: "POST", body: "{}" }).then((r) => process.exit(r.ok ? 0 : 1)).catch(() => process.exit(1))`
  for (let attempt = 0; attempt < 20; attempt += 1) {
    const probe = await execInContainer(name, ["node", "-e", probeScript])

    if (probe.code === 0) return
    await sleep(250)
  }
  throw new Error(`fake Obsidian API in ${name} did not start`)
}

/** The exit code Docker recorded for a stopped container. */
export const containerExitCode = async (name: string): Promise<number> => {
  const output = await dockerOrThrow(["inspect", "-f", "{{.State.ExitCode}}", name])
  return Number(output.trim())
}

/** `docker start` on a stopped container — the same container, the same
 *  volumes, a fresh boot; how the tests stand in for a platform's restart
 *  policy. */
export const startContainer = async (name: string): Promise<void> => {
  await dockerOrThrow(["start", name])
}

/** The named-volume half of a `name:/path` mount spec, or undefined for a bind
 *  mount (absolute host path) — Docker treats a source without a leading
 *  slash as a volume name. */
const findNamedVolume = (spec: string): string | undefined => {
  if (spec.startsWith("/")) return undefined
  return spec.split(":")[0]
}

/** The loopback port Docker assigned to the container's MCP port. */
export const publishedPort = async (name: string): Promise<number> => {
  const mapping = await dockerOrThrow(["port", name, `${CONTAINER_PORT}/tcp`])
  // `docker port` prints one `host:port` line per address family; the
  // loopback publish yields `127.0.0.1:NNNNN`.
  const firstLine = mapping.split("\n")[0] ?? ""
  const port = Number(firstLine.split(":").at(-1))

  if (!Number.isInteger(port) || port <= 0) {
    throw new Error(`could not parse published port from "${mapping.trim()}"`)
  }
  return port
}

const isRunning = async (name: string): Promise<boolean> => {
  const state = await dockerOrThrow(["inspect", "-f", "{{.State.Running}}", name])
  return state.trim() === "true"
}

/** The container's stdout and stderr merged into one string.
 *  - Docker records the two streams separately, so lines written close
 *    together on different streams can come back in either order. Check
 *    line order with containerLogStreams instead.
 *  - Merging needs one pipe, so this is the one Docker call that goes
 *    through `sh`. The name is passed as a positional argument rather than
 *    spliced into the command string.
 *  - `since` narrows to lines after a Docker timestamp, which is how the
 *    restart scenarios ignore the first boot's output. */
export const containerLogs = async (name: string, since?: string): Promise<string> => {
  const sinceArgs = since ? ["--since", since] : []
  const { stdout } = await execFileAsync(
    "sh",
    ["-c", 'docker logs "$@" 2>&1', "sh", ...sinceArgs, name],
    {
      maxBuffer: DOCKER_OUTPUT_LIMIT_BYTES,
    },
  )
  return stdout
}

/** The container's stdout and stderr, each in the order the container wrote
 *  it. */
export const containerLogStreams = async (
  name: string,
): Promise<{ stdout: string; stderr: string }> => {
  const result = await docker(["logs", name])

  if (result.code !== 0) {
    throw new Error(`docker logs ${name} exited ${result.code}: ${result.stderr.trim()}`)
  }
  return { stdout: result.stdout, stderr: result.stderr }
}

const HEALTHZ_ATTEMPT_TIMEOUT_MS = 5_000

/** Poll `/healthz` until it answers 200, failing early — with the container
 *  logs attached — if the container stops first, so an init-chain failure
 *  reads as the script's ERROR line rather than a bare timeout. */
export const waitForHealthz = async ({
  name,
  port,
  deadlineMs,
}: {
  name: string
  port: number
  deadlineMs: number
}): Promise<void> => {
  const deadline = Date.now() + deadlineMs
  while (Date.now() < deadline) {
    if (!(await isRunning(name))) {
      throw new Error(
        `container ${name} stopped before /healthz answered:\n${await containerLogs(name)}`,
      )
    }
    // Each attempt is capped at the shorter of 5 s and the remaining budget:
    // a server that accepts the connection but never answers would otherwise
    // hold `fetch` open past the deadline and the failure would surface as a
    // bare hook timeout with no logs attached.
    const attemptTimeoutMs = Math.max(
      0,
      Math.min(HEALTHZ_ATTEMPT_TIMEOUT_MS, deadline - Date.now()),
    )
    try {
      const response = await fetch(`http://127.0.0.1:${port}/healthz`, {
        signal: AbortSignal.timeout(attemptTimeoutMs),
      })

      if (response.ok) return
    } catch {
      // Connection refused while the server is still booting, or an attempt
      // that timed out — keep polling.
    }
    await sleep(500)
  }
  throw new Error(
    `container ${name} did not answer /healthz within ${deadlineMs}ms:\n${await containerLogs(name)}`,
  )
}

/** Wait for the container to stop on its own (a one-shot init script failed
 *  and S6_BEHAVIOUR_IF_STAGE2_FAILS=2 halted the container). Kills the
 *  container at the deadline so a check that failed to fire cannot hang the
 *  suite. */
export const waitForStopped = async ({
  name,
  deadlineMs,
}: {
  name: string
  deadlineMs: number
}): Promise<void> => {
  const deadline = Date.now() + deadlineMs
  while (Date.now() < deadline) {
    if (!(await isRunning(name))) return
    await sleep(500)
  }
  await docker(["kill", name])
  throw new Error(
    `container ${name} was still running after ${deadlineMs}ms:\n${await containerLogs(name)}`,
  )
}

/** Run a command inside the container and report its outcome — non-zero
 *  exits are data here (`test -e` on an absent path), not errors. */
export const execInContainer = (name: string, argv: string[]): Promise<CommandResult> => {
  return docker(["exec", name, ...argv])
}

/** Raw bytes of a file inside the container — no trimming, so a stray
 *  trailing newline in a `container_environment` value fails an exact
 *  assertion. */
export const readContainerFile = ({
  name,
  path,
}: {
  name: string
  path: string
}): Promise<string> => dockerOrThrow(["exec", name, "cat", path])

/** Whether a path exists inside the container, via `test -e`'s exit code
 *  rather than a failed `cat` (which could also mean a permissions error). */
export const pathExistsInContainer = async ({
  name,
  path,
}: {
  name: string
  path: string
}): Promise<boolean> => {
  const result = await execInContainer(name, ["test", "-e", path])
  return result.code === 0
}

/** Sorted regular-file paths under a directory inside the container. */
export const listFilesInContainer = async ({
  name,
  directory,
}: {
  name: string
  directory: string
}): Promise<string[]> => {
  const listing = await dockerOrThrow(["exec", name, "find", directory, "-type", "f"])
  return outputLines(listing).toSorted()
}
