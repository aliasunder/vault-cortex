/** Global setup of `npm run test:image-boot`, which boots both images. One test
 *  run owns its images and every Docker object it labels. The upgrade tests'
 *  setup shares everything exported here, except `prepareImages`.
 *  1. Picks a run ID.
 *  2. Checks that Docker has each image that REMOTE_IMAGE or LOCAL_IMAGE names
 *     (CI, or a reused local build).
 *  3. Builds the other images under tags of its own.
 *  4. Hands the images and run ID to the tests (`inject`).
 *  5. On teardown, prints then removes every container left with the run's
 *     label, removes the run's labelled volumes, then the images it built. */

import { spawn } from "node:child_process"
import { randomUUID } from "node:crypto"
import { once } from "node:events"
import type { TestProject } from "vitest/node"
import { describeError } from "../../../utils/describe-error.js"
// The harness calls Vitest's `inject` only inside its functions, so importing
// it here, outside a test worker, is safe.
import { containerLogs, docker, outputLines, runLabel } from "../docker-harness.js"

// Vitest types `provide` and `inject` by merging into this interface, which a
// type alias cannot do.
declare module "vitest" {
  // eslint-disable-next-line @typescript-eslint/consistent-type-definitions -- declaration merging needs an interface
  export interface ProvidedContext {
    remoteImage: string
    localImage: string
    dockerRunId: string
  }
}

/** Prints a line to the test run's output, which is where a contributor or a
 *  CI log reads the run ID and the teardown's diagnostics. */
export const printLine = (line: string): void => {
  // eslint-disable-next-line no-console -- this output is the run's report to the person or CI log running it
  console.log(line)
}

/** The variable that names an image the caller built, and how to build it,
 *  for each Dockerfile target. The instruction names the tag it builds, because the
 *  variable may name another one. */
export const SUPPLIED_IMAGE_SETTINGS = {
  remote: {
    variableName: "REMOTE_IMAGE",
    buildInstruction: "npm run build:remote-image, which tags vault-cortex:remote-ci",
  },
  local: {
    variableName: "LOCAL_IMAGE",
    buildInstruction: "npm run build:local-image, which tags vault-cortex:local-ci",
  },
} as const

type ImageTarget = keyof typeof SUPPLIED_IMAGE_SETTINGS

/** Builds the image with its output on the terminal, so a long or failing
 *  build is visible as it happens. */
const buildRunImage = async ({
  target,
  image,
  repositoryRoot,
}: {
  /** The Dockerfile stage to build. */
  target: ImageTarget
  image: string
  repositoryRoot: string
}): Promise<void> => {
  const build = spawn("docker", ["build", "--target", target, "-t", image, "."], {
    cwd: repositoryRoot,
    stdio: "inherit",
  })
  const [exitCode, signal] = await once(build, "close")

  if (signal) throw new Error(`docker build of ${image} was killed by ${signal}`)
  if (exitCode !== 0) throw new Error(`docker build of ${image} exited ${exitCode}`)
}

/** Fails before the scenarios start when Docker cannot inspect a caller-supplied image. */
export const assertSuppliedImagePresent = async ({
  image,
  variableName,
  buildInstruction,
}: {
  image: string
  variableName: string
  buildInstruction: string
}): Promise<void> => {
  const inspection = await docker(["image", "inspect", image])

  if (inspection.code !== 0) {
    // The message carries Docker's error, which tells a missing image apart
    // from a stopped daemon.
    throw new Error(
      `${variableName} names ${image}, which Docker cannot inspect: ${inspection.stderr.trim()}. Build it with: ${buildInstruction}`,
    )
  }
}

/** Prints a leftover container's state and logs. A failed diagnostic is
 *  printed in their place, so it never stops the container's removal. */
const printContainerDiagnostics = async (containerId: string): Promise<void> => {
  const state = await docker(["inspect", "-f", "{{.Name}} {{json .State}}", containerId])
  printLine(
    state.code === 0
      ? `leftover container ${state.stdout.trim()}`
      : `could not inspect leftover container ${containerId}: ${state.stderr.trim()}`,
  )

  // containerLogs throws when `docker logs` fails or its output passes the
  // harness's buffer limit, so the failure is printed here instead.
  try {
    printLine(await containerLogs(containerId))
  } catch (error) {
    printLine(`could not read the logs of ${containerId}: ${describeError(error)}`)
  }
}

/** Removes every container and volume labelled with the run ID, then the images
 *  the run built, and throws when any listing or removal failed. A leftover
 *  container means its scenario's own cleanup never ran, so its diagnostics go
 *  to the log first. */
export const removeRunObjects = async ({
  runId,
  ownedImages,
}: {
  runId: string
  ownedImages: ReadonlyArray<string>
}): Promise<void> => {
  const runLabelFilter = `label=${runLabel(runId)}`
  // Collected rather than thrown at once, so one failed removal never stops
  // the rest of the sweep.
  const failures: string[] = []
  const removed: string[] = []

  const containerListing = await docker(["ps", "-aq", "--filter", runLabelFilter])

  if (containerListing.code !== 0) {
    failures.push(`listing containers: ${containerListing.stderr.trim()}`)
  }

  for (const containerId of outputLines(containerListing.stdout)) {
    await printContainerDiagnostics(containerId)

    const removal = await docker(["rm", "-f", "-v", containerId])

    if (removal.code !== 0) {
      failures.push(`container ${containerId}: ${removal.stderr.trim()}`)
      continue
    }
    removed.push(`leftover container ${containerId}`)
  }

  // Volumes and images stay in use until the containers that mount or run
  // them are gone, so they are removed only after the containers.
  const volumeListing = await docker(["volume", "ls", "-q", "--filter", runLabelFilter])

  if (volumeListing.code !== 0) failures.push(`listing volumes: ${volumeListing.stderr.trim()}`)

  for (const volumeName of outputLines(volumeListing.stdout)) {
    const removal = await docker(["volume", "rm", "-f", volumeName])

    if (removal.code !== 0) {
      failures.push(`volume ${volumeName}: ${removal.stderr.trim()}`)
      continue
    }
    removed.push(`volume ${volumeName}`)
  }

  for (const ownedImage of ownedImages) {
    const removal = await docker(["image", "rm", ownedImage])

    if (removal.code !== 0) {
      failures.push(`image ${ownedImage}: ${removal.stderr.trim()}`)
      continue
    }
    removed.push(`image ${ownedImage}`)
  }

  printLine(`container test run ${runId}: removed ${removed.length} Docker object(s)`)
  for (const removedObject of removed) printLine(`  ${removedObject}`)

  if (failures.length > 0) {
    throw new Error(
      `container test run ${runId} left Docker objects behind:\n${failures.join("\n")}`,
    )
  }
}

/** The image the caller named, or a new build of the target for this run. */
const prepareImage = async ({
  target,
  runId,
  repositoryRoot,
}: {
  target: ImageTarget
  runId: string
  repositoryRoot: string
}): Promise<{ image: string; builtByRun: boolean }> => {
  const suppliedImage = process.env[SUPPLIED_IMAGE_SETTINGS[target].variableName]

  if (suppliedImage) return { image: suppliedImage, builtByRun: false }

  const image = `vault-cortex:${target}-boot-${runId}`
  await buildRunImage({ target, image, repositoryRoot })
  return { image, builtByRun: true }
}

type PreparedImage = Awaited<ReturnType<typeof prepareImage>>

const listImagesBuiltByRun = (preparedImages: ReadonlyArray<PreparedImage>): string[] => {
  return preparedImages.filter(({ builtByRun }) => builtByRun).map(({ image }) => image)
}

/** First checks the images the caller named, so that a mistyped name fails before
 *  a build that takes minutes. Then prepares both images, one after the other, so
 *  the second build reuses the stages the first one made. */
export const prepareImages = async (params: {
  runId: string
  repositoryRoot: string
}): Promise<{ remote: PreparedImage; local: PreparedImage }> => {
  for (const { variableName, buildInstruction } of Object.values(SUPPLIED_IMAGE_SETTINGS)) {
    const suppliedImage = process.env[variableName]

    if (suppliedImage) {
      await assertSuppliedImagePresent({ image: suppliedImage, variableName, buildInstruction })
    }
  }

  const remote = await prepareImage({ ...params, target: "remote" })

  try {
    const local = await prepareImage({ ...params, target: "local" })
    return { remote, local }
  } catch (error) {
    // Vitest gets the teardown only from a setup that finished, so the first
    // image is removed here.
    try {
      await removeRunObjects({ runId: params.runId, ownedImages: listImagesBuiltByRun([remote]) })
    } catch (cleanupError) {
      // Printed, so that the error that stopped the setup is the one thrown.
      printLine(describeError(cleanupError))
    }
    throw error
  }
}

const setup = async (project: TestProject): Promise<() => Promise<void>> => {
  const runId = randomUUID()

  printLine(
    `container test run ${runId}: containers and volumes carry the label ${runLabel(runId)} (see CONTRIBUTING.md to remove them after a killed run)`,
  )

  const { remote, local } = await prepareImages({ runId, repositoryRoot: project.config.root })

  project.provide("remoteImage", remote.image)
  project.provide("localImage", local.image)
  project.provide("dockerRunId", runId)

  const ownedImages = listImagesBuiltByRun([remote, local])

  return () => removeRunObjects({ runId, ownedImages })
}

export default setup
