/** Lazy-loading embedding pipeline for local ONNX models.
 *
 * Factory-closure pattern: `createEmbedder(settings, logger)` returns the embed
 * API. The model is downloaded on first use. `createSearchModels` sets the cache
 * folder and the pinned commit for the whole process, so the load calls here pass
 * neither.
 * Bi-encoder for vector embeddings — see `reranker.ts` for the cross-encoder. */

import { createHash } from "node:crypto"
import type { Logger } from "../../logger.js"
import { describeError } from "../../utils/describe-error.js"

/** The Hugging Face commit the default model downloads from, so every install that keeps the
 *  default runs the same weights. Any other model downloads from its `main` branch.
 *  Changing the commit needs a migration that deletes the model files and vectors installs already
 *  have, because the server reuses both without checking the commit. */
export const EMBEDDER_PIN = {
  model: "Xenova/bge-small-en-v1.5",
  commit: "ea104dacec62c0de699686887e3f920caeb4f3e3",
}

/** The model the embedder runs and how it feeds it. */
export type EmbedderSettings = Readonly<{
  /** A Hugging Face id, `owner/name`. The model needs:
   *  - 8-bit ONNX weights (`onnx/model_quantized.onnx`)
   *  - mean pooling, the only kind done here; one made for another kind loads without an error
   *    and may match worse
   *  - room for MAX_INPUT_TOKENS tokens; one that takes fewer never sees the end of a full chunk */
  model: string
  /** The width of the model's vectors. The model's own config can't supply it, because a
   *  projection layer can change the width. */
  dimensions: number
  /** The words some models expect before a search query, such as `query:`. Empty adds nothing. */
  queryPrefix: string
  /** The words some models expect before a text to be found, such as `passage:`. */
  passagePrefix: string
}>

export const DEFAULT_EMBEDDER_SETTINGS: EmbedderSettings = {
  model: EMBEDDER_PIN.model,
  dimensions: 384,
  queryPrefix: "",
  passagePrefix: "",
}

/** The settings that decide a stored vector's values. Vectors made with different ones can't be
 *  compared. The query prefix is absent because no query's vector is stored. */
export type VectorSettings = Pick<EmbedderSettings, "model" | "dimensions" | "passagePrefix">

/** Every input is cut to this many tokens, the size chunker.ts makes chunks for. A model that
 *  accepts more would otherwise read a long unspaced text, such as a CSV, as one input of
 *  thousands of tokens, and memory use grows with the square of that count. */
const MAX_INPUT_TOKENS = 512

/** How long a query waits for a model that is still loading before its search answers by keyword.
 *  - A model already on disk loads within it: the default one takes about a second.
 *  - A first download can take minutes, and a client or gateway gives up on a search long before
 *    that (API Gateway after 30 seconds). */
const QUERY_MODEL_WAIT_MS = 5_000

/** SHA-256 content hash — used to skip re-embedding unchanged chunks. */
export const contentHash = (text: string): string => createHash("sha256").update(text).digest("hex")

const joinPrefix = (prefix: string, text: string): string => (prefix ? `${prefix} ${text}` : text)

export type Embedder = ReturnType<typeof createEmbedder>

export const createEmbedder = (settings: EmbedderSettings, logger: Logger) => {
  const { model, dimensions, queryPrefix, passagePrefix } = settings
  const vectorSettings: VectorSettings = { model, dimensions, passagePrefix }

  type TransformersModule = typeof import("@huggingface/transformers")
  type Tokenizer = Awaited<ReturnType<TransformersModule["AutoTokenizer"]["from_pretrained"]>>
  type LoadedModel = {
    tokenizer: Tokenizer
    runModel: Awaited<ReturnType<TransformersModule["AutoModel"]["from_pretrained"]>>
    meanPooling: TransformersModule["mean_pooling"]
  }

  // Kept apart from the rest of the model, so a retry after the weights failed to load doesn't
  // parse the tokenizer again. A multilingual one takes about 100 MB of heap to parse, and the
  // background pass retries for every note.
  let loadedTokenizer: Tokenizer | null = null
  // Set by the first call and kept once the model loads, so concurrent and later callers share
  // one load.
  let modelLoad: Promise<LoadedModel> | null = null
  // A wrong width fails every call the same way, so assertVectorWidth logs only the first.
  let widthMismatchLogged = false

  const getModel = async (): Promise<LoadedModel> => {
    if (modelLoad) return modelLoad

    modelLoad = (async () => {
      try {
        const startMs = performance.now()
        const {
          AutoModel,
          AutoTokenizer,
          mean_pooling: meanPooling,
        } = await import("@huggingface/transformers")
        const tokenizer = loadedTokenizer ?? (await AutoTokenizer.from_pretrained(model))
        loadedTokenizer = tokenizer
        const runModel = await AutoModel.from_pretrained(model, {
          dtype: "q8",
          // Pin ONNX to 1 thread for every model. Its own default (0 = all
          // cores) saturates the CPU on low-vCPU hosts, and bge-small is too
          // small for intra-op parallelism to offset thread dispatch overhead.
          session_options: { intraOpNumThreads: 1, interOpNumThreads: 1 },
        })
        const elapsedMs = Math.round(performance.now() - startMs)
        logger.info("embedding model loaded", { model, elapsedMs })
        return { tokenizer, runModel, meanPooling }
      } catch (error) {
        logger.warn("embedding model failed to load", {
          model,
          // createSearchModels redirects the default model's download from `main` to its commit,
          // but the library's error text can still name `main`.
          revision: model === EMBEDDER_PIN.model ? EMBEDDER_PIN.commit : "main",
          error: describeError(error),
        })
        // Allow retry on next call (e.g. transient network failure during download)
        modelLoad = null
        throw error
      }
    })()

    return modelLoad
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

  /** The model returns a Tensor whose `.data` is typed as `DataArray` (a union
   *  of typed arrays). Mean pooling always produces Float32Array — guard at
   *  runtime rather than using an `as` cast. */
  const toFloat32Array = (data: unknown): Float32Array => {
    if (data instanceof Float32Array) return data
    throw new Error(`expected Float32Array from embedding model, got ${describeReceivedType(data)}`)
  }

  /** Compares the whole output with the width, before anything slices it: slicing a wider model's
   *  output at `dimensions` would give vectors of the right length and the wrong values. Callers
   *  catch the error: a query returns its keyword results, and the embedding pass skips the text. */
  const assertVectorWidth = (vectorData: Float32Array, textCount: number): void => {
    const returnedDimensions = vectorData.length / textCount

    if (returnedDimensions === dimensions) return

    const message = `embedding model ${model} returns ${String(returnedDimensions)}-dimension vectors, but EMBEDDING_DIMENSIONS is ${String(dimensions)}`

    if (!widthMismatchLogged) {
      widthMismatchLogged = true
      logger.error("embedding width mismatch, falling back to keyword-only search", {
        error: message,
      })
    }
    throw new Error(message)
  }

  /** Runs the model once over the texts and returns their mean-pooled, L2-normalized vectors one
   *  after another in a single array.
   *  - Inference runs on the calling thread (onnxruntime-node, one intra-op thread), so a call
   *    holds the thread for one inference. The returned promise settles on a later event-loop turn,
   *    so pending I/O callbacks run between two calls.
   *  - The library's feature-extraction pipeline does the same steps, but takes no token limit. */
  const computeVectors = async (texts: readonly string[]): Promise<Float32Array> => {
    const { tokenizer, runModel, meanPooling } = await getModel()
    const modelInputs = tokenizer([...texts], {
      padding: true,
      truncation: true,
      max_length: MAX_INPUT_TOKENS,
    })
    const outputs = await runModel(modelInputs)
    // The choice the library's pipeline makes, since exported models name this output differently
    const tokenVectors = outputs.last_hidden_state ?? outputs.logits ?? outputs.token_embeddings
    const textVectors = meanPooling(tokenVectors, modelInputs.attention_mask).normalize(2, -1)
    const vectorData = toFloat32Array(textVectors.data)

    assertVectorWidth(vectorData, texts.length)
    return vectorData
  }

  /** Throws when the model is still loading after QUERY_MODEL_WAIT_MS. The load goes on, so a later
   *  query can use the model. */
  const waitForModelWithinLimit = async (): Promise<void> => {
    const { promise: deadlinePassed, reject: rejectAtDeadline } = Promise.withResolvers<never>()
    const deadline = setTimeout(() => {
      rejectAtDeadline(new Error(`embedding model ${model} is still loading`))
    }, QUERY_MODEL_WAIT_MS)

    try {
      await Promise.race([getModel(), deadlinePassed])
    } finally {
      clearTimeout(deadline)
    }
  }

  const embedQuery = async (query: string): Promise<Float32Array> => {
    await waitForModelWithinLimit()
    return computeVectors([joinPrefix(queryPrefix, query)])
  }

  /** A passage is any text a search can find: a note's or file's chunk, or a memory entry. */
  const embedPassage = (passage: string): Promise<Float32Array> => {
    return computeVectors([joinPrefix(passagePrefix, passage)])
  }

  /** Embeds several passages in one model call. Returns one vector per passage, in order. */
  const embedPassages = async (passages: readonly string[]): Promise<Float32Array[]> => {
    if (passages.length === 0) return []

    const vectorData = await computeVectors(
      passages.map((passage) => joinPrefix(passagePrefix, passage)),
    )
    return passages.map((_passage, index) => {
      return vectorData.slice(index * dimensions, (index + 1) * dimensions)
    })
  }

  return { embedQuery, embedPassage, embedPassages, vectorSettings }
}

/** A search query's embedding as the Buffer a sqlite-vec KNN statement binds, or null without an
 *  embedder or when embedding fails, which it logs; the caller then searches by keyword alone. */
export const embedQueryForKnn = async (
  embedder: Embedder | undefined,
  query: string,
  logger: Logger,
): Promise<Buffer | null> => {
  if (!embedder) return null
  try {
    const queryEmbedding = await embedder.embedQuery(query)
    return Buffer.from(queryEmbedding.buffer, queryEmbedding.byteOffset, queryEmbedding.byteLength)
  } catch (error) {
    logger.warn("query embedding failed", { error: describeError(error) })
    return null
  }
}
