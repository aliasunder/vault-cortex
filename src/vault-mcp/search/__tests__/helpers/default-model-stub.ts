import type { Embedder } from "../../embedder.js"

/** The parts of an embedder that a test about stored text leaves alone. Every query gets the same
 *  vector, so a test that ranks by meaning sets its own `embedQuery`. */
export const DEFAULT_MODEL_STUB = {
  embedQuery: async (): Promise<Float32Array> => new Float32Array(384).fill(0.1),
} satisfies Partial<Embedder>
