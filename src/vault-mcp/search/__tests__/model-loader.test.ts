import { describe, it, expect, vi, beforeEach, onTestFinished } from "vitest"
import { createModelLoader } from "../model-loader.js"
import { logger } from "../../../logger.js"

/** A stand-in for the parts of transformers.js the loader calls. */
const library = vi.hoisted(() => {
  const tokenizer = vi.fn()
  const encoder = vi.fn()
  const classifier = vi.fn()

  return {
    tokenizer,
    encoder,
    classifier,
    loadTokenizer: vi.fn(async (_model: string) => tokenizer),
    loadEncoder: vi.fn(async (_model: string, _options: unknown) => encoder),
    loadClassifier: vi.fn(async (_model: string, _options: unknown) => classifier),
  }
})

vi.mock("@huggingface/transformers", () => ({
  AutoTokenizer: { from_pretrained: library.loadTokenizer },
  AutoModel: { from_pretrained: library.loadEncoder },
  AutoModelForSequenceClassification: { from_pretrained: library.loadClassifier },
}))

const COMMIT = "1111111111111111111111111111111111111111"

const DEFAULT_MODEL_PIN = { model: "example/default-model", commit: "0123456789abcdef" }

const createLoader = (overrides: Partial<Parameters<typeof createModelLoader>[0]> = {}) => {
  return createModelLoader(
    {
      modelRole: "embedding model",
      model: "example/default-model",
      dtype: "q8",
      defaultModelPin: DEFAULT_MODEL_PIN,
      modelClass: "AutoModel",
      ...overrides,
    },
    logger,
  )
}

beforeEach(() => {
  vi.clearAllMocks()
})

describe("createModelLoader", () => {
  it("loads the weights in the given precision on one thread, so the model can't saturate the CPU", async () => {
    const loader = createLoader({ model: "example/other-model", dtype: "fp32" })

    expect(await loader.getModel()).toEqual({
      tokenizer: library.tokenizer,
      runModel: library.encoder,
    })
    expect(library.loadTokenizer).toHaveBeenCalledExactlyOnceWith("example/other-model", {
      revision: "main",
    })
    expect(library.loadEncoder).toHaveBeenCalledExactlyOnceWith("example/other-model", {
      revision: "main",
      dtype: "fp32",
      session_options: { intraOpNumThreads: 1, interOpNumThreads: 1 },
    })
    expect(library.loadClassifier).not.toHaveBeenCalled()
  })

  it("loads the tokenizer and the weights from the commit the setting names", async () => {
    const loader = createLoader({ commit: COMMIT })

    await loader.getModel()

    expect(library.loadTokenizer).toHaveBeenCalledExactlyOnceWith("example/default-model", {
      revision: COMMIT,
    })
    expect(library.loadEncoder).toHaveBeenCalledExactlyOnceWith("example/default-model", {
      revision: COMMIT,
      dtype: "q8",
      session_options: { intraOpNumThreads: 1, interOpNumThreads: 1 },
    })
  })

  it("loads a classifier when asked for one", async () => {
    const loader = createLoader({ modelClass: "AutoModelForSequenceClassification" })

    const { runModel } = await loader.getModel()

    expect(runModel).toBe(library.classifier)
    expect(library.loadEncoder).not.toHaveBeenCalled()
  })

  it.each([
    {
      label: "the default model at its pinned commit",
      commit: undefined,
      revision: "0123456789abcdef",
    },
    { label: "a model at the commit its setting names", commit: COMMIT, revision: COMMIT },
  ])(
    "logs $label, its precision and its load time on the first call only",
    async ({ commit, revision }) => {
      const infoSpy = vi.spyOn(logger, "info")
      onTestFinished(() => infoSpy.mockRestore())
      const loader = createLoader({ modelRole: "reranker model", dtype: "fp32", commit })

      await loader.getModel()
      await loader.getModelForQuery()

      expect(infoSpy).toHaveBeenCalledExactlyOnceWith(
        "reranker model loaded",
        // The load time varies between runs, so the assertion checks only that elapsedMs
        // is a number.
        { model: "example/default-model", revision, dtype: "fp32", elapsedMs: expect.any(Number) },
      )
    },
  )

  it.each([
    {
      label: "the default model at its pinned commit",
      model: "example/default-model",
      revision: "0123456789abcdef",
    },
    { label: "any other model at main", model: "example/other-model", revision: "main" },
    {
      label: "a model at the commit its setting names",
      model: "example/default-model",
      commit: COMMIT,
      revision: COMMIT,
    },
  ])("names $label when the load fails", async ({ model, commit, revision }) => {
    library.loadEncoder.mockRejectedValueOnce(new Error("model download failed"))
    const warnSpy = vi.spyOn(logger, "warn")
    onTestFinished(() => warnSpy.mockRestore())
    const loader = createLoader({ model, commit })

    await expect(loader.getModel()).rejects.toThrow(new Error("model download failed"))
    expect(warnSpy).toHaveBeenCalledExactlyOnceWith("embedding model failed to load", {
      model,
      dtype: "q8",
      revision,
      error: "[Error]: model download failed",
    })
  })

  // Parsing a large tokenizer holds the server's one thread for over a second. A background
  // embedding pass tries the embedding model again for every note, and parsing the tokenizer again
  // on each retry runs the server out of memory.
  it("retries the weights after they fail to load, without loading the tokenizer again", async () => {
    library.loadEncoder.mockRejectedValueOnce(new Error("model download failed"))
    const loader = createLoader()

    await expect(loader.getModel()).rejects.toThrow(new Error("model download failed"))

    expect(await loader.getModel()).toEqual({
      tokenizer: library.tokenizer,
      runModel: library.encoder,
    })
    expect(library.loadEncoder).toHaveBeenCalledTimes(2)
    expect(library.loadTokenizer).toHaveBeenCalledTimes(1)
  })

  it("retries after the tokenizer fails to load", async () => {
    library.loadTokenizer.mockRejectedValueOnce(new Error("tokenizer download failed"))
    const loader = createLoader()

    await expect(loader.getModel()).rejects.toThrow(new Error("tokenizer download failed"))

    expect(await loader.getModel()).toEqual({
      tokenizer: library.tokenizer,
      runModel: library.encoder,
    })
    expect(library.loadTokenizer).toHaveBeenCalledTimes(2)
  })

  it("loads the model once for concurrent first calls", async () => {
    const loader = createLoader()

    await Promise.all([loader.getModel(), loader.getModelForQuery()])

    expect(library.loadTokenizer).toHaveBeenCalledTimes(1)
    expect(library.loadEncoder).toHaveBeenCalledTimes(1)
  })

  describe("a model that is still downloading", () => {
    /** Keeps the weights' download open until the test calls `finishDownload` or `failDownload`. */
    const startDownload = () => {
      vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] })
      onTestFinished(() => {
        vi.useRealTimers()
      })
      const download = Promise.withResolvers<typeof library.encoder>()
      library.loadEncoder.mockReturnValueOnce(download.promise)
      return {
        finishDownload: () => download.resolve(library.encoder),
        failDownload: () => download.reject(new Error("model download failed")),
      }
    }

    it("gives up on a query after 5 seconds and serves a later one from the same load", async () => {
      const { finishDownload } = startDownload()
      const loader = createLoader({ modelRole: "reranker model" })
      const onSettled = vi.fn()
      const query = loader.getModelForQuery()
      const refusal = expect(query.finally(onSettled)).rejects.toThrow(
        new Error("reranker model example/default-model is still loading"),
      )

      await vi.advanceTimersByTimeAsync(4_999)
      expect(onSettled).not.toHaveBeenCalled()
      await vi.advanceTimersByTimeAsync(1)
      await refusal

      finishDownload()
      expect(await loader.getModelForQuery()).toEqual({
        tokenizer: library.tokenizer,
        runModel: library.encoder,
      })
      expect(library.loadEncoder).toHaveBeenCalledTimes(1)
    })

    it("starts a new load for the next query when the download fails after a query gave up", async () => {
      const { failDownload } = startDownload()
      const loader = createLoader()
      const refusal = expect(loader.getModelForQuery()).rejects.toThrow(
        new Error("embedding model example/default-model is still loading"),
      )
      await vi.advanceTimersByTimeAsync(5_000)
      await refusal

      failDownload()
      // The failed download takes a few promise turns to reach the loader.
      await vi.advanceTimersByTimeAsync(0)

      expect(await loader.getModelForQuery()).toEqual({
        tokenizer: library.tokenizer,
        runModel: library.encoder,
      })
      expect(library.loadEncoder).toHaveBeenCalledTimes(2)
    })

    it("leaves no timer running once a query has its model", async () => {
      const { finishDownload } = startDownload()
      const loader = createLoader()
      const query = loader.getModelForQuery()
      const timersWhileLoading = vi.getTimerCount()
      finishDownload()

      await query

      expect({ timersWhileLoading, timersAfter: vi.getTimerCount() }).toEqual({
        timersWhileLoading: 1,
        timersAfter: 0,
      })
    })
  })
})
