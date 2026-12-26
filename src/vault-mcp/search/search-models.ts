import type { Logger } from "../../logger.js"
import type { VaultConfig } from "../config.js"
import { describeError } from "../../utils/describe-error.js"
import { createEmbedder, EMBEDDER_PIN, type Embedder } from "./embedder.js"
import { getModelRevision, removeFilesOfOtherCommit, type ModelSource } from "./model-files.js"
import { createReranker, RERANKER_PIN, type Reranker } from "./reranker.js"

type SearchModels = { embedder: Embedder | undefined; reranker: Reranker | undefined }

/** Points a model's file URL, `https://huggingface.co/<model>/resolve/main/<file>`, at the revision
 *  that `modelRevisions` gives for the model. */
const applyModelRevision = (
  url: string,
  modelRevisions: ReadonlyArray<{ model: string; revision: string }>,
): string => {
  const requestedModel = modelRevisions.find(({ model }) => url.includes(`/${model}/resolve/main/`))

  if (!requestedModel) return url
  return url.replace("/resolve/main/", `/resolve/${requestedModel.revision}/`)
}

/** Builds the search models the config turns on, after setting transformers.js to download models
 *  into `modelCacheDir`, each from the commit or branch that `getModelRevision` gives.
 *  - A built model downloads and loads on its first call, so a wrong model id shows in the log then,
 *    not here.
 *  - Neither model is built when transformers.js fails to import. A model whose files can't be
 *    matched to its commit is left out. */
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

  // Search and memory recall never rerank without vectors, so the reranker is off when embeddings
  // are off. Return before importing transformers.js, because importing transformers.js loads the
  // ONNX runtime.
  if (!embeddingEnabled) return { embedder: undefined, reranker: undefined }

  const modelRevisions = [
    {
      model: embedderSettings.model,
      revision: getModelRevision(embedderSettings, EMBEDDER_PIN),
    },
    {
      model: rerankerSettings.model,
      revision: getModelRevision(rerankerSettings, RERANKER_PIN),
    },
  ]

  // Set the cache folder for the whole process, because transformers.js ignores a per-call cache_dir
  // when AutoTokenizer checks for tokenizer_config.json.
  try {
    const { env } = await import("@huggingface/transformers")
    env.cacheDir = modelCacheDir

    // Each model must download from its own revision and still load offline once it is cached. So
    // transformers.js keeps asking for the `main` branch, and this fetch changes only the URL.
    // - With a per-call `revision`, transformers.js would cache the files under a path that names the
    //   commit.
    // - AutoTokenizer ignores that `revision` and looks for a cached tokenizer_config.json only at the
    //   path that names no commit, so it would ask Hugging Face for the file on every load.
    const libraryFetch = env.fetch
    env.fetch = (input, init) =>
      libraryFetch(applyModelRevision(String(input), modelRevisions), init)
  } catch (error) {
    // Node caches the failed import, so models built now could never load. Return none, so
    // search stays keyword-only and the server keeps running.
    logger.error("search model runtime failed to load, falling back to keyword-only search", {
      error: describeError(error),
    })
    return { embedder: undefined, reranker: undefined }
  }

  /** Returns false when the model's files can't be matched to its commit, so it must stay off. */
  const tryRemoveFilesOfOtherCommit = async ({ model, commit }: ModelSource): Promise<boolean> => {
    try {
      await removeFilesOfOtherCommit({ modelCacheDir, model, commit }, logger)
      return true
    } catch (error) {
      logger.error(
        "search model is off, because its files could not be matched to the configured commit",
        {
          model,
          commit: commit ?? "none",
          error: describeError(error),
        },
      )
      return false
    }
  }

  const canRunEmbedder = await tryRemoveFilesOfOtherCommit(embedderSettings)
  const canRunReranker =
    rerankMode === "blended" && (await tryRemoveFilesOfOtherCommit(rerankerSettings))

  return {
    embedder: canRunEmbedder ? createEmbedder(embedderSettings, logger) : undefined,
    reranker: canRunReranker ? createReranker(rerankerSettings, logger) : undefined,
  }
}
