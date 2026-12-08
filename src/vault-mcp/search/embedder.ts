/** Lazy-loading embedding pipeline for local ONNX models.
 *
 * Factory-closure pattern: `createEmbedder(logger)` returns the embed API. The
 * model is downloaded on first use, from EMBEDDER_PIN's commit and into the
 * cache folder, both of which `createSearchModels` sets for the whole process.
 * Bi-encoder for vector embeddings — see `reranker.ts` for the cross-encoder. */

import { createHash } from "node:crypto"
import type { Logger } from "../../logger.js"
import { describeError } from "../../utils/describe-error.js"

const MODEL_NAME = "Xenova/bge-small-en-v1.5"

/** The Hugging Face commit the model downloads from, so every install runs the same weights.
 *  Changing it needs a migration that deletes the model files and vectors installs already have,
 *  because the server reuses both without checking the commit. */
export const EMBEDDER_PIN = {
  model: MODEL_NAME,
  commit: "ea104dacec62c0de699686887e3f920caeb4f3e3",
}

/** MODEL_NAME's vector width; search-index.ts's vec0 tables declare it as `float[384]`. */
export const EMBEDDING_DIMENSIONS = 384

/** SHA-256 content hash — used to skip re-embedding unchanged chunks. */
export const contentHash = (text: string): string => createHash("sha256").update(text).digest("hex")

export type Embedder = ReturnType<typeof createEmbedder>

export const createEmbedder = (logger: Logger) => {
  type TransformersPipeline = Awaited<
    ReturnType<typeof import("@huggingface/transformers").pipeline<"feature-extraction">>
  >

  let pipelineInstance: TransformersPipeline | null = null
  // Guards against concurrent callers both triggering a model download —
  // the second caller awaits the first's promise instead of loading again.
  let pipelineLoading: Promise<TransformersPipeline> | null = null

  const getPipeline = async (): Promise<TransformersPipeline> => {
    if (pipelineInstance) return pipelineInstance
    if (pipelineLoading) return pipelineLoading

    pipelineLoading = (async () => {
      try {
        const startMs = performance.now()
        const { pipeline } = await import("@huggingface/transformers")
        const instance = await pipeline("feature-extraction", MODEL_NAME, {
          dtype: "q8",
          // Pin ONNX to 1 thread — bge-small-en-v1.5 Q8 is too small for
          // intra-op parallelism to offset thread dispatch overhead, and the
          // default (0 = all cores) saturates the CPU on low-vCPU hosts.
          session_options: { intraOpNumThreads: 1, interOpNumThreads: 1 },
        })
        const elapsedMs = Math.round(performance.now() - startMs)
        logger.info("embedding model loaded", { model: MODEL_NAME, elapsedMs })
        pipelineInstance = instance
        return instance
      } catch (error) {
        logger.warn("embedding model failed to load", {
          model: MODEL_NAME,
          // createSearchModels redirects the download from `main` to this commit, but the
          // library's error text can still name `main`.
          commit: EMBEDDER_PIN.commit,
          error: describeError(error),
        })
        // Allow retry on next call (e.g. transient network failure during download)
        pipelineLoading = null
        throw error
      }
    })()

    return pipelineLoading
  }

  /** Names a value's class, or its type when it has no class to name. */
  const describeReceivedType = (data: unknown): string => {
    // typeof reports null as "object"
    if (data === null) return "null"
    // An object can set its own `constructor` key to a non-function; reading `.name`
    // off a null one throws a TypeError that hides the embedding error
    if (data instanceof Object && typeof data.constructor === "function") {
      // An unnamed class's name is "", which would end the message at "got "
      return data.constructor.name || typeof data
    }
    return typeof data
  }

  /** The transformers pipeline returns a Tensor whose `.data` is typed as
   *  `DataArray` (a union of typed arrays). Feature-extraction with mean
   *  pooling always produces Float32Array — guard at runtime rather than
   *  using an `as` cast. */
  const toFloat32Array = (data: unknown): Float32Array => {
    if (data instanceof Float32Array) return data
    throw new Error(
      `expected Float32Array from embedding pipeline, got ${describeReceivedType(data)}`,
    )
  }

  /** Embed a single text. Returns a 384-dim Float32Array (mean-pooled, L2-normalized).
   *  Inference runs on the calling thread (onnxruntime-node, one intra-op thread), and
   *  the returned promise settles on a later event-loop turn, so a call holds the
   *  thread for one inference and pending I/O callbacks run between two calls. */
  const embedOneText = async (text: string): Promise<Float32Array> => {
    const pipe = await getPipeline()
    const output = await pipe(text, { pooling: "mean", normalize: true })
    return toFloat32Array(output.data)
  }

  /** Embed multiple passages in a single pipeline call. Returns one Float32Array per input. */
  const embedPassages = async (texts: readonly string[]): Promise<Float32Array[]> => {
    if (texts.length === 0) return []
    const pipe = await getPipeline()
    const output = await pipe([...texts], { pooling: "mean", normalize: true })
    const data = toFloat32Array(output.data)

    // The pipeline returns all embeddings concatenated in a single flat array
    // (e.g. 3 inputs × 384 dims = 1152 floats). Slice out each input's embedding.
    return texts.map((_text, index) => {
      return data.slice(index * EMBEDDING_DIMENSIONS, (index + 1) * EMBEDDING_DIMENSIONS)
    })
  }

  return { embedQuery: embedOneText, embedPassage: embedOneText, embedPassages }
}
