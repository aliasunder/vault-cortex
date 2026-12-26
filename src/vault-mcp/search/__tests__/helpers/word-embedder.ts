import { createHash } from "node:crypto"
import type { Embedder } from "../../embedder.js"
import { DEFAULT_MODEL_STUB } from "./default-model-stub.js"

const { dimensions } = DEFAULT_MODEL_STUB.vectorSettings

/** A unit vector that counts each word of the text in a dimension the word hashes to, so texts that
 *  share more words are nearer. */
const embedWords = (text: string): Float32Array => {
  const wordCounts = new Float32Array(dimensions)
  for (const word of text.toLowerCase().match(/[a-z]+/g) ?? []) {
    const dimension = createHash("sha256").update(word).digest().readUInt32BE() % dimensions
    wordCounts[dimension] = (wordCounts[dimension] ?? 0) + 1
  }
  const length = Math.hypot(...wordCounts)
  return length === 0 ? wordCounts : wordCounts.map((count) => count / length)
}

/** A stand-in for the embedding model whose distances vary with the text, so a vector scan has an
 *  order to get right. */
export const WORD_EMBEDDER: Embedder = {
  ...DEFAULT_MODEL_STUB,
  embedQuery: async (query) => embedWords(query),
  embedPassage: async (passage) => embedWords(passage),
  embedPassages: async (passages) => passages.map(embedWords),
}
