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

  // Without vectors, neither search nor memory recall reranks, so both models stay off. Return
  // before importing transformers.js, because that import loads the ONNX runtime.
  if (!embeddingEnabled) return { embedder: undefined, reranker: undefined }

  // Set the cache folder and the pinned commits process-wide, because transformers.js ignores a
  // per-call cache_dir and revision when AutoTokenizer checks for tokenizer_config.json.
  try {
    const { env } = await import("@huggingface/transformers")
    env.cacheDir = modelCacheDir

    // A pinned model's files come from its commit but are cached under a path with no commit,
    // because the library still asks for `main`:
    // - Its tokenizer_config.json check looks only at that path, so a cached model loads offline.
    // - A per-call revision would cache the file under the commit instead, and the check would
    //   ask the Hub on every load.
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
