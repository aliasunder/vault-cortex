/** Loads a search model from Hugging Face once, and holds the limits that the embedding model and
 *  the reranker share.
 *
 *  `createEmbedder` and `createReranker` each create one loader. `createSearchModels`
 *  (search-models.ts) sets the download folder, and the Hugging Face commit of each default model,
 *  for the whole process, so the load calls in this file name no folder, and name a commit only when
 *  the operator's setting does. */

import type { DataType } from "@huggingface/transformers"
import type { Logger } from "../../logger.js"
import { describeError } from "../../utils/describe-error.js"

type TransformersModule = typeof import("@huggingface/transformers")

/** A search model as an operator's setting names it. */
export type ModelSource = Readonly<{
  /** A Hugging Face id, `owner/name`. */
  model: string
  /** The commit the setting names. Absent when the setting names no commit. */
  commit?: string | undefined
}>

export type LoadedModel = Readonly<{
  tokenizer: Awaited<ReturnType<TransformersModule["AutoTokenizer"]["from_pretrained"]>>
  runModel: Awaited<ReturnType<TransformersModule["AutoModel"]["from_pretrained"]>>
}>

/** The most tokens the embedding model or the reranker reads of one input.
 *  - chunker.ts sizes its chunks for this limit by counting words, so a chunk can still be longer
 *    than the limit.
 *  - Without the limit, a model that accepts longer inputs would read a long unspaced text, such as
 *    a CSV, as one input of thousands of tokens. Memory use grows with the square of an input's
 *    token count. */
export const MAX_INPUT_TOKENS = 512

/** How long a search waits for a model that is still loading. After this wait, the search goes on
 *  without the model.
 *  - A model already on disk loads in less time. The default embedding model and the default
 *    reranker take about a second each, and a 471 MB model took 3.3 seconds on 8 cores.
 *  - A first download can take minutes, but a client or a gateway gives up on a search much sooner
 *    (API Gateway after 30 seconds). */
const QUERY_MODEL_WAIT_MS = 5_000

export const createModelLoader = (
  params: ModelSource & {
    /** The first words of the loader's log messages and of the still-loading error. */
    modelRole: "embedding model" | "reranker model"
    /** The precision of the model's weights. Each precision is a separate file in the model's
     *  repository, and transformers.js downloads only the file for this precision. */
    dtype: DataType
    /** The default model for `modelRole` and the commit that model is pinned to. The loader uses
     *  this pin only to name the commit in its log lines. */
    defaultModelPin: Readonly<{ model: string; commit: string }>
    modelClass: "AutoModel" | "AutoModelForSequenceClassification"
  },
  logger: Logger,
) => {
  const { modelRole, model, commit, dtype, defaultModelPin, modelClass } = params

  // transformers.js keeps the files of each commit in a folder of their own, and the files of `main`
  // in the model's folder. So a new commit downloads its files, and the earlier ones stay.
  const requestedRevision = commit ?? "main"

  // createSearchModels redirects a default model's download from the `main` branch to the pinned
  // commit, but the error text from transformers.js can still name `main`.
  const revisionServedForMain = model === defaultModelPin.model ? defaultModelPin.commit : "main"
  const downloadedRevision = commit ?? revisionServedForMain

  // The tokenizer is kept apart from the weights, so a retry after the weights failed to load
  // doesn't parse the tokenizer again.
  // - Parsing a multilingual tokenizer takes about 100 MB of heap.
  // - After a failed load, the background pass that embeds every note tries the embedding model again
  //   for each note, and every search tries the reranker again.
  let loadedTokenizer: LoadedModel["tokenizer"] | null = null

  const loadModel = async (): Promise<LoadedModel> => {
    try {
      const startMs = performance.now()
      // A static import of transformers.js would load the ONNX runtime even when embeddings are off,
      // because config.ts imports model-loader.ts through embedder.ts and reranker.ts.
      const transformers = await import("@huggingface/transformers")
      const tokenizer =
        loadedTokenizer ??
        (await transformers.AutoTokenizer.from_pretrained(model, { revision: requestedRevision }))
      loadedTokenizer = tokenizer
      const runModel = await transformers[modelClass].from_pretrained(model, {
        revision: requestedRevision,
        dtype,
        // Pin the ONNX runtime to 1 thread for every model. The runtime's own
        // setting (0 = all cores) saturates the CPU on low-vCPU hosts, and the
        // default embedding model and reranker are too small for intra-op
        // parallelism to offset thread dispatch overhead.
        session_options: { intraOpNumThreads: 1, interOpNumThreads: 1 },
      })
      const elapsedMs = Math.round(performance.now() - startMs)
      logger.info(`${modelRole} loaded`, {
        model,
        revision: downloadedRevision,
        dtype,
        elapsedMs,
      })
      return { tokenizer, runModel }
    } catch (error) {
      logger.warn(`${modelRole} failed to load`, {
        model,
        dtype,
        revision: downloadedRevision,
        error: describeError(error),
      })
      throw error
    }
  }

  // The first call starts the load, and concurrent and later callers share that load.
  let modelLoad: Promise<LoadedModel> | null = null

  const getModel = async (): Promise<LoadedModel> => {
    if (modelLoad) return modelLoad

    modelLoad = loadModel()
    try {
      return await modelLoad
    } catch (error) {
      // The next call starts a new load, because a failure can be temporary, such as a network
      // error during the download.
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
