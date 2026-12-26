/** Says which Hugging Face commit a search model's files come from, and removes downloaded files
 *  that came from another commit.
 *
 *  transformers.js keeps a model's files in `<modelCacheDir>/<owner>/<name>/`. That path names no
 *  commit, and transformers.js never checks a file it already has. */

import { mkdir, rm, writeFile } from "node:fs/promises"
import { dirname, join } from "node:path"
import type { Logger } from "../../logger.js"
import { readFileOrNull } from "../../utils/fs.js"

export type ModelSource = Readonly<{
  /** A Hugging Face id, `owner/name`. */
  model: string
  /** The commit the operator's setting names. Absent when the setting names no commit. */
  commit?: string | undefined
}>

/** The commit a model downloads from, or `main` for a model with no commit of its own. */
export const getModelRevision = (
  { model, commit: configuredCommit }: ModelSource,
  defaultModelPin: Readonly<{ model: string; commit: string }>,
): string => {
  if (configuredCommit) return configuredCommit
  return model === defaultModelPin.model ? defaultModelPin.commit : "main"
}

/** Deletes a model's downloaded files when the operator's commit was added, changed or removed since
 *  the download, so the model's next load downloads them again. Throws when the files can't be
 *  deleted, or when the record of their commit can't be read or written; the model must not load
 *  then. */
export const removeFilesOfOtherCommit = async (
  { modelCacheDir, model, commit: configuredCommit }: ModelSource & { modelCacheDir: string },
  logger: Logger,
): Promise<void> => {
  // Holds the commit the operator had set when the files were downloaded. The file is missing when
  // no commit was set, so a default model's own commit (`EMBEDDER_PIN`, `RERANKER_PIN`) is never
  // recorded. A model id can't start with a dot, so no model's folder is `.commits`.
  const commitRecordPath = join(modelCacheDir, ".commits", model)
  const recordedCommit = (await readFileOrNull(commitRecordPath)) ?? undefined

  if (recordedCommit === configuredCommit) return

  // Delete the files before the record changes. If the server stops in between, the next start finds
  // the old record and deletes again. In the other order, the old files would stay under the new
  // commit.
  await rm(join(modelCacheDir, model), { recursive: true, force: true })
  if (configuredCommit) {
    await mkdir(dirname(commitRecordPath), { recursive: true })
    await writeFile(commitRecordPath, configuredCommit)
  } else {
    await rm(commitRecordPath)
  }

  logger.info(
    "search model commit differs from the recorded one, so its files download at the next load",
    {
      model,
      previousCommit: recordedCommit ?? "none",
      commit: configuredCommit ?? "none",
    },
  )
}
