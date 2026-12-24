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

  // Set the cache folder and the pinned commits process-wide, because transformers.js ignores a
  // per-call cache_dir and revision when AutoTokenizer checks for tokenizer_config.json.
  try {
    const { env } = await import("@huggingface/transformers")
    env.cacheDir = modelCacheDir

    // A pinned model's files download from the pinned commit, but transformers.js still asks for the
    // `main` branch, so transformers.js caches the files under a path that names no commit.
    // - transformers.js looks for a cached tokenizer_config.json only at the path that names no
    //   commit, so a cached model loads offline.
    // - Passing the commit as a per-call `revision` would cache the files under a path that names
    //   the commit. transformers.js would then ask Hugging Face for tokenizer_config.json on every
    //   load.
    const libraryFetch = env.fetch
    env.fetch = (input, init) => libraryFetch(pinHubUrl(String(input)), init)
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
