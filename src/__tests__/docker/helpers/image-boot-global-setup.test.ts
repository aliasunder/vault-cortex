/** Image-boot global setup tests.
 *  - `assertSuppliedImagePresent` stops the run when REMOTE_IMAGE or
 *    LOCAL_IMAGE names an image Docker cannot inspect.
 *  - `removeRunObjects` removes exactly the Docker objects of one run: its
 *    labelled containers with their anonymous volumes, its labelled volumes,
 *    and the images it built. Each test sweeps a run ID of its own, never the
 *    current run's.
 *  - `prepareImages` checks the images the caller named before it builds one.
 *    When the second build fails, it removes the first image only if the run
 *    built it, and always throws the build's error.
 *  Needs Docker, like the rest of the image-boot tier. */

import { randomUUID } from "node:crypto"
import { mkdtemp, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { describe, expect, inject, it, onTestFinished, vi } from "vitest"
import {
  docker,
  dockerOrThrow,
  outputLines,
  runLabel,
  runLabelArgs,
  uniqueRunObjectName,
} from "../docker-harness.js"
import {
  assertSuppliedImagePresent,
  prepareImages,
  removeRunObjects,
} from "./image-boot-global-setup.js"

vi.mock("../docker-harness.js", { spy: true })

const IMAGE = inject("remoteImage")

const uniqueName = (scenario: string): string => uniqueRunObjectName("remote", scenario)

/** IDs of every container, in any state, named exactly `name`, as `docker ps`
 *  prints them. */
const containersNamed = async (name: string): Promise<string[]> => {
  // Docker matches the name filter as a regular expression, so the anchors
  // keep a longer name that contains this one out of the result.
  const listing = await dockerOrThrow(["ps", "-aq", "--filter", `name=^${name}$`])
  return outputLines(listing)
}

const allVolumes = async (): Promise<string[]> => {
  const listing = await dockerOrThrow(["volume", "ls", "-q"])
  return outputLines(listing).toSorted()
}

/** Collects the lines the setup prints to the console, keeping them out of the
 *  test output. */
const capturePrintedLines = (): string[] => {
  const printedLines: string[] = []
  const logSpy = vi.spyOn(console, "log").mockImplementation((line: unknown) => {
    printedLines.push(String(line))
  })
  onTestFinished(() => {
    logSpy.mockRestore()
  })
  return printedLines
}

/** A folder whose Dockerfile builds an empty `remote` image within seconds and
 *  fails on the `local` one, with no base image to pull. */
const createFailingLocalBuildFolder = async (): Promise<string> => {
  const buildFolder = await mkdtemp(join(tmpdir(), "image-boot-build-"))
  onTestFinished(async () => {
    await rm(buildFolder, { recursive: true, force: true })
  })
  await writeFile(
    join(buildFolder, "Dockerfile"),
    [
      "FROM scratch AS remote",
      "LABEL stage=remote",
      "FROM scratch AS local",
      "COPY this-file-is-missing-on-purpose /",
      "",
    ].join("\n"),
  )
  return buildFolder
}

/** Sets the images that the caller supplies. The run builds each one left out. */
const stubSuppliedImages = (suppliedImages: { remote?: string; local?: string }): void => {
  onTestFinished(() => {
    vi.unstubAllEnvs()
  })
  vi.stubEnv("REMOTE_IMAGE", suppliedImages.remote)
  vi.stubEnv("LOCAL_IMAGE", suppliedImages.local)
}

describe("assertSuppliedImagePresent", () => {
  it("resolves for an image Docker can inspect", async () => {
    await expect(
      assertSuppliedImagePresent({
        image: IMAGE,
        variableName: "REMOTE_IMAGE",
        buildInstruction: "npm run build:remote-image",
      }),
    ).resolves.toBeUndefined()
  })

  it("throws with Docker's inspect error and the build command for an image Docker cannot inspect", async () => {
    // Never tagged, as when REMOTE_IMAGE names an image nobody built.
    const missingImage = `vault-cortex:${uniqueName("never-built")}`

    // The same inspection the check runs. It must fail here, or the test would
    // pass without a failure to report, and its error text is what the check
    // should carry.
    const premiseInspection = await docker(["image", "inspect", missingImage])
    expect(premiseInspection.code).not.toBe(0)

    await expect(
      assertSuppliedImagePresent({
        image: missingImage,
        variableName: "REMOTE_IMAGE",
        buildInstruction: "npm run build:remote-image",
      }),
    ).rejects.toThrow(
      new Error(
        `REMOTE_IMAGE names ${missingImage}, which Docker cannot inspect: ${premiseInspection.stderr.trim()}. Build it with: npm run build:remote-image`,
      ),
    )
  })
})

describe("removeRunObjects", () => {
  it("removes the run's labelled containers with their anonymous volumes and its labelled volumes, prints each container's state first, and leaves another run's containers alone", async () => {
    const runId = randomUUID()
    const label = runLabel(runId)

    // The decoy carries the label of the current test run, not of the run swept
    // here. It is created before the volume baseline below, so its own anonymous
    // volumes are part of it.
    const decoyName = uniqueName("teardown-decoy")
    await dockerOrThrow(["create", "--pull=never", "--name", decoyName, ...runLabelArgs(), IMAGE])
    onTestFinished(async () => {
      await dockerOrThrow(["rm", "-f", "-v", decoyName])
    })
    const decoyIds = await containersNamed(decoyName)

    const volumesBefore = await allVolumes()

    // The teardown under test should already have removed the labelled volume
    // and container, and `rm` of a missing object exits non-zero, so these
    // backstops do not check their results. Vitest runs onTestFinished
    // callbacks in reverse order, so the container goes before the volume it
    // mounts.
    const labelledVolume = uniqueName("teardown-volume")
    await dockerOrThrow(["volume", "create", "--label", label, labelledVolume])
    onTestFinished(async () => {
      await docker(["volume", "rm", "-f", labelledVolume])
    })

    // Created, never started: the image's declared volumes become the
    // container's anonymous volumes, and the labelled volume stays in use
    // until the container is gone.
    const leftoverName = uniqueName("teardown-leftover")
    await dockerOrThrow([
      "create",
      "--pull=never",
      "--name",
      leftoverName,
      "--label",
      label,
      "-v",
      `${labelledVolume}:/teardown-volume`,
      IMAGE,
    ])
    onTestFinished(async () => {
      await docker(["rm", "-f", "-v", leftoverName])
    })

    // Without anonymous volumes, the volume baseline check below would pass
    // whether or not the container's removal took them.
    const anonymousVolumes = (await allVolumes()).filter(
      (volume) => !volumesBefore.includes(volume) && volume !== labelledVolume,
    )
    expect(anonymousVolumes.length).toBeGreaterThan(0)

    const leftoverIds = await containersNamed(leftoverName)
    const leftoverState = await dockerOrThrow(["inspect", "-f", "{{json .State}}", leftoverName])
    const printedLines = capturePrintedLines()

    await removeRunObjects({ runId, ownedImages: [] })

    expect(await containersNamed(decoyName)).toEqual(decoyIds)
    expect(await dockerOrThrow(["ps", "-aq", "--filter", `label=${label}`])).toBe("")
    expect(await dockerOrThrow(["volume", "ls", "-q", "--filter", `label=${label}`])).toBe("")
    expect(await allVolumes()).toEqual(volumesBefore)
    expect(printedLines).toEqual([
      `leftover container /${leftoverName} ${leftoverState.trim()}`,
      // A container that never started has empty logs.
      "",
      `container test run ${runId}: removed 2 Docker object(s)`,
      ...leftoverIds.map((containerId) => `  leftover container ${containerId}`),
      `  volume ${labelledVolume}`,
    ])
  })

  it("prints the summary, then throws naming a volume it could not remove with Docker's error", async () => {
    const runId = randomUUID()

    // Vitest runs onTestFinished callbacks in reverse order, so the container
    // goes before the volume it mounts. The teardown under test cannot remove
    // either, so both removals are checked.
    const heldVolume = uniqueName("teardown-held-volume")
    await dockerOrThrow(["volume", "create", "--label", runLabel(runId), heldVolume])
    onTestFinished(async () => {
      await dockerOrThrow(["volume", "rm", heldVolume])
    })

    // Another run's container that is never started still holds the volume,
    // so the teardown skips the container and fails to remove the volume.
    const holderName = uniqueName("teardown-holder")
    await dockerOrThrow([
      "create",
      "--pull=never",
      "--name",
      holderName,
      ...runLabelArgs(),
      "-v",
      `${heldVolume}:/held-volume`,
      IMAGE,
    ])
    onTestFinished(async () => {
      await dockerOrThrow(["rm", "-f", "-v", holderName])
    })

    // The same removal the teardown runs. It must fail here, or the test would
    // pass without a failure to report, and its error text is what the
    // teardown should report.
    const premiseRemoval = await docker(["volume", "rm", "-f", heldVolume])
    expect(premiseRemoval.code).not.toBe(0)

    const printedLines = capturePrintedLines()

    await expect(removeRunObjects({ runId, ownedImages: [] })).rejects.toThrow(
      new Error(
        `container test run ${runId} left Docker objects behind:\nvolume ${heldVolume}: ${premiseRemoval.stderr.trim()}`,
      ),
    )
    expect(printedLines).toEqual([`container test run ${runId}: removed 0 Docker object(s)`])
  })

  it("removes the image the run built, leaving the image it was tagged from", async () => {
    const runId = randomUUID()
    const ownedImage = `vault-cortex:${uniqueName("teardown-owned")}`
    const sourceImageId = await dockerOrThrow(["image", "inspect", "-f", "{{.Id}}", IMAGE])

    await dockerOrThrow(["tag", IMAGE, ownedImage])
    onTestFinished(async () => {
      // The teardown under test should already have removed the tag, so a
      // non-zero exit is the expected outcome and is not checked.
      await docker(["image", "rm", ownedImage])
    })
    const printedLines = capturePrintedLines()

    await removeRunObjects({ runId, ownedImages: [ownedImage] })

    expect(printedLines).toEqual([
      `container test run ${runId}: removed 1 Docker object(s)`,
      `  image ${ownedImage}`,
    ])
    expect(await dockerOrThrow(["image", "ls", "-q", ownedImage])).toBe("")
    expect(await dockerOrThrow(["image", "inspect", "-f", "{{.Id}}", IMAGE])).toBe(sourceImageId)
  })

  it("prints the summary, then throws naming an image it could not remove with Docker's error", async () => {
    const runId = randomUUID()
    // Never tagged, as when the image is gone before the teardown runs.
    const ownedImage = `vault-cortex:${uniqueName("teardown-missing")}`

    // The same removal the teardown runs. It must fail here, or the test would
    // pass without a failure to report, and its error text is what the
    // teardown should report.
    const premiseRemoval = await docker(["image", "rm", ownedImage])
    expect(premiseRemoval.code).not.toBe(0)

    const printedLines = capturePrintedLines()

    await expect(removeRunObjects({ runId, ownedImages: [ownedImage] })).rejects.toThrow(
      new Error(
        `container test run ${runId} left Docker objects behind:\nimage ${ownedImage}: ${premiseRemoval.stderr.trim()}`,
      ),
    )
    expect(printedLines).toEqual([`container test run ${runId}: removed 0 Docker object(s)`])
  })

  it("removes the run's other image when one image can't be removed", async () => {
    const runId = randomUUID()
    // Never tagged, so its removal fails.
    const missingImage = `vault-cortex:${uniqueName("teardown-missing")}`
    const ownedImage = `vault-cortex:${uniqueName("teardown-owned")}`
    const premiseRemoval = await docker(["image", "rm", missingImage])
    expect(premiseRemoval.code).not.toBe(0)

    await dockerOrThrow(["tag", IMAGE, ownedImage])
    onTestFinished(async () => {
      // The teardown under test should already have removed the tag.
      await docker(["image", "rm", ownedImage])
    })
    const printedLines = capturePrintedLines()

    await expect(
      removeRunObjects({ runId, ownedImages: [missingImage, ownedImage] }),
    ).rejects.toThrow(
      new Error(
        `container test run ${runId} left Docker objects behind:\nimage ${missingImage}: ${premiseRemoval.stderr.trim()}`,
      ),
    )
    expect(printedLines).toEqual([
      `container test run ${runId}: removed 1 Docker object(s)`,
      `  image ${ownedImage}`,
    ])
    expect(await dockerOrThrow(["image", "ls", "-q", ownedImage])).toBe("")
  })
})

describe("prepareImages", () => {
  it("removes the image the run built when the second build fails", async () => {
    const runId = randomUUID()
    const builtImage = `vault-cortex:remote-boot-${runId}`
    const repositoryRoot = await createFailingLocalBuildFolder()
    stubSuppliedImages({})
    onTestFinished(async () => {
      // The cleanup under test should already have removed the image.
      await docker(["image", "rm", builtImage])
    })
    const printedLines = capturePrintedLines()

    await expect(prepareImages({ runId, repositoryRoot })).rejects.toThrow(
      new Error(`docker build of vault-cortex:local-boot-${runId} exited 1`),
    )

    // Docker can only remove an image that exists, so the second line proves the first build ran.
    expect(printedLines).toEqual([
      `container test run ${runId}: removed 1 Docker object(s)`,
      `  image ${builtImage}`,
    ])
    expect(await dockerOrThrow(["image", "ls", "-q", builtImage])).toBe("")
  })

  it("keeps an image the caller supplied when the second build fails", async () => {
    const runId = randomUUID()
    const repositoryRoot = await createFailingLocalBuildFolder()
    // A tag of its own, so that a failure of this test can't delete the image of the whole run.
    const suppliedImage = `vault-cortex:${uniqueName("caller-supplied")}`
    await dockerOrThrow(["tag", IMAGE, suppliedImage])
    onTestFinished(async () => {
      await dockerOrThrow(["image", "rm", suppliedImage])
    })
    stubSuppliedImages({ remote: suppliedImage })
    const printedLines = capturePrintedLines()

    await expect(prepareImages({ runId, repositoryRoot })).rejects.toThrow(
      new Error(`docker build of vault-cortex:local-boot-${runId} exited 1`),
    )

    expect(printedLines).toEqual([`container test run ${runId}: removed 0 Docker object(s)`])
    expect(await dockerOrThrow(["image", "inspect", "-f", "{{.Id}}", suppliedImage])).toBe(
      await dockerOrThrow(["image", "inspect", "-f", "{{.Id}}", IMAGE]),
    )
  })

  it("stops before any build when the second image the caller names doesn't exist", async () => {
    const runId = randomUUID()
    const missingImage = `vault-cortex:${uniqueName("never-built")}`
    const repositoryRoot = await createFailingLocalBuildFolder()
    const builtImage = `vault-cortex:remote-boot-${runId}`
    stubSuppliedImages({ local: missingImage })
    onTestFinished(async () => {
      // Exists only when a build ran by mistake.
      await docker(["image", "rm", builtImage])
    })
    const premiseInspection = await docker(["image", "inspect", missingImage])
    expect(premiseInspection.code).not.toBe(0)
    const printedLines = capturePrintedLines()

    await expect(prepareImages({ runId, repositoryRoot })).rejects.toThrow(
      new Error(
        `LOCAL_IMAGE names ${missingImage}, which Docker cannot inspect: ${premiseInspection.stderr.trim()}. Build it with: npm run build:local-image, which tags vault-cortex:local-ci`,
      ),
    )

    expect(printedLines).toEqual([])
    expect(await dockerOrThrow(["image", "ls", "-q", builtImage])).toBe("")
  })

  it("throws the build's error, and prints the cleanup's, when the first image can't be removed either", async () => {
    const runId = randomUUID()
    const builtImage = `vault-cortex:remote-boot-${runId}`
    const repositoryRoot = await createFailingLocalBuildFolder()
    stubSuppliedImages({})
    const harness =
      await vi.importActual<typeof import("../docker-harness.js")>("../docker-harness.js")
    vi.mocked(docker).mockImplementation(async (args) => {
      const isImageRemoval = args[0] === "image" && args[1] === "rm"
      return isImageRemoval
        ? { code: 1, stdout: "", stderr: "image is in use" }
        : harness.docker(args)
    })
    onTestFinished(async () => {
      vi.mocked(docker).mockReset()
      await dockerOrThrow(["image", "rm", builtImage])
    })
    const printedLines = capturePrintedLines()

    await expect(prepareImages({ runId, repositoryRoot })).rejects.toThrow(
      new Error(`docker build of vault-cortex:local-boot-${runId} exited 1`),
    )

    expect(printedLines).toEqual([
      `container test run ${runId}: removed 0 Docker object(s)`,
      `[Error]: container test run ${runId} left Docker objects behind:\nimage ${builtImage}: image is in use`,
    ])
  })
})
