import type { Logger } from "../../logger.js"
import type { VaultConfig } from "../config.js"
import { describeError } from "../../utils/describe-error.js"
import { createEmbedder, EMBEDDER_PIN, type Embedder } from "./embedder.js"
import { createReranker, RERANKER_PIN, type Reranker } from "./reranker.js"

type SearchModels = { embedder: Embedder | undefined; reranker: Reranker | undefined }

const MODEL_PINS = [EMBEDDER_PIN, RERANKER_PIN]

/** Points a pinned model's file URL, `https://huggingface.co/<model>/resolve/main/<file>`, at the
 *  model's pinned commit. */
const pinHubUrl = (url: string): string => {
  const pin = MODEL_PINS.find(({ model }) => url.includes(`/${model}/resolve/main/`))

  if (!pin) return url
  return url.replace("/resolve/main/", `/resolve/${pin.commit}/`)
}

/** True for the request that asks whether one of `models` has a tokenizer_config.json.
 *  - transformers.js sends it before it loads a tokenizer, and asks about the `main` branch even when
 *    the load names a commit.
 *  - Only this request has a `Range` header. The download of the same file has none. */
const isTokenizerConfigCheck = (
  request: { url: string; init: RequestInit | undefined },
  models: readonly string[],
): boolean => {
  const namesModelFile = models.some((model) => {
    return request.url.endsWith(`/${model}/resolve/main/tokenizer_config.json`)
  })
  return namesModelFile && new Headers(request.init?.headers).has("range")
}

/** Builds the search models the config turns on, after setting transformers.js to download models
 *  into `modelCacheDir`, the pinned ones from their commits. A built model downloads and loads on its
 *  first call, so a wrong model id shows in the log then, not here. Builds neither model when
 *  transformers.js fails to import. */
export const createSearchModels = async (
  params: Pick<
    VaultConfig,
    "embeddingEnabled" | "embedderSettings" | "rerankMode" | "rerankerSettings"
  > & {
    modelCacheDir: string
  },
  logger: Logger,
): Promise<SearchModels> => {
  const { embeddingEnabled, embedderSettings, rerankMode, rerankerSettings, modelCacheDir } = params

  // Search and memory recall never rerank without vectors, so the reranker is off when embeddings
  // are off. Return before importing transformers.js, because importing transformers.js loads the
  // ONNX runtime.
  if (!embeddingEnabled) return { embedder: undefined, reranker: undefined }

  // Set the cache folder and the fetch process-wide, because transformers.js ignores a per-call
  // cache_dir and revision when AutoTokenizer checks for tokenizer_config.json.
  try {
    const { env } = await import("@huggingface/transformers")
    env.cacheDir = modelCacheDir

    // Two kinds of model download from a commit:
    // - A default model downloads from its pinned commit. The loader asks for `main`, and `pinHubUrl`
    //   changes the URL, because installs already keep the default models' files under a path that
    //   names no commit.
    // - A model whose setting names a commit is loaded with that commit as its `revision`, so
    //   transformers.js keeps each commit's files in a folder of their own. The check for its
    //   tokenizer_config.json is answered here, or the model could not load offline. transformers.js
    //   then reads the file from the commit, so a missing file still fails.
    // The answer comes before the change of URL, because a default model's check matches both.
    const modelsWithCommit = [embedderSettings, rerankerSettings]
      .filter(({ commit }) => commit)
      .map(({ model }) => model)
    const libraryFetch = env.fetch
    env.fetch = async (input, init) => {
      const url = String(input)

      if (isTokenizerConfigCheck({ url, init }, modelsWithCommit)) return new Response()
      return libraryFetch(pinHubUrl(url), init)
    }
  } catch (error) {
    // Node caches the failed import, so models built now could never load. Return none, so
    // search stays keyword-only and the server keeps running.
    logger.error("search model runtime failed to load, falling back to keyword-only search", {
      error: describeError(error),
    })
    return { embedder: undefined, reranker: undefined }
  }

  return {
    embedder: createEmbedder(embedderSettings, logger),
    reranker: rerankMode === "blended" ? createReranker(rerankerSettings, logger) : undefined,
  }
}
