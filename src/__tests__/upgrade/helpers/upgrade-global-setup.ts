/** Checks caller-built images before pulling releases and removes only labelled run objects. */

import { execFile } from "node:child_process"
import { randomUUID } from "node:crypto"
import { setTimeout as sleep } from "node:timers/promises"
import { promisify } from "node:util"
import type { TestProject } from "vitest/node"
import { version } from "../../../../package.json"
import { dockerOrThrow, runLabel } from "../../docker/docker-harness.js"
import {
  assertSuppliedImagePresent,
  printLine,
  removeRunObjects,
} from "../../docker/helpers/remote-boot-global-setup.js"

const execFileAsync = promisify(execFile)
const RELEASE_REGISTRY = "ghcr.io/aliasunder/vault-cortex"
// A slow registry must leave time for another attempt within the job's budget.
const PULL_TIMEOUT_MS = 120_000
// Brief registry outages get two retries before the moving tag is tried.
const PULL_ATTEMPTS = 3
// Give the registry time to recover between attempts.
const PULL_RETRY_DELAY_MS = 10_000

declare module "vitest" {
  // eslint-disable-next-line @typescript-eslint/consistent-type-definitions -- declaration merging needs an interface
  export interface ProvidedContext {
    localImage: string
    releasedLocalImage: string
    releasedRemoteImage: string
    releasedVersion: string
  }
}

export const suppliedImage = ({
  variableName,
  buildCommand,
}: {
  variableName: string
  buildCommand: string
}): string => {
  const image = process.env[variableName]

  if (!image) throw new Error(`${variableName} is required. Build it with ${buildCommand}`)
  return image
}

const pullImage = async (image: string): Promise<void> => {
  for (let attempt = 1; attempt <= PULL_ATTEMPTS; attempt += 1) {
    try {
      await execFileAsync("docker", ["pull", image], { timeout: PULL_TIMEOUT_MS })
      return
    } catch (error) {
      if (attempt === PULL_ATTEMPTS) throw error
      printLine(`Pull ${attempt} of ${PULL_ATTEMPTS} of ${image} failed. ${String(error)}`)
      await sleep(PULL_RETRY_DELAY_MS)
    }
  }
}

export const releasedImage = async ({
  releaseVersion,
  suffix,
  fallbackTag,
}: {
  releaseVersion: string
  suffix: string
  fallbackTag: string
}): Promise<string> => {
  const image = `${RELEASE_REGISTRY}:v${releaseVersion}${suffix}`

  try {
    await pullImage(image)
    return image
  } catch (error) {
    // The moving tag is another release, so the run would pass for an upgrade it never made.
    if (process.env.RELEASED_VERSION) throw error
    printLine(
      `Could not pull ${image}; falling back to ${RELEASE_REGISTRY}:${fallbackTag}. ${String(error)}`,
    )
  }

  const fallback = `${RELEASE_REGISTRY}:${fallbackTag}`
  await pullImage(fallback)
  return fallback
}

const printImage = async (image: string): Promise<void> => {
  const identity = await dockerOrThrow([
    "image",
    "inspect",
    "-f",
    '{{.Id}} version={{index .Config.Labels "org.opencontainers.image.version"}}',
    image,
  ])
  printLine(`${image} ${identity.trim()}`)
}

const setup = async (project: TestProject): Promise<() => Promise<void>> => {
  const runId = randomUUID()
  const localBuild = "docker build --target local -t vault-cortex:local-ci ."
  const remoteBuild = "npm run build:remote-image"
  const localImage = suppliedImage({ variableName: "LOCAL_IMAGE", buildCommand: localBuild })
  const remoteImage = suppliedImage({ variableName: "REMOTE_IMAGE", buildCommand: remoteBuild })
  await assertSuppliedImagePresent({
    image: localImage,
    variableName: "LOCAL_IMAGE",
    buildCommand: localBuild,
  })
  await assertSuppliedImagePresent({
    image: remoteImage,
    variableName: "REMOTE_IMAGE",
    buildCommand: remoteBuild,
  })
  const releaseVersion = process.env.RELEASED_VERSION || version
  printLine(`upgrade run ${runId}: ${runLabel(runId)}; starting from release ${releaseVersion}`)
  // Pulled at the same time, so a registry that hangs on every attempt still
  // ends in Docker's own error before upgrade_tests.yml's job limit.
  const [releasedLocal, releasedRemote] = await Promise.all([
    releasedImage({ releaseVersion, suffix: "", fallbackTag: "latest" }),
    releasedImage({ releaseVersion, suffix: "-remote", fallbackTag: "remote" }),
  ])

  for (const image of [releasedLocal, releasedRemote, localImage, remoteImage]) {
    await printImage(image)
  }

  project.provide("dockerRunId", runId)
  project.provide("localImage", localImage)
  project.provide("remoteImage", remoteImage)
  project.provide("releasedLocalImage", releasedLocal)
  project.provide("releasedRemoteImage", releasedRemote)
  project.provide("releasedVersion", releaseVersion)
  return () => removeRunObjects({ runId, ownedImage: undefined })
}

export default setup
