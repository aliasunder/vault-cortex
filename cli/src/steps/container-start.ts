import type { ContainerState, DockerRunner } from "../adapters/docker.js"
import { envFile } from "../adapters/env-file.js"
import { PROBE_TIMEOUT_MS, probeHealth } from "../adapters/health.js"
import type { Prompts } from "../adapters/prompts.js"
import { hostHealthUrl } from "../rules/bind-address.js"
import {
  buildRestartLoopMessage,
  FIRST_RESTART_LINE,
  healthPollTimeoutMs,
  healthTimeoutMessage,
  REPEAT_EXIT_LINE,
  selectExitReasonLines,
  STILL_WAITING_LINE,
  unreadableReasonLine,
} from "../rules/health-wait.js"
import {
  buildContainerRemovalFailedMessage,
  buildServerAddressMessage,
  buildSetupModeMessage,
  vaultCortexCommand,
  type StartStatus,
} from "../rules/messages.js"
import { classifyInstanceContainer, type Deployment, type InstanceContainer } from "./deployment.js"

type ContainerStartDeps = { prompts: Prompts; docker: DockerRunner; fetchFn: typeof fetch }

type Spinner = ReturnType<Prompts["spinner"]>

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

/** How the wait for /healthz ended. */
type WaitOutcome = "serving" | "setup" | "restarting" | "timed-out"

type WaitContext = {
  url: string
  instanceName: string
  deadline: number
  spinner: Spinner
  spinnerLabel: string
}

const timeLeftMs = (deadline: number): number => Math.max(0, deadline - Date.now())

/**
 * Prints why the container's runs before `until` ended, stopping the spinner
 * around the lines so they don't interleave with its frames. The log read is
 * bounded by the time the wait has left.
 */
const printExitReason = async (
  params: { context: WaitContext; until: string; headline: string },
  deps: ContainerStartDeps,
): Promise<void> => {
  const { context, until, headline } = params
  const { prompts, docker } = deps
  const timeoutMs = Math.min(DOCKER_READ_TIMEOUT_MS, timeLeftMs(context.deadline))
  const logLines =
    timeoutMs > 0
      ? await docker.earlierRunLogLines({ instanceName: context.instanceName, until, timeoutMs })
      : undefined
  const reasonLines = selectExitReasonLines(logLines ?? [])

  context.spinner.stop(headline)
  if (reasonLines.length === 0) {
    prompts.warn(unreadableReasonLine(context.instanceName))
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
 * Waits for /healthz, reading the container's restart count whenever the
 * server does not answer:
 * - a serving or setup answer ends the wait at once, whatever the count;
 * - the first restart seen prints why the earlier run exited, and the wait
 *   goes on, since some of the image's exits are retries it designed;
 * - a count of two or more ends the wait, after printing the latest failed
 *   run's reason when the lines printed so far came from an earlier run;
 * - the deadline ends it as timed out.
 *
 * Each health request is bounded by the per-request cap AND the time left
 * (a bare remaining-budget bound would let one black-holed request consume
 * the whole window), and no pause or Docker read runs past the deadline, so
 * the caller's "did not respond within N minutes" message stays accurate.
 *
 * Native Date.now() rather than the server's Luxon convention: the published
 * CLI keeps its dependency set small, and this is an elapsed-time deadline,
 * not date manipulation.
 */
const waitForServer = async (
  context: WaitContext,
  deps: ContainerStartDeps,
): Promise<WaitOutcome> => {
  const { url, deadline, spinner, spinnerLabel } = context
  const { docker, fetchFn } = deps
  // The run start used as `until` for the reason lines printed so far; it
  // changes as the wait sees newer runs, so it is loop state.
  let reasonPrintedUntil: string | undefined

  while (Date.now() < deadline) {
    const attemptTimeoutMs = Math.min(PROBE_TIMEOUT_MS, timeLeftMs(deadline))
    const healthAnswer = await probeHealth({ url, timeoutMs: attemptTimeoutMs }, fetchFn)

    if (healthAnswer !== "down") return healthAnswer
    const containerState = await readContainerState(context, docker)
    const restartCount = containerState?.restartCount ?? 0
    const latestRunReasonShown = reasonPrintedUntil === containerState?.startedAt

    if (containerState && restartCount >= 2) {
      // printExitReason stops the spinner with its headline; otherwise the
      // spinner stops here.
      if (latestRunReasonShown) {
        spinner.stop(REPEAT_EXIT_LINE)
        return "restarting"
      }
      const headline = reasonPrintedUntil ? REPEAT_EXIT_LINE : FIRST_RESTART_LINE
      await printExitReason({ context, until: containerState.startedAt, headline }, deps)
      return "restarting"
    }

    if (containerState && restartCount === 1 && !reasonPrintedUntil) {
      await printExitReason(
        { context, until: containerState.startedAt, headline: FIRST_RESTART_LINE },
        deps,
      )
      reasonPrintedUntil = containerState.startedAt
      deps.prompts.log(STILL_WAITING_LINE)
      spinner.start(spinnerLabel)
    }
    const pauseMs = Math.min(HEALTH_POLL_INTERVAL_MS, timeLeftMs(deadline))

    if (pauseMs > 0) {
      await new Promise((resolvePause) => setTimeout(resolvePause, pauseMs))
    }
  }
  return "timed-out"
}

/**
 * The start sequence every command shares, run after the caller's daemon and
 * instance-container checks:
 * 1. removes the install's own container, since docker run refuses a name in use;
 * 2. runs a new container from the .env on disk;
 * 3. waits for /healthz on this machine, watching the container's restarts;
 * 4. probes a remote PUBLIC_URL once, informationally, when the server answers.
 * Returns how the start ended (StartStatus).
 * healthWaitLabel, when given, replaces the health-wait spinner's default text.
 */
const start = async (
  params: {
    deployment: Deployment
    instanceContainer: Exclude<InstanceContainer, "foreign">
    healthWaitLabel?: string
  },
  deps: ContainerStartDeps,
): Promise<StartStatus> => {
  const { deployment, instanceContainer, healthWaitLabel = DEFAULT_HEALTH_WAIT_LABEL } = params
  const { prompts, docker, fetchFn } = deps
  const { mode, instanceName, envFilePath, port, bindAddress, targetDir } = deployment

  // docker run --env-file keeps quotes as part of a value, so the .env's
  // quoted values are unquoted in place first. This runs before the removal,
  // so a .env that cannot be rewritten leaves the running container alone.
  envFile.stripQuotedValues(envFilePath)

  // `docker rm -f` on a missing container exits non-zero on engines < 23,
  // so the bare return value can't distinguish "nothing to remove" from a
  // real failure — only treat removal as failed when a container exists.
  // Proceeding after a genuine failure would surface as a confusing
  // "container name already in use" from docker run.
  if (instanceContainer === "own" && !docker.stopAndRemoveContainer(instanceName)) {
    prompts.error(buildContainerRemovalFailedMessage(instanceName))
    return "not-started"
  }
  prompts.log("Starting container...")
  const containerStarted = docker.dockerRun(deployment)

  if (!containerStarted) {
    prompts.error("docker run failed — see output above.")
    return "not-started"
  }

  const spinner = prompts.spinner()
  spinner.start(healthWaitLabel)
  const timeoutMs = healthPollTimeoutMs(mode)
  const waitOutcome = await waitForServer(
    {
      url: hostHealthUrl({ bindAddress, port }),
      instanceName,
      deadline: Date.now() + timeoutMs,
      spinner,
      spinnerLabel: healthWaitLabel,
    },
    deps,
  )

  switch (waitOutcome) {
    case "timed-out":
      spinner.stop(healthTimeoutMessage({ mode, timeoutMs, instanceName }))
      return "starting"
    case "restarting":
      prompts.warn(
        buildRestartLoopMessage({
          instanceName,
          restartCommand: vaultCortexCommand("restart", targetDir),
        }),
      )
      return "restarting"
    case "setup":
      spinner.stop("Server is up — waiting at its Obsidian Sync sign-in page.")
      break
    case "serving":
      spinner.stop("Server is up — health check passed.")
      break
  }

  // Informational only — the server answered above, so the public-URL result
  // never changes the outcome. A local PUBLIC_URL names this machine, where
  // the health check just reached the server, so only remote probes it.
  if (mode === "remote") await reportPublicUrlProbe(deployment.publicUrl, { prompts, fetchFn })
  return waitOutcome === "setup" ? "setup" : "running"
}

/** Printed as the outro when a start ends in setup mode. */
const SETUP_MODE_OUTRO = "Started — waiting for Obsidian Sync sign-in."

/**
 * Re-creates the install's container without asking: the instance-container
 * check, then the start sequence, then what the user does next. Returns a
 * process exit code:
 * - running: the server's address, then the caller's completion lines; 0;
 * - setup: the sign-in steps and a setup outro; 0, since the next step is the
 *   user's sign-in, not a fix;
 * - any other outcome: only what the start sequence printed; 1.
 * Callers own the daemon check and any image-pull step.
 */
const recreate = async (
  params: { deployment: Deployment; completion: { log: string; outro: string } },
  deps: ContainerStartDeps,
): Promise<number> => {
  const { deployment, completion } = params
  const { prompts } = deps
  const { mode, publicUrl, targetDir } = deployment
  const instanceContainer = classifyInstanceContainer(
    { instanceName: deployment.instanceName, envFilePath: deployment.envFilePath },
    deps,
  )

  if (instanceContainer === "foreign") return 1
  const startStatus = await start({ deployment, instanceContainer }, deps)

  switch (startStatus) {
    case "running":
      prompts.log(buildServerAddressMessage({ mode, publicUrl, targetDir }))
      prompts.log(completion.log)
      prompts.outro(completion.outro)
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

export const containerStart = { start, recreate }
