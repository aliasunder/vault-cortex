import type { Dirent } from "node:fs"
import { realpath, stat } from "node:fs/promises"
import { join, relative } from "node:path"
import type { Logger } from "../logger.js"
import { describeError } from "./describe-error.js"
import { mapWithConcurrency } from "./map-with-concurrency.js"

const SYMLINK_VALIDATION_CONCURRENCY = 16

/** Keeps resolvable file links whose paths the caller accepts. */
export const filterValidSymlinks = async (params: {
  entries: ReadonlyArray<Dirent>
  normalizedRoot: string
  logger: Logger
  refusesLink: (path: string) => boolean
}): Promise<Dirent[]> => {
  const { entries, normalizedRoot, logger, refusesLink } = params
  return (
    await mapWithConcurrency({
      items: [...entries],
      concurrency: SYMLINK_VALIDATION_CONCURRENCY,
      mapper: async (entry) => {
        if (!entry.isSymbolicLink()) return entry
        const entryPath = join(entry.parentPath, entry.name)
        try {
          if (refusesLink(entryPath)) {
            logger.warn("symlink target refused, skipping", {
              path: relative(normalizedRoot, entryPath),
            })
            return null
          }
          const targetPath = await realpath(entryPath)
          const targetStat = await stat(targetPath)

          if (!targetStat.isFile()) {
            logger.warn("symlink target is not a file, skipping", {
              path: relative(normalizedRoot, entryPath),
            })
            return null
          }
          return entry
        } catch (error) {
          logger.warn("broken symlink, skipping", {
            path: relative(normalizedRoot, entryPath),
            error: describeError(error),
          })
          return null
        }
      },
    })
  ).filter((entry): entry is Dirent => entry !== null)
}
