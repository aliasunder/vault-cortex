/**
 * Works out which tool runs an install, the CLI or Docker Compose, and which
 * container holds its name. Every command that touches the install's container
 * asks here first, so the same folder gets the same answer from each.
 */

import { folderHoldsComposeFile } from "../adapters/compose-file.js"
import {
  instanceVolumeMounts,
  type DaemonStatus,
  type DockerRunner,
  type InspectedMount,
  type InstallContainer,
  type InstallVolumeMount,
  type Mode,
} from "../adapters/docker.js"
import type { Prompts } from "../adapters/prompts.js"
import {
  describeForeignInstanceContainer,
  describeUnknownComposeProject,
  describeUnknownInstallContainer,
} from "../rules/messages.js"
import { isVaultCortexImage } from "../rules/vault-cortex-image.js"
import type { InitializedDir } from "./deployment.js"

/** What identifies an install; an InitializedDir and a Deployment both carry it. */
export type InstallIdentity = Pick<
  InitializedDir,
  "targetDir" | "envFilePath" | "mode" | "instanceName"
>

/** What Docker and the folder show about who runs an install. */
export type InstallManagerAnswer =
  /** Nothing points to another tool; `container` is the one under the install's name, when there is one. */
  | { kind: "cli"; container: InstallContainer | undefined }
  /** A container Compose runs is under the install's name. */
  | { kind: "compose"; container: InstallContainer }
  /** Nothing is under the name, and a Compose project's labels name the folder or its .env. */
  | { kind: "compose-labels"; container: undefined }
  /** Nothing is under the name, and the folder holds a Compose file, as a CLI install's folder can too. */
  | { kind: "compose-file"; container: undefined }
  /**
   * The container under the name keeps its data somewhere other than the named
   * volumes a CLI run mounts (one volume, other volume names, a host folder).
   */
  | { kind: "other-storage"; container: InstallContainer }
  /** Docker is stopped, refuses this user or is not installed, so no container could be read. */
  | {
      kind: "docker-unavailable"
      daemonStatus: Exclude<DaemonStatus, "running">
      folderHoldsComposeFile: boolean
    }

/** True when the mounts hold this named volume at its path, the way a CLI run mounts it. */
const holdsInstallVolume = (
  mounts: ReadonlyArray<InspectedMount>,
  installVolume: InstallVolumeMount,
): boolean => {
  return mounts.some((mount) => {
    return (
      mount.type === "volume" &&
      mount.name === installVolume.name &&
      mount.destination === installVolume.mountPath
    )
  })
}

/**
 * Whether the CLI can re-create this Vault Cortex container with its data:
 * Compose does not run it, and it is on every named volume a CLI run mounts
 * for the install's mode, as its .env gives it.
 */
export const canRecreateContainer = (
  container: InstallContainer,
  install: { mode: Mode; instanceName: string },
): boolean => {
  if (container.installFolder?.managedBy === "compose") return false
  return instanceVolumeMounts(install).every((installVolume) => {
    return holdsInstallVolume(container.mounts, installVolume)
  })
}

/** The answer when a container holds the install's name. What files the folder holds no longer matters. */
const resolveFromContainer = (
  params: { install: InstallIdentity; container: InstallContainer },
  prompts: Prompts,
): InstallManagerAnswer | undefined => {
  const { install, container } = params
  const { instanceName, envFilePath } = install

  if (!isVaultCortexImage(container.image)) {
    prompts.error(
      describeForeignInstanceContainer({ instanceName, image: container.image, envFilePath }),
    )
    return undefined
  }
  if (container.installFolder?.managedBy === "compose") return { kind: "compose", container }
  return { kind: canRecreateContainer(container, install) ? "cli" : "other-storage", container }
}

/** The answer when no container holds the install's name. */
const resolveWithoutContainer = (
  targetDir: string,
  deps: { prompts: Prompts; docker: DockerRunner },
): InstallManagerAnswer | undefined => {
  const composeLookup = deps.docker.lookUpComposeProjectReading(targetDir)

  switch (composeLookup) {
    case "unknown":
      deps.prompts.error(describeUnknownComposeProject(targetDir))
      return undefined
    case "found":
      return { kind: "compose-labels", container: undefined }
    case "none":
      if (folderHoldsComposeFile(targetDir)) return { kind: "compose-file", container: undefined }
      return { kind: "cli", container: undefined }
  }
}

/**
 * Which tool runs the install. It prints only the two refusals every command
 * shares and then returns undefined: Docker's answer could not be read, or
 * another app's container holds the name. Each caller decides what the other
 * answers mean for its command, a stopped Docker included.
 */
export const resolveInstallManager = (
  install: InstallIdentity,
  deps: { prompts: Prompts; docker: DockerRunner },
): InstallManagerAnswer | undefined => {
  const { prompts, docker } = deps
  const { targetDir, instanceName } = install
  const daemonStatus = docker.daemonStatus()

  if (daemonStatus !== "running") {
    return {
      kind: "docker-unavailable",
      daemonStatus,
      folderHoldsComposeFile: folderHoldsComposeFile(targetDir),
    }
  }
  const lookup = docker.lookUpInstallContainer(instanceName)

  switch (lookup.kind) {
    case "unknown":
      prompts.error(describeUnknownInstallContainer(instanceName))
      return undefined
    case "none":
      return resolveWithoutContainer(targetDir, deps)
    case "found":
      return resolveFromContainer({ install, container: lookup.container }, prompts)
  }
}
