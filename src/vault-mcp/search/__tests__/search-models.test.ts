import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { describe, it, expect, vi, beforeEach, onTestFinished } from "vitest"
import {
  CHILD_DEADLINE_MS,
  runScriptInChild,
} from "../../../__tests__/helpers/run-script-in-child.js"
import { logger } from "../../../logger.js"

const PINNED_EMBEDDER_URL =
  "https://huggingface.co/Xenova/bge-small-en-v1.5/resolve/ea104dacec62c0de699686887e3f920caeb4f3e3"
const PINNED_RERANKER_URL =
  "https://huggingface.co/Xenova/ms-marco-MiniLM-L-6-v2/resolve/a09144355adeed5f58c8ed011d209bf8ee5a1fec"

const LIBRARY_DEFAULT_CACHE_DIR = "/library-default-cache/"

type LibraryFetch = (input: string | URL, init?: RequestInit) => Promise<unknown>

// What the transformers.js mock saw: how many times the library was imported,
// and the cache folder and fetch it holds.
const transformersState: { imports: number; cacheDir: string; fetch: LibraryFetch } = {
  imports: 0,
  cacheDir: LIBRARY_DEFAULT_CACHE_DIR,
  fetch: vi.fn(),
}

const mockTransformers = () => {
  transformersState.imports += 1

  return {
    env: {
      get cacheDir(): string {
        return transformersState.cacheDir
      },
      set cacheDir(folder: string) {
        transformersState.cacheDir = folder
      },
      get fetch(): LibraryFetch {
        return transformersState.fetch
      },
      set fetch(replacement: LibraryFetch) {
        transformersState.fetch = replacement
      },
    },
  }
}

const EMBEDDER_API = { embedText: expect.any(Function), embedBatch: expect.any(Function) }
const RERANKER_API = { rerankPairs: expect.any(Function) }

describe("createSearchModels", () => {
  beforeEach(() => {
    vi.resetModules()
    transformersState.imports = 0
    transformersState.cacheDir = LIBRARY_DEFAULT_CACHE_DIR
    transformersState.fetch = vi.fn()
    // vi.resetModules keeps a mocked module's first result, so the mock is registered again
    // per test. Otherwise only the file's first test would count its library import.
    vi.doMock("@huggingface/transformers", mockTransformers)
  })

  const loadCreateSearchModels = async () => {
    const { createSearchModels } = await import("../search-models.js")
    return createSearchModels
  }

  it("points transformers.js's cache folder at the given folder before returning the models", async () => {
    const createSearchModels = await loadCreateSearchModels()

    const models = await createSearchModels(
      { embeddingEnabled: true, rerankMode: "blended", modelCacheDir: "/test-data/models" },
      logger,
    )

    expect(transformersState.cacheDir).toBe("/test-data/models")
    expect(transformersState.imports).toBe(1)
    expect(models).toEqual({ embedder: EMBEDDER_API, reranker: RERANKER_API })
  })

  it("builds no reranker when the rerank mode is none", async () => {
    const createSearchModels = await loadCreateSearchModels()

    const models = await createSearchModels(
      { embeddingEnabled: true, rerankMode: "none", modelCacheDir: "/test-data/models" },
      logger,
    )

    expect(models).toEqual({ embedder: EMBEDDER_API, reranker: undefined })
  })

  it("imports nothing and builds no models with embeddings off", async () => {
    const createSearchModels = await loadCreateSearchModels()

    const models = await createSearchModels(
      { embeddingEnabled: false, rerankMode: "blended", modelCacheDir: "/test-data/models" },
      logger,
    )

    expect(models).toEqual({ embedder: undefined, reranker: undefined })
    expect(transformersState.imports).toBe(0)
    expect(transformersState.cacheDir).toBe(LIBRARY_DEFAULT_CACHE_DIR)
  })

  it("logs a failed model runtime import and builds no models", async () => {
    // Importing the library fails the way it does when the ONNX runtime can't load.
    vi.doMock("@huggingface/transformers", () => {
      transformersState.imports += 1
      throw new Error("runtime unavailable")
    })
    const errorSpy = vi.spyOn(logger, "error").mockImplementation(() => undefined)
    onTestFinished(() => errorSpy.mockRestore())
    const createSearchModels = await loadCreateSearchModels()

    const models = await createSearchModels(
      { embeddingEnabled: true, rerankMode: "blended", modelCacheDir: "/test-data/models" },
      logger,
    )

    expect(transformersState.imports).toBe(1)
    expect(errorSpy).toHaveBeenCalledTimes(1)
    // Vitest wraps an error thrown by a mock factory in its own error, whose text it owns.
    expect(errorSpy).toHaveBeenCalledWith(
      "search model runtime failed to load, falling back to keyword-only search",
      {
        error: expect.stringMatching(
          /^\[Error\]: \[vitest\] There was an error when mocking a module\./,
        ),
      },
    )
    expect(models).toEqual({ embedder: undefined, reranker: undefined })
  })

  it("leaves a request for a model with no pin on the URL the library built", async () => {
    const createSearchModels = await loadCreateSearchModels()
    const libraryFetch = vi.fn()
    transformersState.fetch = libraryFetch

    await createSearchModels(
      { embeddingEnabled: true, rerankMode: "blended", modelCacheDir: "/test-data/models" },
      logger,
    )
    await transformersState.fetch(
      "https://huggingface.co/example/unpinned-model/resolve/main/config.json",
      { headers: { Range: "bytes=0-0" } },
    )

    expect(libraryFetch).toHaveBeenCalledTimes(1)
    expect(libraryFetch).toHaveBeenCalledWith(
      "https://huggingface.co/example/unpinned-model/resolve/main/config.json",
      { headers: { Range: "bytes=0-0" } },
    )
  })

  // Loads the real library, so an update that builds its URLs differently fails here. One test
  // covers both models, because the library remembers what it read for the life of the process.
  it("requests every file of both models at its pinned commit with the real library", async () => {
    vi.doUnmock("@huggingface/transformers")
    const modelCacheDir = await mkdtemp(join(tmpdir(), "search-models-"))
    onTestFinished(() => rm(modelCacheDir, { recursive: true, force: true }))
    const { env } = await import("@huggingface/transformers")
    const requestedUrls = new Set<string>()
    env.fetch = async (url) => {
      requestedUrls.add(String(url))
      // The library requests the tokenizer and the weights only after it has read the configs.
      if (String(url).endsWith("config.json")) return Response.json({ model_type: "bert" })
      return new Response(null, { status: 404 })
    }
    const createSearchModels = await loadCreateSearchModels()
    const { embedder, reranker } = await createSearchModels(
      { embeddingEnabled: true, rerankMode: "blended", modelCacheDir },
      logger,
    )

    // Both loads fail on the first 404, while the library is still requesting other files.
    await Promise.allSettled([
      embedder?.embedText("text"),
      reranker?.rerankPairs("query", ["document"]),
    ])

    await vi.waitFor(() => {
      expect([...requestedUrls].toSorted()).toEqual([
        `${PINNED_EMBEDDER_URL}/config.json`,
        `${PINNED_EMBEDDER_URL}/onnx/model_quantized.onnx`,
        `${PINNED_EMBEDDER_URL}/tokenizer.json`,
        `${PINNED_EMBEDDER_URL}/tokenizer_config.json`,
        `${PINNED_RERANKER_URL}/config.json`,
        `${PINNED_RERANKER_URL}/onnx/model_quantized.onnx`,
        `${PINNED_RERANKER_URL}/tokenizer.json`,
        `${PINNED_RERANKER_URL}/tokenizer_config.json`,
      ])
    })
  })

  // Everything but the weights is cached, so a load that fails on the weights has read the rest
  // from the cache. A child process runs it, because this file's other real-library test has
  // already filled the library's memory of both models.
  it(
    "reads a cached model without a request with the real library",
    async () => {
      const modelCacheDir = await mkdtemp(join(tmpdir(), "search-models-"))
      onTestFinished(() => rm(modelCacheDir, { recursive: true, force: true }))
      const cachedFiles = {
        "config.json": { model_type: "bert" },
        "tokenizer_config.json": { tokenizer_class: "BertTokenizer" },
        "tokenizer.json": {
          added_tokens: [],
          model: { type: "WordPiece", unk_token: "[UNK]", vocab: { "[UNK]": 0 } },
        },
      }
      for (const model of ["Xenova/bge-small-en-v1.5", "Xenova/ms-marco-MiniLM-L-6-v2"]) {
        await mkdir(join(modelCacheDir, model), { recursive: true })
        for (const [fileName, content] of Object.entries(cachedFiles)) {
          await writeFile(join(modelCacheDir, model, fileName), JSON.stringify(content))
        }
      }
      const searchModelsUrl = new URL("../search-models.ts", import.meta.url).href
      const loggerUrl = new URL("../../../logger.ts", import.meta.url).href

      const output = runScriptInChild(`
        import { env } from "@huggingface/transformers";
        import { createSearchModels } from ${JSON.stringify(searchModelsUrl)};
        import { logger } from ${JSON.stringify(loggerUrl)};
        env.fetch = async (url) => { throw new Error("no network for " + url) };
        const { embedder, reranker } = await createSearchModels(
          { embeddingEnabled: true, rerankMode: "blended", modelCacheDir: ${JSON.stringify(modelCacheDir)} },
          logger,
        );
        const loads = await Promise.allSettled([
          embedder.embedText("text"),
          reranker.rerankPairs("query", ["document"]),
        ]);
        process.stdout.write(JSON.stringify(loads.map((load) => load.reason?.message)));
      `)

      expect(JSON.parse(output)).toEqual([
        `no network for ${PINNED_EMBEDDER_URL}/onnx/model_quantized.onnx`,
        `no network for ${PINNED_RERANKER_URL}/onnx/model_quantized.onnx`,
      ])
    },
    CHILD_DEADLINE_MS + 5_000,
  )
})
