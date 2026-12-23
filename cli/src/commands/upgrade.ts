import { imageForMode, type DockerRunner } from "../adapters/docker.js"
import type { Prompts } from "../adapters/prompts.js"
import { containerStart } from "../steps/container-start.js"
import { resolveDeployment } from "../steps/deployment.js"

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

  // Checked here so a refusal comes before the pull; containerStart.recreate
  // checks again after it.
  const managerCheck = containerStart.checkManager(
    { deployment, command: "upgrade", done: "nothing" },
    { prompts, docker },
  )

  if (managerCheck.kind === "refused") return 1
  // Checked before the pull too, so a taken port never costs a download;
  // the start checks again after it, since the pull can take minutes.
  const portFree = await containerStart.checkPort(
    { deployment, finishCommand: "upgrade" },
    { prompts, docker },
  )

  if (!portFree) return 1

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
      command: "upgrade",
      done: "pulled",
      completionWhenRunning: {
        log: "Your vault data, search index, and settings are preserved.",
        outro: "Upgrade complete.",
      },
    },
    { prompts, docker, fetchFn },
  )
}
