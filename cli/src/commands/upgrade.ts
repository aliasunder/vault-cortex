import { imageForMode, type DockerRunner } from "../adapters/docker.js"
import type { Prompts } from "../adapters/prompts.js"
import { containerStart } from "../steps/container-start.js"
import {
  classifyInstanceContainer,
  requireDaemonRunning,
  resolveDeployment,
} from "../steps/deployment.js"

export type UpgradeFlags = {
  dir?: string
}

export type UpgradeDeps = {
  prompts: Prompts
  docker: DockerRunner
  fetchFn: typeof fetch
}

/**
 * Pulls the latest image, re-creates the container, and verifies health.
 * The only lifecycle command that contacts the registry — restart re-creates
 * from the image already on disk.
 */
export const runUpgrade = async (flags: UpgradeFlags, deps: UpgradeDeps): Promise<number> => {
  const { prompts, docker, fetchFn } = deps

  prompts.intro("vault-cortex upgrade")

  const deployment = resolveDeployment(flags.dir, prompts)

  if (!deployment) return 1

  const image = imageForMode(deployment.mode)

  if (!requireDaemonRunning(docker, prompts)) return 1
  // Checked here so another app's container stops the run before the pull;
  // containerStart.recreate checks again after it.
  const instanceContainer = classifyInstanceContainer(
    { instanceName: deployment.instanceName, envFilePath: deployment.envFilePath },
    { prompts, docker },
  )

  if (instanceContainer.kind === "foreign") return 1
  // Checked before the pull too, so a taken port never costs a download;
  // the start checks again after it, since the pull can take minutes.
  if (!(await containerStart.checkPort({ deployment }, { prompts, docker }))) return 1

  const spinner = prompts.spinner()
  spinner.start(`Pulling ${image}`)
  const imagePulled = docker.pullImage(image)

  if (!imagePulled) {
    spinner.stop("Image pull failed — see output above.")
    return 1
  }
  spinner.stop("Image pulled.")

  return containerStart.recreate(
    {
      deployment,
      completionWhenRunning: {
        log: "Your vault data, search index, and settings are preserved.",
        outro: "Upgrade complete.",
      },
    },
    { prompts, docker, fetchFn },
  )
}
