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

export type InstallManager =
  | { kind: "cli"; container: InstallContainer | undefined }
  /**
   * A Compose container under the install's name, or, with no container there,
   * one under another name whose labels name the folder or its .env.
   */
  | { kind: "compose"; evidence: "container"; container: InstallContainer | undefined }
  /** No container at all, and a Compose file in the folder, which a CLI install's folder can hold too. */
  | { kind: "compose"; evidence: "compose-file"; container: undefined }
  /**
   * A container that keeps its data somewhere other than the named volumes a
   * CLI run mounts (one volume, other volume names, a host folder), so
   * re-creating it would start the server without that data.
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
 * Compose does not run it, and it is on every named volume a CLI run mounts.
 */
export const isCliContainer = (
  container: InstallContainer,
  install: { mode: Mode; instanceName: string },
): boolean => {
  if (container.installFolder?.managedBy === "compose") return false
  return instanceVolumeMounts(install).every((installVolume) => {
    return holdsInstallVolume(container.mounts, installVolume)
  })
}

/** The answer when a container holds the install's name, which decides whatever files the folder holds. */
const resolveFromContainer = (
  params: { install: InstallIdentity; container: InstallContainer },
  prompts: Prompts,
): InstallManager | undefined => {
  const { install, container } = params
  const { instanceName, envFilePath } = install

  if (!isVaultCortexImage(container.image)) {
    prompts.error(
      describeForeignInstanceContainer({ instanceName, image: container.image, envFilePath }),
    )
    return undefined
  }
  if (container.installFolder?.managedBy === "compose") {
    return { kind: "compose", evidence: "container", container }
  }
  return { kind: isCliContainer(container, install) ? "cli" : "other-storage", container }
}

/** The answer when no container holds the install's name. */
const resolveWithoutContainer = (
  targetDir: string,
  deps: { prompts: Prompts; docker: DockerRunner },
): InstallManager | undefined => {
  const composeLookup = deps.docker.lookUpComposeProjectReading(targetDir)

  switch (composeLookup) {
    case "unknown":
      deps.prompts.error(describeUnknownComposeProject(targetDir))
      return undefined
    case "found":
      return { kind: "compose", evidence: "container", container: undefined }
    case "none":
      if (folderHoldsComposeFile(targetDir)) {
        return { kind: "compose", evidence: "compose-file", container: undefined }
      }
      return { kind: "cli", container: undefined }
  }
}

/**
 * Which tool runs the install, or undefined after reporting a refusal: Docker's
 * answer could not be read, or another app's container holds the name.
 */
export const resolveInstallManager = (
  install: InstallIdentity,
  deps: { prompts: Prompts; docker: DockerRunner },
): InstallManager | undefined => {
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
