// ── Cross-encoder reranker + position-aware score blending ─────

import type { DataType } from "@huggingface/transformers"
import type { Logger } from "../../logger.js"
import { createModelLoader, MAX_INPUT_TOKENS } from "./model-loader.js"

/** The default reranker and the Hugging Face commit its files download from.
 *  - search-models.ts applies the commit, so every install that keeps the default model runs the
 *    same weights. Any other model downloads from the `main` branch of that model's repository.
 *  - Changing the commit needs a migration that deletes the model files that installs already have,
 *    because the server reuses existing files without checking the commit. */
export const RERANKER_PIN = {
  model: "Xenova/ms-marco-MiniLM-L-6-v2",
  commit: "a09144355adeed5f58c8ed011d209bf8ee5a1fec",
}

/** The names transformers.js gives to the precisions a model's weights can have. Each precision is a
 *  separate file in the model's repository.
 *  - A repository may hold files for only some precisions. When the file for the chosen precision is
 *    missing, the load fails.
 *  - `auto` is left out because the repository's config decides which file `auto` picks.
 *  - The 1-bit and 2-bit names are left out because no reranker published for transformers.js has a
 *    1-bit or 2-bit file.
 *  - transformers.js runs an unknown name as `fp32` without a message, so config.ts refuses every
 *    name that is not in this list. */
export const RERANKER_DTYPES = [
  "fp32",
  "fp16",
  "q8",
  "int8",
  "uint8",
  "q4",
  "bnb4",
  "q4f16",
] as const satisfies readonly DataType[]

/** The model the reranker runs, and the precision of the model's weights. */
export type RerankerSettings = Readonly<{
  /** A Hugging Face id, `owner/name`, of a cross-encoder that gives one relevance score for a query
   *  and a text. Memory recall drops an entry that scores below a floor (memory-recall.ts) tuned to
   *  the default model's scores, so another model can change which entries a recall returns. */
  model: string
  /** The precision of the model's ONNX weights. */
  dtype: (typeof RERANKER_DTYPES)[number]
}>

export const DEFAULT_RERANKER_SETTINGS: RerankerSettings = {
  model: RERANKER_PIN.model,
  // INT8 quantization — a quarter of the full-precision model file (~23MB
  // vs ~91MB), with negligible quality loss for cross-encoders
  // (full-attention pair scoring is robust to reduced precision).
  dtype: "q8",
}

// ── Factory ───────────────────────────────────────────────────

export type Reranker = ReturnType<typeof createReranker>

/** Lazy-loading cross-encoder reranker for query-document relevance scoring.
 *
 *  Factory-closure pattern: `createReranker(settings, logger)` returns the rerank
 *  API. The model is downloaded on first use, through model-loader.ts.
 *  Uses `AutoModelForSequenceClassification` + `AutoTokenizer` (not the
 *  `pipeline()` API) because text-classification pipelines do not support
 *  the `text_pair` tokenizer input needed for cross-encoder scoring. */
export const createReranker = (settings: RerankerSettings, logger: Logger) => {
  const { model, dtype } = settings

  const modelLoader = createModelLoader(
    {
      modelRole: "reranker model",
      model,
      dtype,
      defaultModelPin: RERANKER_PIN,
      modelClass: "AutoModelForSequenceClassification",
    },
    logger,
  )

  /** Score (query, document) pairs for relevance. Returns one raw logit
   *  score per document — higher means more relevant. Scores are
   *  unnormalized (typically in the range -10 to +10 for ms-marco models).
   *  Throws when the model fails to load, is still loading after QUERY_MODEL_WAIT_MS
   *  (model-loader.ts), or returns anything but one score for a pair. The callers log the error and
   *  return results that are not reranked. */
  const rerankPairs = async (query: string, documents: readonly string[]): Promise<number[]> => {
    if (documents.length === 0) return []

    const { tokenizer, runModel } = await modelLoader.getModelForQuery()

    // Score each (query, document) pair sequentially — the ONNX runtime
    // runs on a single thread, so parallelizing wouldn't help.
    const scores: number[] = []
    for (const document of documents) {
      const inputs = tokenizer(query, {
        // text_pair encodes both texts as a single [CLS] query [SEP] document [SEP]
        // sequence so the model can attend across both simultaneously.
        text_pair: document,
        padding: true,
        // A query and a document together can exceed MAX_INPUT_TOKENS, because a chunk
        // holds up to 450 words and each word is at least one token. Truncation cuts the
        // combined input to the limit, and the model scores only the part that is left.
        truncation: true,
        max_length: MAX_INPUT_TOKENS,
      })
      const output = await runModel(inputs)
      // A cross-encoder's logits are a Tensor [1, 1], the one relevance score for the pair.
      // A model of the wrong kind also loads without an error, so the first scored pair is
      // where the mistake shows:
      // - A classifier with several labels returns one score per label, and the first of
      //   those scores does not measure relevance.
      // - An embedding model returns no logits.
      const pairScores: ArrayLike<unknown> = output.logits?.data ?? []

      if (pairScores.length !== 1) {
        throw new Error(
          `reranker model ${model} must return one score for each text, but returned ${String(pairScores.length)}`,
        )
      }
      scores.push(Number(pairScores[0]))
    }

    return scores
  }

  return { rerankPairs }
}

// ── Pure scoring functions ────────────────────────────────────

/** Logistic sigmoid — maps a raw cross-encoder logit to (0, 1). ms-marco
 *  models were trained with a binary relevance objective, so sigmoid(logit)
 *  reads as a calibrated probability-of-relevance, which memory recall's
 *  relevance floor in memory-recall.ts compares against fixed bounds. */
export const sigmoid = (logit: number): number => 1 / (1 + Math.exp(-logit))

/** Min-max normalization to [0, 1].
 *
 *  When all scores are identical (max === min), returns 0.5 for every
 *  element to avoid division by zero — a uniform distribution conveys
 *  "no signal" rather than an arbitrary extreme. */
export const normalizeScores = (scores: readonly number[]): number[] => {
  if (scores.length === 0) return []

  const min = Math.min(...scores)
  const max = Math.max(...scores)
  const range = max - min

  if (range === 0) return scores.map(() => 0.5)

  return scores.map((score) => (score - min) / range)
}

const rrfWeightForRank = (rank: number): number => {
  if (rank <= 3) return 0.75
  if (rank <= 10) return 0.5
  return 0.4
}

/** Position-aware score blending — combines Reciprocal Rank Fusion (RRF, rrf.ts)
 *  retrieval scores with cross-encoder reranker scores using rank-dependent weights.
 *
 *  Inspired by qmd: https://github.com/tobi/qmd
 *
 *  Weight tiers (by 1-indexed RRF rank):
 *  - Ranks 1–3:  75% RRF / 25% reranker — protect strong retrieval hits
 *  - Ranks 4–10: 50% RRF / 50% reranker — even blend in the middle
 *  - Ranks 11+:  40% RRF / 60% reranker — let reranker rescue demoted results
 *
 *  Both score arrays are min-max normalized internally before blending
 *  so the weight ratios are meaningful regardless of input scale. */
export const blendScores = (params: {
  rrfScores: readonly number[]
  rerankScores: readonly number[]
  rrfRanks: readonly number[]
}): number[] => {
  const normalizedRrf = normalizeScores(params.rrfScores)
  const normalizedRerank = normalizeScores(params.rerankScores)

  return normalizedRrf.map((rrfNorm, index) => {
    const rerankNorm = normalizedRerank[index]
    const rank = params.rrfRanks[index]

    if (rerankNorm === undefined || rank === undefined) {
      throw new Error(`score array length mismatch at index ${index}`)
    }

    const rrfWeight = rrfWeightForRank(rank)
    const rerankWeight = 1 - rrfWeight

    // Search results report every score to four significant digits.
    return Number((rrfNorm * rrfWeight + rerankNorm * rerankWeight).toPrecision(4))
  })
}
