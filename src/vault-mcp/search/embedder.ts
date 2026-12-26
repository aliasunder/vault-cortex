/** Lazy-loading embedding pipeline for local ONNX models.
 *
 * Factory-closure pattern: `createEmbedder(settings, logger)` returns the embed
 * API. The embedding model is downloaded on first use, through `model-loader.ts`.
 * The embedding model is a bi-encoder. The cross-encoder is in `reranker.ts`. */

import { createHash } from "node:crypto"
import type { Logger } from "../../logger.js"
import { describeError } from "../../utils/describe-error.js"
import { getModelRevision, type ModelSource } from "./model-files.js"
import { createModelLoader, MAX_INPUT_TOKENS, type LoadedModel } from "./model-loader.js"

/** The default embedding model, and the Hugging Face commit the model's files download from.
 *  - search-models.ts applies the commit, so every install that keeps the default model runs the
 *    same weights. Any other model downloads from the commit its setting names, or from the `main`
 *    branch of that model's repository.
 *  - A change to the commit must come with startup code that deletes the model files and the vectors
 *    that installs already have, because the server checks existing files and vectors only against a
 *    commit the operator set. */
export const EMBEDDER_PIN = {
  model: "Xenova/bge-small-en-v1.5",
  commit: "ea104dacec62c0de699686887e3f920caeb4f3e3",
}

/** The model the embedder runs and how it feeds it. The model needs:
 *  - 8-bit ONNX weights (`onnx/model_quantized.onnx`)
 *  - mean pooling, the only kind done here; one made for another kind loads without an error
 *    and may match worse
 *  - room for MAX_INPUT_TOKENS tokens; one that takes fewer never sees the end of a full chunk */
export type EmbedderSettings = ModelSource &
  Readonly<{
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
export type VectorSettings = Pick<EmbedderSettings, "dimensions" | "passagePrefix"> &
  Readonly<{
    /** `owner/name`, or `owner/name@commit` when the operator set a commit, because two commits of
     *  one model can give different vectors. */
    model: string
  }>

/** SHA-256 content hash — used to skip re-embedding unchanged chunks. */
export const contentHash = (text: string): string => createHash("sha256").update(text).digest("hex")

const joinPrefix = (prefix: string, text: string): string => (prefix ? `${prefix} ${text}` : text)

export type Embedder = ReturnType<typeof createEmbedder>

export const createEmbedder = (settings: EmbedderSettings, logger: Logger) => {
  const { model, commit, dimensions, queryPrefix, passagePrefix } = settings
  const vectorSettings: VectorSettings = {
    model: commit ? `${model}@${commit}` : model,
    dimensions,
    passagePrefix,
  }

  const modelLoader = createModelLoader(
    {
      modelRole: "embedding model",
      model,
      dtype: "q8",
      revision: getModelRevision(settings, EMBEDDER_PIN),
      modelClass: "AutoModel",
    },
    logger,
  )
  // A wrong width fails every call the same way, so assertVectorWidth logs only the first.
  let widthMismatchLogged = false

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
  const computeVectors = async (
    { tokenizer, runModel }: LoadedModel,
    texts: readonly string[],
  ): Promise<Float32Array> => {
    // A static import of transformers.js would load the ONNX runtime even when embeddings are off,
    // because config.ts imports embedder.ts.
    const { mean_pooling: meanPooling } = await import("@huggingface/transformers")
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

  const embedQuery = async (query: string): Promise<Float32Array> => {
    const loadedModel = await modelLoader.getModelForQuery()
    return computeVectors(loadedModel, [joinPrefix(queryPrefix, query)])
  }

  /** A passage is any text a search can find: a note's or file's chunk, a memory entry, a
   *  task or a tag. */
  const embedPassage = async (passage: string): Promise<Float32Array> => {
    const loadedModel = await modelLoader.getModel()
    return computeVectors(loadedModel, [joinPrefix(passagePrefix, passage)])
  }

  /** Embeds several passages in one model call. Returns one vector per passage, in order. */
  const embedPassages = async (passages: readonly string[]): Promise<Float32Array[]> => {
    if (passages.length === 0) return []

    const loadedModel = await modelLoader.getModel()
    const vectorData = await computeVectors(
      loadedModel,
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
