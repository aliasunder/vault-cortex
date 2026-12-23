import type { DockerRunner } from "../adapters/docker.js"
import type { Prompts } from "../adapters/prompts.js"
import {
  buildContainerRemovalFailedMessage,
  buildDaemonUnavailableMessage,
  COMPOSE_START_AGAIN,
  describeComposeProjectWithoutContainer,
  vaultCortexCommand,
} from "../rules/messages.js"
import { containerStart } from "../steps/container-start.js"
import {
  requireInitializedDir,
  resolveDeployment,
  type InitializedDir,
} from "../steps/deployment.js"
import { resolveInstallManager, type InstallManager } from "../steps/install-manager.js"

export type DownFlags = {
  dir?: string
}

export type LogsFlags = {
  dir?: string
  follow?: boolean
  since?: string
}

export type RecreateFlags = {
  dir?: string
}

export type DownDeps = {
  prompts: Prompts
  docker: DockerRunner
}

export type LogsDeps = {
  prompts: Prompts
  docker: DockerRunner
}

export type RecreateDeps = {
  prompts: Prompts
  docker: DockerRunner
  fetchFn: typeof fetch
}

/** Who runs an install, once Docker has answered. */
type AnsweredManager = Exclude<InstallManager, { kind: "docker-unavailable" }>

/**
 * The install down or logs acts on, with the container under its name when
 * there is one. A container Compose runs, or one on other storage, is
 * accepted, because neither command re-creates it. Reports each refusal and
 * returns undefined, one of them being a Compose project tied to the folder
 * only by its labels.
 */
const resolveInstallToStopOrRead = (
  params: { command: "down" | "logs"; requestedDir: string | undefined },
  deps: { prompts: Prompts; docker: DockerRunner },
): { initialized: InitializedDir; manager: AnsweredManager } | undefined => {
  const { command, requestedDir } = params
  const { prompts } = deps
  const initialized = requireInitializedDir(requestedDir, prompts)

  if (!initialized) return undefined
  const manager = resolveInstallManager({ install: initialized, done: "nothing" }, deps)

  if (!manager) return undefined
  if (manager.kind === "docker-unavailable") {
    prompts.error(buildDaemonUnavailableMessage({ daemonStatus: manager.daemonStatus }))
    return undefined
  }
  const onlyLabelsNameCompose =
    manager.kind === "compose" && manager.evidence === "container" && !manager.container

  if (onlyLabelsNameCompose) {
    const { instanceName, mode, targetDir } = initialized
    prompts.error(
      describeComposeProjectWithoutContainer({ command, instanceName, mode, targetDir }),
    )
    return undefined
  }
  return { initialized, manager }
}

/** How to start the server again after down, by what ran the removed container. */
const describeStartAgain = (manager: AnsweredManager, targetDir: string): string => {
  switch (manager.kind) {
    case "cli":
      return `Start again with: ${vaultCortexCommand("start", targetDir)}`
    case "compose":
      return `Start again with: ${COMPOSE_START_AGAIN}`
    case "other-storage":
      return "Create the container again with the command you first used: the CLI's start would not use its data."
  }
}

/**
 * Stops and removes the container. Vault data, the search index, and .env
 * settings all live outside the container (bind mount, named volumes, host
 * file), so this is always safe.
 */
export const runDown = async (flags: DownFlags, deps: DownDeps): Promise<number> => {
  const { prompts, docker } = deps

  prompts.intro("vault-cortex down")

  // Teardown only needs to confirm this is an init'd directory — the full
  // .env validation (PORT, VAULT_PATH, PUBLIC_URL) guards container starts.
  const resolved = resolveInstallToStopOrRead({ command: "down", requestedDir: flags.dir }, deps)

  if (!resolved) return 1
  const { initialized, manager } = resolved
  const { instanceName, targetDir } = initialized

  if (!manager.container) {
    prompts.log(`No ${instanceName} container found — nothing to stop.`)
    prompts.outro("Done.")
    return 0
  }

  // By ID, so a container another command put under the name since the check
  // is never removed.
  if (!docker.stopAndRemoveContainer(manager.container.id)) {
    prompts.error(buildContainerRemovalFailedMessage(instanceName))
    return 1
  }

  prompts.log(
    "Container stopped and removed. Your vault data, search index, and settings are untouched.",
  )
  prompts.outro(describeStartAgain(manager, targetDir))
  return 0
}

/**
 * Streams `docker logs` for the deployment's container. The stream's exit
 * code passes through as the command's exit code; no outro follows the raw
 * docker output.
 */
export const runLogs = async (flags: LogsFlags, deps: LogsDeps): Promise<number> => {
  const { prompts, docker } = deps

  prompts.intro("vault-cortex logs")

  const resolved = resolveInstallToStopOrRead({ command: "logs", requestedDir: flags.dir }, deps)

  if (!resolved) return 1
  const { initialized, manager } = resolved
  const { instanceName, targetDir } = initialized

  if (!manager.container) {
    const startCommand = vaultCortexCommand("start", targetDir)
    // With no container, only a Compose file in the folder points to Compose,
    // and a CLI install's folder can hold one too.
    const startWays =
      manager.kind === "compose"
        ? `\n  CLI install:     ${startCommand}\n  Compose install: docker compose up -d`
        : ` ${startCommand}`
    prompts.error(`No ${instanceName} container — start it with:${startWays}`)
    return 1
  }

  return await docker.streamLogs({
    instanceName,
    follow: Boolean(flags.follow),
    since: flags.since,
  })
}

/**
 * Shared start/restart cycle: re-create the container from the .env on disk
 * and verify health. One implementation, two command names: they differ only
 * in their labels and in how a refusal names what the user asked for.
 */
const runRecreateFromEnv = async (
  flags: RecreateFlags,
  deps: RecreateDeps,
  variant: { command: "start" | "restart"; successLog: string; outroMessage: string },
): Promise<number> => {
  const { prompts } = deps
  const { command, successLog, outroMessage } = variant

  prompts.intro(`vault-cortex ${command}`)

  const deployment = resolveDeployment(flags.dir, prompts)

  if (!deployment) return 1

  return containerStart.recreate(
    {
      deployment,
      command,
      done: "nothing",
      completionWhenRunning: { log: successLog, outro: outroMessage },
    },
    deps,
  )
}

/**
 * Starts the server from the saved .env — the command name users reach for
 * when nothing is running yet (after `down`, or an init that skipped the
 * start offer). Same cycle as restart: if a container is already running it
 * is safely replaced, and `docker run` pulls the image when it's missing.
 */
export const runStart = async (flags: RecreateFlags, deps: RecreateDeps): Promise<number> => {
  return runRecreateFromEnv(flags, deps, {
    command: "start",
    successLog: "Started with the settings from .env.",
    outroMessage: "Start complete.",
  })
}

/**
 * Re-creates the container from the .env on disk and verifies health.
 * Unlike `docker restart`, this applies .env edits (the env-file is only
 * read at container creation); unlike upgrade, it never replaces an image
 * you already have (`docker run` still pulls when none exists locally).
 */
export const runRestart = async (flags: RecreateFlags, deps: RecreateDeps): Promise<number> => {
  return runRecreateFromEnv(flags, deps, {
    command: "restart",
    successLog: "Applied the current .env settings.",
    outroMessage: "Restart complete.",
  })
}
