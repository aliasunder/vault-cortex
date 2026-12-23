/** Loads a search model from Hugging Face once, and holds the limits both search models run under.
 *
 *  The embedder and the reranker each create one loader. `createSearchModels` sets the download
 *  folder and the pinned commits for the whole process, so the load calls here pass neither. */

import type { DataType } from "@huggingface/transformers"
import type { Logger } from "../../logger.js"
import { describeError } from "../../utils/describe-error.js"

type TransformersModule = typeof import("@huggingface/transformers")

export type LoadedModel = Readonly<{
  tokenizer: Awaited<ReturnType<TransformersModule["AutoTokenizer"]["from_pretrained"]>>
  runModel: Awaited<ReturnType<TransformersModule["AutoModel"]["from_pretrained"]>>
}>

/** Both models read at most this many tokens of an input. chunker.ts sizes its chunks for it by
 *  counting words. A model that accepts more would otherwise read a long unspaced text, such as a
 *  CSV, as one input of thousands of tokens, and memory use grows with the square of that count. */
export const MAX_INPUT_TOKENS = 512

/** How long a query waits for a model that is still loading before its search goes on without it.
 *  - A model already on disk loads within it: a default one takes about a second, and one of
 *    471 MB took 3.3 seconds on 8 cores.
 *  - A first download can take minutes, and a client or gateway gives up on a search long before
 *    that (API Gateway after 30 seconds). */
const QUERY_MODEL_WAIT_MS = 5_000

export const createModelLoader = (
  params: {
    /** Opens each log line and error about the model. */
    modelRole: "embedding model" | "reranker model"
    /** A Hugging Face id, `owner/name`. */
    model: string
    /** The precision of the weights, which names the file the library downloads. */
    dtype: DataType
    /** The default model for this role and its pinned commit, which only the failed-to-load line
     *  names here. createSearchModels applies the commit to the download. */
    defaultModelPin: Readonly<{ model: string; commit: string }>
    modelClass: "AutoModel" | "AutoModelForSequenceClassification"
  },
  logger: Logger,
) => {
  const { modelRole, model, dtype, defaultModelPin, modelClass } = params

  // Kept apart from the weights, so a retry after the weights failed to load doesn't parse the
  // tokenizer again. A multilingual one takes about 100 MB of heap to parse, the background
  // embedding pass retries for every note, and each search retries the reranker.
  let loadedTokenizer: LoadedModel["tokenizer"] | null = null

  const loadModel = async (): Promise<LoadedModel> => {
    try {
      const startMs = performance.now()
      // Imported here because config.ts imports this module through embedder.ts and reranker.ts,
      // and a static import would load the ONNX runtime with embeddings off.
      const transformers = await import("@huggingface/transformers")
      const tokenizer = loadedTokenizer ?? (await transformers.AutoTokenizer.from_pretrained(model))
      loadedTokenizer = tokenizer
      const runModel = await transformers[modelClass].from_pretrained(model, {
        dtype,
        // Pin ONNX to 1 thread for every model. Its own default (0 = all
        // cores) saturates the CPU on low-vCPU hosts, and the default models are
        // too small for intra-op parallelism to offset thread dispatch overhead.
        session_options: { intraOpNumThreads: 1, interOpNumThreads: 1 },
      })
      const elapsedMs = Math.round(performance.now() - startMs)
      logger.info(`${modelRole} loaded`, { model, dtype, elapsedMs })
      return { tokenizer, runModel }
    } catch (error) {
      logger.warn(`${modelRole} failed to load`, {
        model,
        dtype,
        // createSearchModels redirects a default model's download from `main` to its commit,
        // but the library's error text can still name `main`.
        revision: model === defaultModelPin.model ? defaultModelPin.commit : "main",
        error: describeError(error),
      })
      throw error
    }
  }

  // Set by the first call and kept once the model loads, so concurrent and later callers share
  // one load.
  let modelLoad: Promise<LoadedModel> | null = null

  const getModel = async (): Promise<LoadedModel> => {
    if (modelLoad) return modelLoad

    modelLoad = loadModel()
    try {
      return await modelLoad
    } catch (error) {
      // Allow retry on next call (e.g. transient network failure during download)
      modelLoad = null
      throw error
    }
  }

  /** Throws when the model is still loading after QUERY_MODEL_WAIT_MS. The load goes on, so a later
   *  query can use the model. */
  const getModelForQuery = async (): Promise<LoadedModel> => {
    const { promise: deadlinePassed, reject: rejectAtDeadline } = Promise.withResolvers<never>()
    const deadline = setTimeout(() => {
      rejectAtDeadline(new Error(`${modelRole} ${model} is still loading`))
    }, QUERY_MODEL_WAIT_MS)

    try {
      return await Promise.race([getModel(), deadlinePassed])
    } finally {
      clearTimeout(deadline)
    }
  }

  return { getModel, getModelForQuery }
}
