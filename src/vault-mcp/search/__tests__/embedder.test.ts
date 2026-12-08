import { describe, it, expect, vi, beforeEach, onTestFinished } from "vitest"
import { contentHash, createEmbedder, DEFAULT_EMBEDDER_SETTINGS } from "../embedder.js"
import { logger } from "../../../logger.js"

/** A stand-in for the parts of transformers.js the embedder calls. The fake
 *  model gives each text a vector filled with its own value (0.1 for the first,
 *  0.2 for the second), because identical vectors would hide a batch sliced at
 *  the wrong place. */
const library = vi.hoisted(() => {
  // A test sets the width to make the model disagree with the settings
  const fakeModel = { returnedDimensions: 384 }

  type TokenVectors = { textCount: number; outputName?: string }

  const tokenizer = vi.fn((texts: string[]) => {
    return { attention_mask: "attention mask", textCount: texts.length }
  })
  const model = vi.fn(
    async (modelInputs: { textCount: number }): Promise<Record<string, TokenVectors>> => {
      return { last_hidden_state: { textCount: modelInputs.textCount } }
    },
  )
  const normalizedVectors = (
    textCount: number,
    _normOrder: number,
    _axis: number,
  ): { data: unknown } => {
    const vectors = Array.from({ length: textCount }, (_, textIndex) => {
      return new Array<number>(fakeModel.returnedDimensions).fill(0.1 * (textIndex + 1))
    })
    return { data: Float32Array.from(vectors.flat()) }
  }
  const normalize = vi.fn(normalizedVectors)
  const meanPooling = vi.fn((tokenVectors: TokenVectors, _attentionMask: unknown) => {
    return {
      normalize: (normOrder: number, axis: number) => {
        return normalize(tokenVectors.textCount, normOrder, axis)
      },
    }
  })
  const loadTokenizer = vi.fn(async (_model: string) => tokenizer)
  const loadWeights = vi.fn(async (_model: string, _options: unknown) => model)

  return { fakeModel, tokenizer, model, normalize, meanPooling, loadTokenizer, loadWeights }
})

vi.mock("@huggingface/transformers", () => ({
  AutoTokenizer: { from_pretrained: library.loadTokenizer },
  AutoModel: { from_pretrained: library.loadWeights },
  mean_pooling: library.meanPooling,
}))

const E5_SETTINGS = {
  model: "example/e5-model",
  dimensions: 384,
  queryPrefix: "query:",
  passagePrefix: "passage:",
}

const TOKENIZER_OPTIONS = { padding: true, truncation: true, max_length: 512 }

beforeEach(() => {
  vi.clearAllMocks()
  library.fakeModel.returnedDimensions = 384
})

describe("DEFAULT_EMBEDDER_SETTINGS", () => {
  it("is bge-small-en-v1.5 at its 384 dimensions with no prefixes", () => {
    expect(DEFAULT_EMBEDDER_SETTINGS).toEqual({
      model: "Xenova/bge-small-en-v1.5",
      dimensions: 384,
      queryPrefix: "",
      passagePrefix: "",
    })
  })
})

describe("createEmbedder", () => {
  describe("loading the model", () => {
    it("loads the configured model's 8-bit weights on one thread, so it can't saturate the CPU", async () => {
      const embedder = createEmbedder(E5_SETTINGS, logger)

      await embedder.embedPassage("trigger load")

      expect(library.loadTokenizer).toHaveBeenCalledExactlyOnceWith("example/e5-model")
      expect(library.loadWeights).toHaveBeenCalledExactlyOnceWith("example/e5-model", {
        dtype: "q8",
        session_options: { intraOpNumThreads: 1, interOpNumThreads: 1 },
      })
    })

    it("logs the model and its load time on the first call only", async () => {
      const infoSpy = vi.spyOn(logger, "info")
      onTestFinished(() => infoSpy.mockRestore())
      const embedder = createEmbedder(DEFAULT_EMBEDDER_SETTINGS, logger)

      await embedder.embedPassage("hello")
      await embedder.embedQuery("again")

      expect(infoSpy).toHaveBeenCalledTimes(1)
      expect(infoSpy).toHaveBeenCalledWith(
        "embedding model loaded",
        // The load time varies run to run; its presence and type are the contract.
        { model: "Xenova/bge-small-en-v1.5", elapsedMs: expect.any(Number) },
      )
    })

    it.each([
      {
        label: "the default model at its pinned commit",
        settings: DEFAULT_EMBEDDER_SETTINGS,
        loggedSource: {
          model: "Xenova/bge-small-en-v1.5",
          revision: "ea104dacec62c0de699686887e3f920caeb4f3e3",
        },
      },
      {
        label: "a configured model at main",
        settings: E5_SETTINGS,
        loggedSource: { model: "example/e5-model", revision: "main" },
      },
    ])("names $label when the load fails", async ({ settings, loggedSource }) => {
      library.loadWeights.mockRejectedValueOnce(new Error("model download failed"))
      const warnSpy = vi.spyOn(logger, "warn")
      onTestFinished(() => warnSpy.mockRestore())
      const embedder = createEmbedder(settings, logger)

      await expect(embedder.embedPassage("test")).rejects.toThrow(
        new Error("model download failed"),
      )
      expect(warnSpy).toHaveBeenCalledTimes(1)
      expect(warnSpy).toHaveBeenCalledWith("embedding model failed to load", {
        ...loggedSource,
        error: "[Error]: model download failed",
      })
    })

    // Parsing a large tokenizer again for every note of a background pass runs the server out of
    // memory.
    it("retries the weights after they fail to load, without loading the tokenizer again", async () => {
      library.loadWeights.mockRejectedValueOnce(new Error("model download failed"))
      const embedder = createEmbedder(DEFAULT_EMBEDDER_SETTINGS, logger)

      await expect(embedder.embedPassage("test")).rejects.toThrow(
        new Error("model download failed"),
      )

      expect(await embedder.embedPassage("retry text")).toEqual(new Float32Array(384).fill(0.1))
      expect(library.loadWeights).toHaveBeenCalledTimes(2)
      expect(library.loadTokenizer).toHaveBeenCalledTimes(1)
    })

    it("retries after the tokenizer fails to load", async () => {
      library.loadTokenizer.mockRejectedValueOnce(new Error("tokenizer download failed"))
      const embedder = createEmbedder(DEFAULT_EMBEDDER_SETTINGS, logger)

      await expect(embedder.embedPassage("test")).rejects.toThrow(
        new Error("tokenizer download failed"),
      )

      expect(await embedder.embedPassage("retry text")).toEqual(new Float32Array(384).fill(0.1))
      expect(library.loadTokenizer).toHaveBeenCalledTimes(2)
    })

    it("loads the model once for concurrent first calls", async () => {
      const embedder = createEmbedder(DEFAULT_EMBEDDER_SETTINGS, logger)

      await Promise.all([embedder.embedPassage("first"), embedder.embedQuery("second")])

      expect(library.loadTokenizer).toHaveBeenCalledTimes(1)
      expect(library.loadWeights).toHaveBeenCalledTimes(1)
    })
  })

  describe("a model that is still downloading", () => {
    /** Holds the download of the weights until the test finishes it. */
    const startDownload = () => {
      vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] })
      onTestFinished(() => {
        vi.useRealTimers()
      })
      const download = Promise.withResolvers<typeof library.model>()
      library.loadWeights.mockReturnValueOnce(download.promise)
      return { finishDownload: () => download.resolve(library.model) }
    }

    it("gives up on a query after 5 seconds and serves a later one from the same load", async () => {
      const { finishDownload } = startDownload()
      const embedder = createEmbedder(E5_SETTINGS, logger)
      const onSettled = vi.fn()
      const query = embedder.embedQuery("garden water")
      const refusal = expect(query.finally(onSettled)).rejects.toThrow(
        new Error("embedding model example/e5-model is still loading"),
      )

      await vi.advanceTimersByTimeAsync(4_999)
      expect(onSettled).not.toHaveBeenCalled()
      await vi.advanceTimersByTimeAsync(1)
      await refusal

      finishDownload()
      expect(await embedder.embedQuery("garden water")).toEqual(new Float32Array(384).fill(0.1))
      expect(library.loadWeights).toHaveBeenCalledTimes(1)
    })

    it("keeps a passage waiting until the download ends", async () => {
      const { finishDownload } = startDownload()
      const embedder = createEmbedder(E5_SETTINGS, logger)
      const passage = embedder.embedPassage("Water the garden.")

      await vi.advanceTimersByTimeAsync(600_000)
      finishDownload()

      expect(await passage).toEqual(new Float32Array(384).fill(0.1))
    })

    it("leaves no timer running once a query has its model", async () => {
      const { finishDownload } = startDownload()
      const embedder = createEmbedder(E5_SETTINGS, logger)
      const query = embedder.embedQuery("garden water")
      const timersWhileLoading = vi.getTimerCount()
      finishDownload()

      await query

      expect({ timersWhileLoading, timersAfter: vi.getTimerCount() }).toEqual({
        timersWhileLoading: 1,
        timersAfter: 0,
      })
    })
  })

  describe("text sent to the model", () => {
    it("adds the query prefix to a query and cuts it at 512 tokens", async () => {
      const embedder = createEmbedder(E5_SETTINGS, logger)

      await embedder.embedQuery("garden water")

      expect(library.tokenizer).toHaveBeenCalledTimes(1)
      expect(library.tokenizer).toHaveBeenCalledWith(["query: garden water"], TOKENIZER_OPTIONS)
    })

    it("adds the passage prefix to a passage and cuts it at 512 tokens", async () => {
      const embedder = createEmbedder(E5_SETTINGS, logger)

      await embedder.embedPassage("Water the garden.")

      expect(library.tokenizer).toHaveBeenCalledTimes(1)
      expect(library.tokenizer).toHaveBeenCalledWith(
        ["passage: Water the garden."],
        TOKENIZER_OPTIONS,
      )
    })

    it("adds the passage prefix to each passage of a batch and cuts each at 512 tokens", async () => {
      const embedder = createEmbedder(E5_SETTINGS, logger)

      await embedder.embedPassages(["First entry.", "Second entry."])

      expect(library.tokenizer).toHaveBeenCalledTimes(1)
      expect(library.tokenizer).toHaveBeenCalledWith(
        ["passage: First entry.", "passage: Second entry."],
        TOKENIZER_OPTIONS,
      )
    })

    it("leaves queries and passages as they are without prefixes", async () => {
      const embedder = createEmbedder(DEFAULT_EMBEDDER_SETTINGS, logger)

      await embedder.embedQuery("garden water")
      await embedder.embedPassage("Water the garden.")

      expect(library.tokenizer.mock.calls.map(([texts]) => texts)).toEqual([
        ["garden water"],
        ["Water the garden."],
      ])
    })
  })

  describe("returned vectors", () => {
    it("returns one vector for a query and for a passage", async () => {
      const embedder = createEmbedder(DEFAULT_EMBEDDER_SETTINGS, logger)

      expect(await embedder.embedQuery("hello")).toEqual(new Float32Array(384).fill(0.1))
      expect(await embedder.embedPassage("hello")).toEqual(new Float32Array(384).fill(0.1))
    })

    it("returns each passage of a batch its own vector, in order", async () => {
      const embedder = createEmbedder(DEFAULT_EMBEDDER_SETTINGS, logger)

      expect(await embedder.embedPassages(["a", "b", "c"])).toEqual([
        new Float32Array(384).fill(0.1),
        new Float32Array(384).fill(0.2),
        new Float32Array(384).fill(0.1 * 3),
      ])
    })

    it("slices a batch at the configured width", async () => {
      library.fakeModel.returnedDimensions = 256
      const embedder = createEmbedder({ ...E5_SETTINGS, dimensions: 256 }, logger)

      expect(await embedder.embedPassages(["a", "b"])).toEqual([
        new Float32Array(256).fill(0.1),
        new Float32Array(256).fill(0.2),
      ])
    })

    it("returns an empty array for an empty batch without loading the model", async () => {
      const embedder = createEmbedder(DEFAULT_EMBEDDER_SETTINGS, logger)

      expect(await embedder.embedPassages([])).toEqual([])
      expect(library.loadTokenizer).not.toHaveBeenCalled()
      expect(library.loadWeights).not.toHaveBeenCalled()
    })

    it("pools over the tokens the tokenizer marked as text, so padding never counts", async () => {
      const embedder = createEmbedder(DEFAULT_EMBEDDER_SETTINGS, logger)

      await embedder.embedPassages(["short", "a longer passage"])

      expect(library.meanPooling).toHaveBeenCalledTimes(1)
      expect(library.meanPooling).toHaveBeenCalledWith({ textCount: 2 }, "attention mask")
    })

    it("scales each vector to length 1 by its L2 norm", async () => {
      const embedder = createEmbedder(DEFAULT_EMBEDDER_SETTINGS, logger)

      await embedder.embedPassages(["first", "second"])

      const textCount = 2
      const normOrder = 2
      const lastAxis = -1
      expect(library.normalize).toHaveBeenCalledExactlyOnceWith(textCount, normOrder, lastAxis)
    })

    it.each([
      {
        label: "last_hidden_state before any other output",
        outputNames: ["token_embeddings", "logits", "last_hidden_state"],
        pooledOutput: "last_hidden_state",
      },
      {
        label: "logits from a model with no last_hidden_state",
        outputNames: ["token_embeddings", "logits"],
        pooledOutput: "logits",
      },
      {
        label: "token_embeddings from a model with neither",
        outputNames: ["token_embeddings"],
        pooledOutput: "token_embeddings",
      },
    ])("pools $label", async ({ outputNames, pooledOutput }) => {
      library.model.mockResolvedValueOnce(
        Object.fromEntries(
          outputNames.map((outputName) => [outputName, { textCount: 1, outputName }]),
        ),
      )
      const embedder = createEmbedder(E5_SETTINGS, logger)

      await embedder.embedPassage("Water the garden.")

      expect(library.meanPooling).toHaveBeenCalledExactlyOnceWith(
        { textCount: 1, outputName: pooledOutput },
        "attention mask",
      )
    })

    it.each([
      {
        label: "another typed array",
        output: { data: new Float64Array(384).fill(0.1) },
        receivedType: "Float64Array",
      },
      { label: "no data", output: { data: undefined }, receivedType: "undefined" },
      { label: "null data", output: { data: null }, receivedType: "null" },
      {
        label: "an object whose constructor is not a function",
        output: { data: { constructor: undefined } },
        receivedType: "object",
      },
      {
        label: "an instance of an unnamed class",
        // The class expression is inline so it gets no inferred name.
        output: {
          data: new (class {
            values = [0.1]
          })(),
        },
        receivedType: "object",
      },
    ])(
      "names what the model returned when it returns $label instead of a Float32Array",
      async ({ output, receivedType }) => {
        library.normalize.mockReturnValueOnce(output)
        const embedder = createEmbedder(DEFAULT_EMBEDDER_SETTINGS, logger)

        await expect(embedder.embedPassage("test")).rejects.toThrow(
          new Error(`expected Float32Array from embedding model, got ${receivedType}`),
        )
      },
    )
  })

  describe("a model whose width differs from the setting", () => {
    it.each([
      { label: "narrower", returnedDimensions: 256 },
      { label: "wider", returnedDimensions: 768 },
    ])("refuses every vector of a $label model", async ({ returnedDimensions }) => {
      library.fakeModel.returnedDimensions = returnedDimensions
      const embedder = createEmbedder(E5_SETTINGS, logger)
      const widthError = new Error(
        `embedding model example/e5-model returns ${String(returnedDimensions)}-dimension vectors, but EMBEDDING_DIMENSIONS is 384`,
      )

      await expect(embedder.embedQuery("query")).rejects.toThrow(widthError)
      await expect(embedder.embedPassage("passage")).rejects.toThrow(widthError)
      await expect(embedder.embedPassages(["first", "second", "third"])).rejects.toThrow(widthError)
    })

    it("logs an error once, however many texts fail", async () => {
      library.fakeModel.returnedDimensions = 256
      const errorSpy = vi.spyOn(logger, "error")
      onTestFinished(() => errorSpy.mockRestore())
      const embedder = createEmbedder(E5_SETTINGS, logger)

      await Promise.allSettled([embedder.embedPassage("first"), embedder.embedPassage("second")])
      await Promise.allSettled([embedder.embedQuery("query")])

      expect(library.tokenizer).toHaveBeenCalledTimes(3)
      expect(errorSpy).toHaveBeenCalledTimes(1)
      expect(errorSpy).toHaveBeenCalledWith(
        "embedding width mismatch, falling back to keyword-only search",
        {
          error:
            "embedding model example/e5-model returns 256-dimension vectors, but EMBEDDING_DIMENSIONS is 384",
        },
      )
    })
  })

  // The index re-embeds the vault when these change, so a query prefix among them would re-embed
  // it for a setting that changes no stored vector.
  it("reports the settings its stored vectors depend on, which leave out the query prefix", () => {
    const embedder = createEmbedder(E5_SETTINGS, logger)

    expect(embedder.vectorSettings).toEqual({
      model: "example/e5-model",
      dimensions: 384,
      passagePrefix: "passage:",
    })
  })
})

describe("contentHash", () => {
  it("returns a hex SHA-256 hash", () => {
    const hash = contentHash("hello world")

    // The published SHA-256 digest of "hello world".
    expect(hash).toBe("b94d27b9934d3e08a52e52d7da7dabfac484efe37a5380ee9088f7ace2efcde9")
  })

  it("returns the same hash for the same input", () => {
    const hash1 = contentHash("test content")
    const hash2 = contentHash("test content")

    expect(hash1).toBe(hash2)
  })

  it("returns different hashes for different input", () => {
    const hash1 = contentHash("content a")
    const hash2 = contentHash("content b")

    expect(hash1).not.toBe(hash2)
  })
})
