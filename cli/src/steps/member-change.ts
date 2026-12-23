/**
 * The container side of a member change on a CLI install: which container the
 * change touches, the guarded .env write, the re-created container and how its
 * start ended. The member commands decide what to change; this step applies it.
 */

import type { DockerRunner, InstallContainer } from "../adapters/docker.js"
import { envFile } from "../adapters/env-file.js"
import type { Prompts } from "../adapters/prompts.js"
import {
  describeEnvChangedDuringMemberChange,
  describeStoppedContainerRemovalFailed,
  type MemberOutcome,
  type OldContainerState,
} from "../rules/member-messages.js"
import { buildSetupModeMessage, type StartStatus } from "../rules/messages.js"
import { containerStart } from "./container-start.js"
import { buildDeployment, type Deployment, type InitializedDir } from "./deployment.js"

export type MemberChangeDeps = {
  prompts: Prompts
  docker: DockerRunner
  /** Passed on to start, whose health wait polls /healthz with it. */
  fetchFn: typeof fetch
}

/** Whether a server runs in the container, or is about to run again. */
const containerRuns = (container: InstallContainer | undefined): boolean => {
  return Boolean(container && container.state !== "stopped")
}

/**
 * What the change does to the install's container: nothing when there is
 * none, leave or remove a stopped one, or re-create a running one from a
 * deployment.
 */
type ContainerPlan =
  | { kind: "no-container" }
  | { kind: "stopped"; containerId: string }
  | { kind: "restart"; containerId: string; deployment: Deployment }

/**
 * Decides the container plan once, before the write. The deployment to
 * re-create is built here so a .env that cannot start stops the command with
 * nothing written. A Deployment holds no MEMBER_SECRETS, so the write leaves
 * it current. A container that does not run is never started.
 */
const planContainerChange = (
  install: InitializedDir & { container: InstallContainer | undefined },
  prompts: Prompts,
): ContainerPlan | { kind: "refused" } => {
  const { container } = install

  if (!container) return { kind: "no-container" }
  if (!containerRuns(container)) return { kind: "stopped", containerId: container.id }
  const deployment = buildDeployment(install, prompts)

  if (!deployment) return { kind: "refused" }
  return { kind: "restart", containerId: container.id, deployment }
}

/**
 * After the edit is validated and before the write, `remove` removes a
 * stopped container, so Docker can't resume it with the removed member still
 * listed. Reports a failed removal, after which nothing is written.
 */
const removeStoppedContainer = (
  params: { containerPlan: ContainerPlan; instanceName: string },
  deps: MemberChangeDeps,
): "removed" | "none-stopped" | "failed" => {
  const { containerPlan, instanceName } = params

  if (containerPlan.kind !== "stopped") return "none-stopped"
  if (deps.docker.stopAndRemoveContainer(containerPlan.containerId)) return "removed"
  deps.prompts.error(describeStoppedContainerRemovalFailed(instanceName))
  return "failed"
}

/**
 * Writes the member change to .env, or reports that another writer changed
 * the file since the command read it. False when nothing was written.
 */
const writeMemberChange = (
  params: { install: InitializedDir; newEnvContent: string; stoppedContainerRemoved: boolean },
  prompts: Prompts,
): boolean => {
  const { install, newEnvContent, stoppedContainerRemoved } = params
  const written = envFile.replaceIfUnchanged({
    envFilePath: install.envFilePath,
    oldEnvContent: install.envContent,
    newEnvContent,
  })

  if (written) return true
  prompts.error(
    describeEnvChangedDuringMemberChange({ targetDir: install.targetDir, stoppedContainerRemoved }),
  )
  return false
}

/**
 * What a second inspect finds of the old container after a start that did not
 * run. Start reports "not-started" both before it removes the old container
 * (a taken port) and after (docker run failed), and the container can change
 * state on its own meanwhile, so only an inspect says whether a server still
 * runs with the old list.
 */
const findOldContainer = (params: {
  instanceName: string
  oldContainerId: string
  docker: DockerRunner
}): OldContainerState => {
  const lookup = params.docker.lookUpInstallContainer(params.instanceName)

  switch (lookup.kind) {
    case "unknown":
      return "unknown"
    case "none":
      return "gone"
    case "found":
      // Another ID under the name is a container docker run created and could not start, so the old one is gone.
      if (lookup.container.id !== params.oldContainerId) return "gone"
      return containerRuns(lookup.container) ? "running" : "stopped"
  }
}

/**
 * Re-creates the install's running container from the new .env, through
 * start with the checked container ID, and reports how that ended.
 */
const restartWithChange = async (
  params: { deployment: Deployment; containerId: string },
  deps: MemberChangeDeps,
): Promise<MemberOutcome> => {
  const { deployment, containerId } = params
  const { prompts, docker } = deps

  // Declared before the try, so the catch encloses the start alone.
  let startStatus: StartStatus

  // A throw (start failing to rewrite .env without quotes, say) leaves the start's outcome unknown.
  try {
    startStatus = await containerStart.start(
      { deployment, instanceContainer: { kind: "own", containerId } },
      deps,
    )
  } catch (error) {
    const errorMessage = error instanceof Error ? error.message : String(error)
    return { kind: "start-failed", errorMessage }
  }

  switch (startStatus) {
    case "running":
    case "starting":
    case "restarting":
      return { kind: startStatus }
    case "setup":
      prompts.warn(
        buildSetupModeMessage({
          publicUrl: deployment.publicUrl,
          targetDir: deployment.targetDir,
        }),
      )
      return { kind: "setup" }
    case "not-started":
      return {
        kind: "not-started",
        oldContainer: findOldContainer({
          instanceName: deployment.instanceName,
          oldContainerId: containerId,
          docker,
        }),
      }
  }
}

/**
 * After the write, re-creates a running container so its server reads the new
 * list. A stopped one, which `add` leaves and `remove` has already removed, is
 * not started.
 */
const applyMemberChange = async (
  containerPlan: ContainerPlan,
  deps: MemberChangeDeps,
): Promise<MemberOutcome> => {
  switch (containerPlan.kind) {
    case "no-container":
      return { kind: "no-container" }
    case "stopped":
      return { kind: "stopped" }
    case "restart":
      return restartWithChange(
        { deployment: containerPlan.deployment, containerId: containerPlan.containerId },
        deps,
      )
  }
}

export const memberChange = {
  apply: applyMemberChange,
  planContainerChange,
  removeStoppedContainer,
  write: writeMemberChange,
}
