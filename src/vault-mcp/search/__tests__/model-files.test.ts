import { chmod, mkdir, mkdtemp, readdir, readFile, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { dirname, join } from "node:path"
import { describe, it, expect, vi, onTestFinished } from "vitest"
import { runsAsRoot } from "../../../__tests__/runs-as-root.js"
import { logger } from "../../../logger.js"
import { getModelRevision, removeFilesOfOtherCommit } from "../model-files.js"

const FIRST_COMMIT = "1111111111111111111111111111111111111111"
const SECOND_COMMIT = "2222222222222222222222222222222222222222"

const MODEL = "example/pinned-model"
const OTHER_MODEL = "example/other-model"

describe("getModelRevision", () => {
  const DEFAULT_MODEL_PIN = { model: "example/default-model", commit: SECOND_COMMIT }

  it.each([
    {
      label: "the operator's commit",
      source: { model: MODEL, commit: FIRST_COMMIT },
      revision: FIRST_COMMIT,
    },
    {
      label: "the operator's commit over the default model's own",
      source: { model: "example/default-model", commit: FIRST_COMMIT },
      revision: FIRST_COMMIT,
    },
    {
      label: "the default model's own commit when the operator set none",
      source: { model: "example/default-model" },
      revision: SECOND_COMMIT,
    },
    { label: "main for any other model", source: { model: MODEL }, revision: "main" },
  ])("returns $label", ({ source, revision }) => {
    expect(getModelRevision(source, DEFAULT_MODEL_PIN)).toBe(revision)
  })
})

describe("removeFilesOfOtherCommit", () => {
  /** Makes a model cache that holds a weights file for two models. */
  const createModelCache = async (): Promise<string> => {
    const modelCacheDir = await mkdtemp(join(tmpdir(), "model-files-"))
    onTestFinished(() => rm(modelCacheDir, { recursive: true, force: true }))
    for (const model of [MODEL, OTHER_MODEL]) await downloadWeights(modelCacheDir, model)
    return modelCacheDir
  }

  /** Writes a weights file where transformers.js puts it. */
  const downloadWeights = async (modelCacheDir: string, model: string): Promise<void> => {
    const weightsPath = join(modelCacheDir, model, "onnx", "model_quantized.onnx")
    await mkdir(dirname(weightsPath), { recursive: true })
    await writeFile(weightsPath, "weights")
  }

  /** Lists the files in a model cache, each path relative to the cache folder. */
  const listCacheFiles = async (modelCacheDir: string): Promise<string[]> => {
    const entries = await readdir(modelCacheDir, { recursive: true, withFileTypes: true })
    return entries
      .filter((entry) => entry.isFile())
      .map((entry) => join(entry.parentPath, entry.name).slice(modelCacheDir.length + 1))
      .toSorted()
  }

  const PINNED_WEIGHTS = "example/pinned-model/onnx/model_quantized.onnx"
  const OTHER_WEIGHTS = "example/other-model/onnx/model_quantized.onnx"
  const COMMIT_RECORD = ".commits/example/pinned-model"

  it("keeps every file and records nothing when no commit was ever set", async () => {
    const modelCacheDir = await createModelCache()

    await removeFilesOfOtherCommit({ modelCacheDir, model: MODEL }, logger)

    expect(await listCacheFiles(modelCacheDir)).toEqual([OTHER_WEIGHTS, PINNED_WEIGHTS])
  })

  it("deletes the model's files and no other model's when a commit is first set", async () => {
    const modelCacheDir = await createModelCache()

    await removeFilesOfOtherCommit({ modelCacheDir, model: MODEL, commit: FIRST_COMMIT }, logger)

    expect(await listCacheFiles(modelCacheDir)).toEqual([COMMIT_RECORD, OTHER_WEIGHTS])
    expect(await readFile(join(modelCacheDir, COMMIT_RECORD), "utf8")).toBe(FIRST_COMMIT)
  })

  it("keeps the files downloaded from the commit that is still set", async () => {
    const modelCacheDir = await createModelCache()
    const source = { modelCacheDir, model: MODEL, commit: FIRST_COMMIT }
    await removeFilesOfOtherCommit(source, logger)
    await downloadWeights(modelCacheDir, MODEL)

    await removeFilesOfOtherCommit(source, logger)

    expect(await listCacheFiles(modelCacheDir)).toEqual([
      COMMIT_RECORD,
      OTHER_WEIGHTS,
      PINNED_WEIGHTS,
    ])
  })

  it("deletes the files when the commit changes", async () => {
    const modelCacheDir = await createModelCache()
    await removeFilesOfOtherCommit({ modelCacheDir, model: MODEL, commit: FIRST_COMMIT }, logger)
    await downloadWeights(modelCacheDir, MODEL)

    await removeFilesOfOtherCommit({ modelCacheDir, model: MODEL, commit: SECOND_COMMIT }, logger)

    expect(await listCacheFiles(modelCacheDir)).toEqual([COMMIT_RECORD, OTHER_WEIGHTS])
    expect(await readFile(join(modelCacheDir, COMMIT_RECORD), "utf8")).toBe(SECOND_COMMIT)
  })

  it("deletes the files and the record when the commit is removed", async () => {
    const modelCacheDir = await createModelCache()
    await removeFilesOfOtherCommit({ modelCacheDir, model: MODEL, commit: FIRST_COMMIT }, logger)
    await downloadWeights(modelCacheDir, MODEL)

    await removeFilesOfOtherCommit({ modelCacheDir, model: MODEL }, logger)

    expect(await listCacheFiles(modelCacheDir)).toEqual([OTHER_WEIGHTS])
  })

  it.each([
    {
      label: "first set",
      previousCommit: undefined,
      commit: FIRST_COMMIT,
      loggedCommits: { previousCommit: "none", commit: FIRST_COMMIT },
    },
    {
      label: "changed",
      previousCommit: FIRST_COMMIT,
      commit: SECOND_COMMIT,
      loggedCommits: { previousCommit: FIRST_COMMIT, commit: SECOND_COMMIT },
    },
    {
      label: "removed",
      previousCommit: FIRST_COMMIT,
      commit: undefined,
      loggedCommits: { previousCommit: FIRST_COMMIT, commit: "none" },
    },
  ])(
    "logs the model with its old and new commit when a commit is $label",
    async ({ previousCommit, commit, loggedCommits }) => {
      const modelCacheDir = await createModelCache()
      await removeFilesOfOtherCommit(
        { modelCacheDir, model: MODEL, commit: previousCommit },
        logger,
      )
      const infoSpy = vi.spyOn(logger, "info")
      onTestFinished(() => infoSpy.mockRestore())

      await removeFilesOfOtherCommit({ modelCacheDir, model: MODEL, commit }, logger)

      expect(infoSpy).toHaveBeenCalledExactlyOnceWith(
        "search model commit differs from the recorded one, so its files download at the next load",
        { model: MODEL, ...loggedCommits },
      )
    },
  )

  // Old files under a record of the new commit would load at every later start.
  it.skipIf(runsAsRoot)(
    "keeps the old record when the files can't be deleted, so the next start deletes them",
    async () => {
      const modelCacheDir = await createModelCache()
      await removeFilesOfOtherCommit({ modelCacheDir, model: MODEL, commit: FIRST_COMMIT }, logger)
      await downloadWeights(modelCacheDir, MODEL)
      const weightsFolder = join(modelCacheDir, MODEL, "onnx")
      const changedSource = { modelCacheDir, model: MODEL, commit: SECOND_COMMIT }
      await chmod(weightsFolder, 0o500)
      try {
        await expect(removeFilesOfOtherCommit(changedSource, logger)).rejects.toThrow(/^EACCES: /)
      } finally {
        await chmod(weightsFolder, 0o700)
      }

      expect(await readFile(join(modelCacheDir, COMMIT_RECORD), "utf8")).toBe(FIRST_COMMIT)
      await removeFilesOfOtherCommit(changedSource, logger)
      expect(await listCacheFiles(modelCacheDir)).toEqual([COMMIT_RECORD, OTHER_WEIGHTS])
    },
  )
})
