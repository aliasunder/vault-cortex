import {
  instanceVolumeMounts,
  type ContainerState,
  type DockerRunner,
  type InstallContainer,
  type PublishedPort,
} from "../adapters/docker.js"
import { envFile } from "../adapters/env-file.js"
import { PROBE_TIMEOUT_MS, probeHealth } from "../adapters/health.js"
import { hostPort } from "../adapters/host-port.js"
import type { Prompts } from "../adapters/prompts.js"
import { hostHealthUrl } from "../rules/bind-address.js"
import { stripQuotedEnvValues } from "../rules/env-edits.js"
import {
  buildRestartLoopMessage,
  FIRST_RESTART_LINE,
  healthPollTimeoutMs,
  healthTimeoutMessage,
  REPEAT_EXIT_LINE,
  selectExitReasonLines,
  stillWaitingLine,
  missingReasonLine,
} from "../rules/health-wait.js"
import {
  buildContainerRemovalFailedMessage,
  buildDaemonUnavailableMessage,
  buildDockerRunFailedMessage,
  buildEnvUnquoteFailedMessage,
  buildPortListUnreadMessage,
  buildPortTakenMessage,
  buildServerAddressMessage,
  buildSetupModeMessage,
  describeComposeFileStart,
  describeComposeInstallRefusal,
  describeOtherStorageRefusal,
  vaultCortexCommand,
  type DoneBeforeRefusal,
  type RecreateCommand,
  type StartStatus,
} from "../rules/messages.js"
import { findConflictingContainer, ownContainerHoldsPort, withoutBrackets } from "../rules/ports.js"
import type { Deployment } from "./deployment.js"
import { resolveInstallManager } from "./install-manager.js"

type ContainerStartDeps = { prompts: Prompts; docker: DockerRunner; fetchFn: typeof fetch }

/** Rewrites the .env without quotes around its values, when any value is quoted. */
const unquoteEnvFile = (envFilePath: string): void => {
  const envContent = envFile.read(envFilePath)

  if (!envContent) return
  const unquotedEnvContent = stripQuotedEnvValues(envContent)

  if (unquotedEnvContent !== envContent) envFile.replace(envFilePath, unquotedEnvContent)
}

const DEFAULT_HEALTH_WAIT_LABEL = "Waiting for the server to come up"

/** The pause between two health requests during the wait. */
const HEALTH_POLL_INTERVAL_MS = 2_000

/**
 * The longest one Docker read during the wait may take: a container
 * inspect, or the read of an earlier run's log. A wedged runtime then costs
 * the wait seconds, never more than the time it has left.
 */
const DOCKER_READ_TIMEOUT_MS = 5_000

/**
 * One-shot informational probe of the public /healthz after a confirmed
 * container start. Never a gate: a failure warns and the command still
 * succeeds — before HTTPS/ingress access is set up an unreachable public URL
 * is the expected state, and this machine's result doesn't prove the same
 * for other devices (a VPS may not reach its own public address). It returns
 * void, so no caller can let the result change the command's outcome.
 */
const reportPublicUrlProbe = async (
  publicUrl: string,
  deps: { prompts: Prompts; fetchFn: typeof fetch },
): Promise<void> => {
  const { prompts, fetchFn } = deps
  const healthUrl = `${publicUrl}/healthz`
  const spinner = prompts.spinner()
  spinner.start(`Checking the public URL (${healthUrl})`)
  const publicUrlAnswer = await probeHealth({ url: healthUrl }, fetchFn)

  if (publicUrlAnswer !== "down") {
    spinner.stop(`Public URL responds — ${healthUrl} answered from this machine.`)
    return
  }
  spinner.stop(`No answer from ${healthUrl} yet.`)
  prompts.warn(
    "The server is up, but its public URL didn't answer from this machine.\n" +
      "That's expected until HTTPS access is set up — and\n" +
      "some networks keep a server from reaching its own public address even\n" +
      "when other devices can. Once access is set up, check from any device:\n" +
      `  curl ${healthUrl}`,
  )
}

type WaitContext = {
  url: string
  instanceName: string
  deadline: number
  onFirstExit: (reasonLines: ReadonlyArray<string>) => void
}

const timeLeftMs = (deadline: number): number => Math.max(0, deadline - Date.now())

const pause = (pauseMs: number): Promise<void> => {
  return new Promise((resolvePause) => setTimeout(resolvePause, pauseMs))
}

/**
 * The lines that say why the run that exited just before `until` ended: the
 * log up to `until` ends with that run's last lines, which
 * selectExitReasonLines keeps. Empty when the read fails or the time left
 * runs out first.
 */
const readExitReasonLines = async (
  params: { context: WaitContext; until: string },
  docker: DockerRunner,
): Promise<ReadonlyArray<string>> => {
  const { context, until } = params
  const timeoutMs = Math.min(DOCKER_READ_TIMEOUT_MS, timeLeftMs(context.deadline))

  if (timeoutMs === 0) return []
  const logLines = await docker.earlierRunLogLines({
    instanceName: context.instanceName,
    until,
    timeoutMs,
  })
  return selectExitReasonLines(logLines ?? [])
}

/** Prints the reason lines, or where to find them when there are none. */
const printExitReason = (
  params: { reasonLines: ReadonlyArray<string>; instanceName: string },
  prompts: Prompts,
): void => {
  const { reasonLines, instanceName } = params

  if (reasonLines.length === 0) {
    prompts.warn(missingReasonLine(instanceName))
    return
  }
  prompts.print(reasonLines.join("\n"))
}

/**
 * Asks Docker about the container after /healthz did not answer. Undefined
 * ("no news") when the inspect fails, outlasts its bound or finds nothing.
 */
const readContainerState = async (
  context: WaitContext,
  docker: DockerRunner,
): Promise<ContainerState | undefined> => {
  const timeoutMs = Math.min(DOCKER_READ_TIMEOUT_MS, timeLeftMs(context.deadline))

  if (timeoutMs === 0) return undefined
  return docker.containerState({ instanceName: context.instanceName, timeoutMs })
}

/**
 * Where the log lines of the latest run that exited end:
 * - during a run, at startedAt, where the current run began;
 * - while Docker waits to restart the container, at finishedAt, since the run
 *   startedAt names is the one that exited.
 * The wait reads both states because a server whose runs fail within a second
 * is waiting to restart most of the time.
 */
const exitedRunLogsEnd = (containerState: ContainerState): string => {
  return containerState.running ? containerState.startedAt : containerState.finishedAt
}

/**
 * How the wait ended, as the start's status: starting when the deadline came
 * first. A restart loop carries the latest failed run's reason.
 */
type WaitOutcome =
  | { kind: "running" }
  | { kind: "setup" }
  | { kind: "starting" }
  | { kind: "restarting"; reasonLines: ReadonlyArray<string>; firstExitReported: boolean }

/**
 * Waits for /healthz, reading the container's restart count whenever the
 * server does not answer. docker run sets `--restart unless-stopped`, so
 * Docker restarts the container after each exit, and the count says how often
 * it exited:
 * - a serving or setup answer ends the wait at once, whatever the count;
 * - the first restart seen hands why the earlier run exited to onFirstExit,
 *   and the wait goes on, since some of the remote image's exits are retries
 *   it designed;
 * - a count of two or more ends the wait with the latest failed run's reason;
 * - the deadline ends it as starting.
 *
 * Each health request is bounded by the per-request cap AND the time left
 * (a bare remaining-budget bound would let one black-holed request consume
 * the whole window), and no pause or Docker read runs past the deadline, so
 * the caller's "did not respond within N minutes" message stays accurate.
 *
 * It uses Date.now(), not Luxon as the server code does, because the
 * published CLI keeps its dependencies few and this deadline only measures
 * elapsed time.
 */
const waitForServer = async (
  context: WaitContext,
  deps: ContainerStartDeps,
): Promise<WaitOutcome> => {
  const { url, deadline, onFirstExit } = context
  const { docker, fetchFn } = deps
  // Set once onFirstExit has had the first restart's reason, so it is loop
  // state; the caller then prints a later exit's reason under the repeat
  // headline.
  let firstExitReported = false

  while (Date.now() < deadline) {
    const attemptTimeoutMs = Math.min(PROBE_TIMEOUT_MS, timeLeftMs(deadline))
    const healthAnswer = await probeHealth({ url, timeoutMs: attemptTimeoutMs }, fetchFn)

    // Naming "serving" alone keeps the compiler checking every other answer
    // against WaitOutcome, so a new HealthAnswer value cannot pass as "down".
    if (healthAnswer !== "down") {
      return { kind: healthAnswer === "serving" ? "running" : healthAnswer }
    }
    const containerState = await readContainerState(context, docker)
    const restartCount = containerState?.restartCount ?? 0

    if (containerState && restartCount >= 2) {
      const until = exitedRunLogsEnd(containerState)
      const reasonLines = await readExitReasonLines({ context, until }, docker)
      return { kind: "restarting", reasonLines, firstExitReported }
    }

    if (containerState && restartCount === 1 && !firstExitReported) {
      const until = exitedRunLogsEnd(containerState)
      const reasonLines = await readExitReasonLines({ context, until }, docker)
      onFirstExit(reasonLines)
      firstExitReported = true
    }
    const pauseMs = Math.min(HEALTH_POLL_INTERVAL_MS, timeLeftMs(deadline))

    if (pauseMs > 0) await pause(pauseMs)
  }
  return { kind: "starting" }
}

/** The pause before a taken port is tested again, so a container that just stopped can release it. */
const PORT_RELEASE_WAIT_MS = 2_000

/**
 * Whether a program outside the install holds the host port. The install's
 * own running container publishing the port is the holder a start replaces.
 * Anything else gets one more test after a pause.
 */
const isPortHeldOutsideInstall = async (params: {
  address: string
  port: number
  instanceName: string
  publishedPorts: ReadonlyArray<PublishedPort>
}): Promise<boolean> => {
  const { address, port, instanceName, publishedPorts } = params

  if (!(await hostPort.isInUse({ address, port }))) return false
  if (ownContainerHoldsPort({ publishedPorts, instanceName, port })) return false
  await pause(PORT_RELEASE_WAIT_MS)
  return hostPort.isInUse({ address, port })
}

/**
 * Refuses a start whose host port is taken, before anything is removed, so
 * the user's current server keeps running:
 * 1. Docker's record of its containers' ports can't be read, so the port could
 *    be taken;
 * 2. another running container publishes the port on an overlapping address
 *    (that record, which holds on every runtime and platform);
 * 3. a program outside Docker listens on it (a test listen on this machine).
 * Returns whether the start may go on; a refusal is reported here, and names
 * `finishCommand` as the command to run once the port problem is fixed.
 */
const checkPort = async (
  params: { deployment: Deployment; finishCommand: "upgrade" | "restart" },
  deps: { prompts: Prompts; docker: DockerRunner },
): Promise<boolean> => {
  const { deployment, finishCommand } = params
  const { prompts, docker } = deps
  const { instanceName, port, bindAddress, targetDir } = deployment
  const address = withoutBrackets(bindAddress)
  const publishedPorts = docker.publishedHostPorts()

  if (!publishedPorts) {
    prompts.error(buildPortListUnreadMessage({ port, targetDir, finishCommand }))
    return false
  }
  const conflictingContainer = findConflictingContainer({
    publishedPorts,
    instanceName,
    port,
    bindAddress: address,
  })

  if (conflictingContainer) {
    prompts.error(
      buildPortTakenMessage({
        port,
        targetDir,
        containerName: conflictingContainer,
        finishCommand,
      }),
    )
    return false
  }

  if (await isPortHeldOutsideInstall({ address, port, instanceName, publishedPorts })) {
    prompts.error(buildPortTakenMessage({ port, targetDir, finishCommand }))
    return false
  }
  return true
}

/**
 * Waits for the started server and prints everything the wait shows: the
 * first restart's reason while the wait goes on, the spinner's last line, and
 * for a restart loop the latest failed run's reason and the restart-loop
 * message (fix or wait for a remote install, fix for a local one).
 */
const waitAndReport = async (
  params: { deployment: Deployment; healthWaitLabel: string },
  deps: ContainerStartDeps,
): Promise<Exclude<StartStatus, "not-started">> => {
  const { deployment, healthWaitLabel } = params
  const { mode, instanceName, port, bindAddress, targetDir } = deployment
  const spinner = deps.prompts.spinner()
  spinner.start(healthWaitLabel)
  const timeoutMs = healthPollTimeoutMs(mode)
  const reportFirstExit = (reasonLines: ReadonlyArray<string>): void => {
    spinner.stop(FIRST_RESTART_LINE)
    printExitReason({ reasonLines, instanceName }, deps.prompts)
    deps.prompts.log(stillWaitingLine(mode))
    spinner.start(healthWaitLabel)
  }
  const waitOutcome = await waitForServer(
    {
      url: hostHealthUrl({ bindAddress, port }),
      instanceName,
      deadline: Date.now() + timeoutMs,
      onFirstExit: reportFirstExit,
    },
    deps,
  )

  switch (waitOutcome.kind) {
    case "starting":
      spinner.stop(healthTimeoutMessage({ mode, timeoutMs, instanceName }))
      break
    case "restarting":
      spinner.stop(waitOutcome.firstExitReported ? REPEAT_EXIT_LINE : FIRST_RESTART_LINE)
      printExitReason({ reasonLines: waitOutcome.reasonLines, instanceName }, deps.prompts)
      deps.prompts.warn(
        buildRestartLoopMessage({
          mode,
          instanceName,
          restartCommand: vaultCortexCommand("restart", targetDir),
        }),
      )
      break
    case "setup":
      spinner.stop("Server is up — waiting at its Obsidian Sync sign-in page.")
      break
    case "running":
      spinner.stop("Server is up — health check passed.")
      break
  }
  return waitOutcome.kind
}

/**
 * Whether a command may re-create the install's container:
 * - "allowed" carries the container a start then replaces, and whether a
 *   Compose file in the folder is a sign that Compose may run the install;
 * - "refused" carries the reason, already reported. "unresolved" is a missing
 *   Docker answer or another app's container under the name.
 */
type ManagerCheck =
  | { kind: "allowed"; container: InstallContainer | undefined; besideComposeFile: boolean }
  | { kind: "refused"; reason: "compose-install" | "other-storage" | "unresolved" }

/**
 * Checks that the CLI may re-create the install's container on its own
 * volumes, before anything is pulled, removed or written, and reports a
 * refusal.
 */
const checkManager = (
  params: { deployment: Deployment; command: RecreateCommand; done: DoneBeforeRefusal },
  deps: { prompts: Prompts; docker: DockerRunner },
): ManagerCheck => {
  const { deployment, command, done } = params
  const { prompts } = deps
  const { mode, instanceName, targetDir } = deployment
  const manager = resolveInstallManager({ install: deployment, done }, deps)

  if (!manager) return { kind: "refused", reason: "unresolved" }

  switch (manager.kind) {
    case "docker-unavailable":
      prompts.error(buildDaemonUnavailableMessage({ daemonStatus: manager.daemonStatus }))
      return { kind: "refused", reason: "unresolved" }
    case "other-storage":
      prompts.error(
        describeOtherStorageRefusal({
          command,
          instanceName,
          mode,
          targetDir,
          installVolumes: instanceVolumeMounts(deployment),
          done,
        }),
      )
      return { kind: "refused", reason: "other-storage" }
    case "compose":
      if (manager.evidence === "container") {
        const composeFolder = manager.container?.installFolder?.path
        prompts.error(
          describeComposeInstallRefusal({ command, mode, targetDir, composeFolder, done }),
        )
        return { kind: "refused", reason: "compose-install" }
      }
      // A stopped Compose project and a stopped CLI install both leave a folder
      // with a Compose file and no container. Refusing would stop a CLI user
      // after every down, so the start goes ahead with a warning, which upgrade
      // has already printed when it checks again after its pull.
      if (done !== "pulled") prompts.warn(describeComposeFileStart(targetDir))
      return { kind: "allowed", container: undefined, besideComposeFile: true }
    case "cli":
      return { kind: "allowed", container: manager.container, besideComposeFile: false }
  }
}

/**
 * The start sequence every command shares, run after the caller has checked
 * that the CLI may re-create the container:
 * 1. refuses a taken host port, or one it can't check, before anything changes;
 * 2. takes the quotes off the .env's values in place, refusing when it cannot,
 *    before anything is removed;
 * 3. removes the install's own container (the one the caller checked, by
 *    ID), since docker run refuses a name in use;
 * 4. runs a new container from the .env on disk;
 * 5. waits for /healthz on this machine, watching the container's restarts;
 * 6. probes a remote PUBLIC_URL once, informationally, when the server answers.
 * Returns how the start ended (StartStatus).
 * healthWaitLabel, when given, replaces the health-wait spinner's default text.
 */
const start = async (
  params: {
    deployment: Deployment
    /** The container the caller checked, which the new one replaces. */
    container: InstallContainer | undefined
    healthWaitLabel?: string
  },
  deps: ContainerStartDeps,
): Promise<StartStatus> => {
  const { deployment, container, healthWaitLabel = DEFAULT_HEALTH_WAIT_LABEL } = params
  const { prompts, docker, fetchFn } = deps
  const { mode, instanceName, envFilePath, targetDir } = deployment

  if (!(await checkPort({ deployment, finishCommand: "restart" }, deps))) return "not-started"

  // docker run --env-file keeps quotes as part of a value, so the .env's
  // quoted values are unquoted in place first. This runs before the removal,
  // so a .env that cannot be rewritten leaves the running container alone.
  try {
    unquoteEnvFile(envFilePath)
  } catch (error) {
    const errorMessage = error instanceof Error ? error.message : String(error)
    prompts.error(buildEnvUnquoteFailedMessage({ envFilePath, errorMessage, targetDir }))
    return "not-started"
  }

  // `docker rm -f` on a missing container exits non-zero on engines < 23,
  // so the bare return value can't distinguish "nothing to remove" from a
  // real failure — only treat removal as failed when a container exists.
  // Proceeding after a genuine failure would surface as a confusing
  // "container name already in use" from docker run. The ID is the one the
  // caller's check read, so a container another command put under the
  // name since then is never removed.
  if (container && !docker.stopAndRemoveContainer(container.id)) {
    prompts.error(buildContainerRemovalFailedMessage(instanceName))
    return "not-started"
  }
  prompts.log("Starting container...")

  if (!docker.dockerRun(deployment)) {
    prompts.error(buildDockerRunFailedMessage(targetDir))
    return "not-started"
  }
  const startStatus = await waitAndReport({ deployment, healthWaitLabel }, deps)

  switch (startStatus) {
    case "running":
    case "setup":
      // Informational only — the server answered, so the public-URL result
      // never changes the outcome. A local PUBLIC_URL names this machine,
      // where the health check just reached the server, so only remote
      // probes it.
      if (mode === "remote") await reportPublicUrlProbe(deployment.publicUrl, { prompts, fetchFn })
      return startStatus
    case "starting":
    case "restarting":
      return startStatus
  }
}

/** Printed as the outro when a start ends in setup mode. */
const SETUP_MODE_OUTRO = "Started — waiting for Obsidian Sync sign-in."

/**
 * Re-creates the install's container without asking: the check that the CLI
 * may, then the start sequence, then what the user does next. Returns a
 * process exit code:
 * - running: the server's address, then completionWhenRunning's lines; 0;
 * - setup: the sign-in steps and a setup outro; 0, since the next step is the
 *   user's sign-in, not a fix;
 * - any other outcome: only what the start sequence printed; 1.
 * Callers own any image-pull step.
 */
const recreate = async (
  params: {
    deployment: Deployment
    command: RecreateCommand
    /** What the caller did before this call, for a refusal here to report. */
    done: DoneBeforeRefusal
    completionWhenRunning: { log: string; outro: string }
  },
  deps: ContainerStartDeps,
): Promise<number> => {
  const { deployment, command, done, completionWhenRunning } = params
  const { prompts } = deps
  const { mode, publicUrl, targetDir } = deployment
  const managerCheck = checkManager({ deployment, command, done }, deps)

  if (managerCheck.kind === "refused") return 1
  const startStatus = await start({ deployment, container: managerCheck.container }, deps)

  switch (startStatus) {
    case "running":
      prompts.log(buildServerAddressMessage({ mode, publicUrl, targetDir }))
      prompts.log(completionWhenRunning.log)
      prompts.outro(completionWhenRunning.outro)
      return 0
    case "setup":
      prompts.warn(buildSetupModeMessage({ publicUrl, targetDir }))
      prompts.outro(SETUP_MODE_OUTRO)
      return 0
    case "restarting":
    case "starting":
    case "not-started":
      return 1
  }
}

export const containerStart = { checkManager, checkPort, start, recreate }
