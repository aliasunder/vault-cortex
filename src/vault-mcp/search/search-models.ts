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

/** True for the request transformers.js sends before it loads a tokenizer, to ask whether the model
 *  has a tokenizer_config.json. Only this request has a `Range` header. The download of the same file
 *  has none. */
const isTokenizerConfigCheck = (url: string, init: RequestInit | undefined): boolean => {
  return url.endsWith("/tokenizer_config.json") && new Headers(init?.headers).has("range")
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

  // Set the cache folder for the whole process, because transformers.js ignores a per-call cache_dir
  // when AutoTokenizer checks for tokenizer_config.json.
  try {
    const { env } = await import("@huggingface/transformers")
    env.cacheDir = modelCacheDir

    // Two kinds of model download from a commit:
    // - A default model whose setting names no commit downloads from its pinned commit. The loader
    //   asks for `main`, and `pinHubUrl` changes the URL, because installs already keep the default
    //   models' files under a path that names no commit.
    // - A model whose setting names a commit is loaded with that commit as its `revision`, so
    //   transformers.js keeps each commit's files in a folder of their own.
    const libraryFetch = env.fetch
    env.fetch = async (input, init) => {
      const url = String(input)

      // This check asks about the `main` branch even when the load names a commit, so a model at a
      // commit could not load offline. The empty 200 response says that the file exists.
      // transformers.js then reads the file itself, so a missing file still fails.
      if (isTokenizerConfigCheck(url, init)) return new Response()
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
