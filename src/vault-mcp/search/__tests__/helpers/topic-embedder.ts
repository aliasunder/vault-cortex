import { vi } from "vitest"
import type { Embedder } from "../../embedder.js"
import { DEFAULT_MODEL_STUB } from "./default-model-stub.js"

/** An embedder whose vectors point at hand-set angles, so a test decides how near each text is to
 *  the query, which has angle 0.
 *  - `anglesByText` maps a text the model reads to its angle in degrees; the nearer to 0, the
 *    closer its meaning.
 *  - Any other text, such as a note's own chunk, gets 90 degrees. */
export const createTopicEmbedder = (anglesByText: Readonly<Record<string, number>>) => {
  const { vectorSettings } = DEFAULT_MODEL_STUB
  const toVector = (degrees: number): Float32Array => {
    const vector = new Float32Array(vectorSettings.dimensions)
    vector[0] = Math.cos((degrees * Math.PI) / 180)
    vector[1] = Math.sin((degrees * Math.PI) / 180)
    return vector
  }
  const embedPassage = async (text: string): Promise<Float32Array> => {
    return toVector(anglesByText[text] ?? 90)
  }

  return {
    vectorSettings,
    embedQuery: vi.fn<Embedder["embedQuery"]>().mockImplementation(async () => toVector(0)),
    embedPassage: vi.fn<Embedder["embedPassage"]>().mockImplementation(embedPassage),
    embedPassages: vi
      .fn<Embedder["embedPassages"]>()
      .mockImplementation(async (texts) => Promise.all(texts.map(embedPassage))),
  }
}
