import { mkdir, mkdtemp, readdir, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { describe, it, expect, vi, beforeEach, onTestFinished } from "vitest"
import {
  CHILD_DEADLINE_MS,
  runScriptInChild,
} from "../../../__tests__/helpers/run-script-in-child.js"
import { logger } from "../../../logger.js"
import { DEFAULT_EMBEDDER_SETTINGS } from "../embedder.js"
import { DEFAULT_RERANKER_SETTINGS } from "../reranker.js"

const CONFIGURED_EMBEDDER_SETTINGS = {
  model: "example/unpinned-model",
  dimensions: 256,
  queryPrefix: "query:",
  passagePrefix: "passage:",
}

const CONFIGURED_RERANKER_SETTINGS = { model: "example/unpinned-reranker", dtype: "int8" } as const

const COMMIT = "1111111111111111111111111111111111111111"

const PINNED_EMBEDDER_URL =
  "https://huggingface.co/Xenova/bge-small-en-v1.5/resolve/ea104dacec62c0de699686887e3f920caeb4f3e3"
const PINNED_RERANKER_URL =
  "https://huggingface.co/Xenova/ms-marco-MiniLM-L-6-v2/resolve/a09144355adeed5f58c8ed011d209bf8ee5a1fec"

// The smallest tokenizer file the library can load. The embedder loads the tokenizer before the
// weights, so without one it never requests the weights.
const TOKENIZER_JSON = JSON.stringify({
  added_tokens: [],
  normalizer: null,
  pre_tokenizer: null,
  post_processor: null,
  decoder: null,
  model: { type: "WordPiece", unk_token: "[UNK]", vocab: { "[UNK]": 0 } },
})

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

const EMBEDDER_API = {
  embedQuery: expect.any(Function),
  embedPassage: expect.any(Function),
  embedPassages: expect.any(Function),
  vectorSettings: { model: "Xenova/bge-small-en-v1.5", dimensions: 384, passagePrefix: "" },
}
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
      {
        embeddingEnabled: true,
        embedderSettings: DEFAULT_EMBEDDER_SETTINGS,
        rerankMode: "blended",
        rerankerSettings: DEFAULT_RERANKER_SETTINGS,
        modelCacheDir: "/test-data/models",
      },
      logger,
    )

    expect(transformersState.cacheDir).toBe("/test-data/models")
    expect(transformersState.imports).toBe(1)
    expect(models).toEqual({ embedder: EMBEDDER_API, reranker: RERANKER_API })
  })

  it("builds no reranker when the rerank mode is none", async () => {
    const createSearchModels = await loadCreateSearchModels()

    const models = await createSearchModels(
      {
        embeddingEnabled: true,
        embedderSettings: DEFAULT_EMBEDDER_SETTINGS,
        rerankMode: "none",
        rerankerSettings: DEFAULT_RERANKER_SETTINGS,
        modelCacheDir: "/test-data/models",
      },
      logger,
    )

    expect(models).toEqual({ embedder: EMBEDDER_API, reranker: undefined })
  })

  it("builds the embedder from the configured settings", async () => {
    const createSearchModels = await loadCreateSearchModels()

    const { embedder } = await createSearchModels(
      {
        embeddingEnabled: true,
        embedderSettings: CONFIGURED_EMBEDDER_SETTINGS,
        rerankMode: "none",
        rerankerSettings: DEFAULT_RERANKER_SETTINGS,
        modelCacheDir: "/test-data/models",
      },
      logger,
    )

    expect(embedder?.vectorSettings).toEqual({
      model: "example/unpinned-model",
      dimensions: 256,
      passagePrefix: "passage:",
    })
  })

  it("imports nothing and builds no models with embeddings off", async () => {
    const createSearchModels = await loadCreateSearchModels()

    const models = await createSearchModels(
      {
        embeddingEnabled: false,
        embedderSettings: DEFAULT_EMBEDDER_SETTINGS,
        rerankMode: "blended",
        rerankerSettings: DEFAULT_RERANKER_SETTINGS,
        modelCacheDir: "/test-data/models",
      },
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
      {
        embeddingEnabled: true,
        embedderSettings: DEFAULT_EMBEDDER_SETTINGS,
        rerankMode: "blended",
        rerankerSettings: DEFAULT_RERANKER_SETTINGS,
        modelCacheDir: "/test-data/models",
      },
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

  it("leaves a request for a model that neither setting names on the URL the library built", async () => {
    const createSearchModels = await loadCreateSearchModels()
    const libraryFetch = vi.fn()
    transformersState.fetch = libraryFetch

    await createSearchModels(
      {
        embeddingEnabled: true,
        embedderSettings: DEFAULT_EMBEDDER_SETTINGS,
        rerankMode: "blended",
        rerankerSettings: DEFAULT_RERANKER_SETTINGS,
        modelCacheDir: "/test-data/models",
      },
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

  it("keeps the reranker's files when the rerank mode is none, whatever its commit", async () => {
    const createSearchModels = await loadCreateSearchModels()
    const modelCacheDir = await mkdtemp(join(tmpdir(), "search-models-"))
    onTestFinished(() => rm(modelCacheDir, { recursive: true, force: true }))
    for (const model of ["example/unpinned-model", "example/unpinned-reranker"]) {
      await mkdir(join(modelCacheDir, model), { recursive: true })
      await writeFile(join(modelCacheDir, model, "config.json"), "{}")
    }

    await createSearchModels(
      {
        embeddingEnabled: true,
        embedderSettings: { ...CONFIGURED_EMBEDDER_SETTINGS, commit: COMMIT },
        rerankMode: "none",
        rerankerSettings: { ...CONFIGURED_RERANKER_SETTINGS, commit: COMMIT },
        modelCacheDir,
      },
      logger,
    )

    // The embedder's folder is gone, which shows that the new commit was compared.
    expect(await readdir(join(modelCacheDir, "example"), { recursive: true })).toEqual([
      "unpinned-reranker",
      join("unpinned-reranker", "config.json"),
    ])
  })

  it.each([
    {
      label: "the embedder",
      failedModel: "example/unpinned-model",
      embedderSettings: { ...CONFIGURED_EMBEDDER_SETTINGS, commit: COMMIT },
      rerankerSettings: DEFAULT_RERANKER_SETTINGS,
      builtModels: { embedder: undefined, reranker: RERANKER_API },
    },
    {
      label: "the reranker",
      failedModel: "example/unpinned-reranker",
      embedderSettings: DEFAULT_EMBEDDER_SETTINGS,
      rerankerSettings: { ...CONFIGURED_RERANKER_SETTINGS, commit: COMMIT },
      builtModels: { embedder: EMBEDDER_API, reranker: undefined },
    },
  ])("leaves out only $label when its files can't be matched to its commit", async (testCase) => {
    const { failedModel, embedderSettings, rerankerSettings, builtModels } = testCase
    const createSearchModels = await loadCreateSearchModels()
    const modelCacheDir = await mkdtemp(join(tmpdir(), "search-models-"))
    onTestFinished(() => rm(modelCacheDir, { recursive: true, force: true }))
    // A file in place of the folder for the records of `example/` models, so none can be written.
    await mkdir(join(modelCacheDir, ".commits"))
    await writeFile(join(modelCacheDir, ".commits", "example"), "")
    const errorSpy = vi.spyOn(logger, "error").mockImplementation(() => undefined)
    onTestFinished(() => errorSpy.mockRestore())

    const models = await createSearchModels(
      {
        embeddingEnabled: true,
        embedderSettings,
        rerankMode: "blended",
        rerankerSettings,
        modelCacheDir,
      },
      logger,
    )

    expect(models).toEqual(builtModels)
    expect(errorSpy).toHaveBeenCalledExactlyOnceWith(
      "search model is off, because its files could not be matched to the configured commit",
      {
        model: failedModel,
        commit: COMMIT,
        // Node words the error, and the message holds the temporary folder's path.
        error: expect.stringMatching(/^\[Error\]: EEXIST: file already exists, mkdir /),
      },
    )
  })

  // Loads the real library, so an update that builds its URLs differently fails here. One test
  // covers every model, because the library remembers what it read for the life of the process.
  it("requests each model's files at its built-in commit, at main, or at the operator's commit with the real library", async () => {
    vi.doUnmock("@huggingface/transformers")
    const modelCacheDir = await mkdtemp(join(tmpdir(), "search-models-"))
    onTestFinished(() => rm(modelCacheDir, { recursive: true, force: true }))
    const { env } = await import("@huggingface/transformers")
    const requestedUrls = new Set<string>()
    env.fetch = async (url) => {
      requestedUrls.add(String(url))
      // The library requests the tokenizer and the weights only after it has read the configs.
      if (String(url).endsWith("config.json")) return Response.json({ model_type: "bert" })
      if (String(url).endsWith("tokenizer.json")) return new Response(TOKENIZER_JSON)
      return new Response(null, { status: 404 })
    }
    const createSearchModels = await loadCreateSearchModels()
    const pinnedModels = await createSearchModels(
      {
        embeddingEnabled: true,
        embedderSettings: DEFAULT_EMBEDDER_SETTINGS,
        rerankMode: "blended",
        // The default reranker keeps its pinned commit in any precision.
        rerankerSettings: { ...DEFAULT_RERANKER_SETTINGS, dtype: "fp32" },
        modelCacheDir,
      },
      logger,
    )
    const configuredModels = await createSearchModels(
      {
        embeddingEnabled: true,
        embedderSettings: CONFIGURED_EMBEDDER_SETTINGS,
        rerankMode: "blended",
        rerankerSettings: CONFIGURED_RERANKER_SETTINGS,
        modelCacheDir,
      },
      logger,
    )
    const committedModels = await createSearchModels(
      {
        embeddingEnabled: true,
        embedderSettings: {
          ...CONFIGURED_EMBEDDER_SETTINGS,
          model: "example/committed-model",
          commit: COMMIT,
        },
        rerankMode: "blended",
        rerankerSettings: {
          ...CONFIGURED_RERANKER_SETTINGS,
          model: "example/committed-reranker",
          commit: COMMIT,
        },
        modelCacheDir,
      },
      logger,
    )

    // Each load fails on the first 404, while the library is still requesting other files.
    await Promise.allSettled([
      pinnedModels.embedder?.embedQuery("text"),
      pinnedModels.reranker?.rerankPairs("query", ["document"]),
      configuredModels.embedder?.embedQuery("text"),
      configuredModels.reranker?.rerankPairs("query", ["document"]),
      committedModels.embedder?.embedQuery("text"),
      committedModels.reranker?.rerankPairs("query", ["document"]),
    ])

    await vi.waitFor(() => {
      expect([...requestedUrls].toSorted()).toEqual([
        `${PINNED_EMBEDDER_URL}/config.json`,
        `${PINNED_EMBEDDER_URL}/onnx/model_quantized.onnx`,
        `${PINNED_EMBEDDER_URL}/tokenizer.json`,
        `${PINNED_EMBEDDER_URL}/tokenizer_config.json`,
        `${PINNED_RERANKER_URL}/config.json`,
        `${PINNED_RERANKER_URL}/onnx/model.onnx`,
        `${PINNED_RERANKER_URL}/tokenizer.json`,
        `${PINNED_RERANKER_URL}/tokenizer_config.json`,
        `https://huggingface.co/example/committed-model/resolve/${COMMIT}/config.json`,
        `https://huggingface.co/example/committed-model/resolve/${COMMIT}/onnx/model_quantized.onnx`,
        `https://huggingface.co/example/committed-model/resolve/${COMMIT}/tokenizer.json`,
        `https://huggingface.co/example/committed-model/resolve/${COMMIT}/tokenizer_config.json`,
        `https://huggingface.co/example/committed-reranker/resolve/${COMMIT}/config.json`,
        `https://huggingface.co/example/committed-reranker/resolve/${COMMIT}/onnx/model_int8.onnx`,
        `https://huggingface.co/example/committed-reranker/resolve/${COMMIT}/tokenizer.json`,
        `https://huggingface.co/example/committed-reranker/resolve/${COMMIT}/tokenizer_config.json`,
        "https://huggingface.co/example/unpinned-model/resolve/main/config.json",
        "https://huggingface.co/example/unpinned-model/resolve/main/onnx/model_quantized.onnx",
        "https://huggingface.co/example/unpinned-model/resolve/main/tokenizer.json",
        "https://huggingface.co/example/unpinned-model/resolve/main/tokenizer_config.json",
        "https://huggingface.co/example/unpinned-reranker/resolve/main/config.json",
        "https://huggingface.co/example/unpinned-reranker/resolve/main/onnx/model_int8.onnx",
        "https://huggingface.co/example/unpinned-reranker/resolve/main/tokenizer.json",
        "https://huggingface.co/example/unpinned-reranker/resolve/main/tokenizer_config.json",
      ])
    })
  })

  /** Fills a model cache with every file of both default models except the weights, sets `commit` for
   *  both, then loads them in a child process with no network and returns the URLs the library
   *  requested.
   *  - A child process runs it, because this file's other real-library test has already filled the
   *    library's memory of both models.
   *  - The child prints its requests as it exits, because a load can fail while the library is still
   *    requesting other files. */
  const listRequestsWithCachedFiles = async (commit?: string): Promise<string[]> => {
    const modelCacheDir = await mkdtemp(join(tmpdir(), "search-models-"))
    onTestFinished(() => rm(modelCacheDir, { recursive: true, force: true }))
    for (const model of ["Xenova/bge-small-en-v1.5", "Xenova/ms-marco-MiniLM-L-6-v2"]) {
      await mkdir(join(modelCacheDir, model), { recursive: true })
      for (const fileName of ["config.json", "tokenizer_config.json"]) {
        await writeFile(join(modelCacheDir, model, fileName), '{"model_type":"bert"}')
      }
      await writeFile(join(modelCacheDir, model, "tokenizer.json"), TOKENIZER_JSON)
    }
    const searchModelsUrl = new URL("../search-models.ts", import.meta.url).href
    const loggerUrl = new URL("../../../logger.ts", import.meta.url).href

    const output = runScriptInChild(`
      import { env } from "@huggingface/transformers";
      import { createSearchModels } from ${JSON.stringify(searchModelsUrl)};
      import { logger } from ${JSON.stringify(loggerUrl)};
      const requestedUrls = [];
      env.fetch = async (url) => {
        requestedUrls.push(String(url));
        throw new Error("no network");
      };
      process.on("exit", () => process.stdout.write(JSON.stringify(requestedUrls.toSorted())));
      const { embedder, reranker } = await createSearchModels(
        {
          embeddingEnabled: true,
          embedderSettings: ${JSON.stringify({ ...DEFAULT_EMBEDDER_SETTINGS, commit })},
          rerankMode: "blended",
          rerankerSettings: ${JSON.stringify({ ...DEFAULT_RERANKER_SETTINGS, commit })},
          modelCacheDir: ${JSON.stringify(modelCacheDir)},
        },
        logger,
      );
      await Promise.allSettled([
        embedder.embedQuery("text"),
        reranker.rerankPairs("query", ["document"]),
      ]);
    `)
    return JSON.parse(output)
  }

  it(
    "requests only the weights when the other files are cached with the real library",
    async () => {
      expect(await listRequestsWithCachedFiles()).toEqual([
        `${PINNED_EMBEDDER_URL}/onnx/model_quantized.onnx`,
        `${PINNED_RERANKER_URL}/onnx/model_quantized.onnx`,
      ])
    },
    CHILD_DEADLINE_MS + 5_000,
  )

  it(
    "requests cached files again once the operator sets a commit with the real library",
    async () => {
      // The library stops at the first file it can't download, and it needs this file first.
      expect(await listRequestsWithCachedFiles(COMMIT)).toEqual([
        `https://huggingface.co/Xenova/bge-small-en-v1.5/resolve/${COMMIT}/tokenizer_config.json`,
        `https://huggingface.co/Xenova/ms-marco-MiniLM-L-6-v2/resolve/${COMMIT}/tokenizer_config.json`,
      ])
    },
    CHILD_DEADLINE_MS + 5_000,
  )
})
