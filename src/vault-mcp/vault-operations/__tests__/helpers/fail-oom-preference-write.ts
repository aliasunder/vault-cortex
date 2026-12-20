import fsPromises from "node:fs/promises"
import { syncBuiltinESMExports } from "node:module"

/** Preloaded with --import into a PDF extraction child: the child's write of its OOM preference
 *  fails with an error message of 10,000 "e"s, and every other write runs normally. */

const OOM_PREFERENCE_PATH = "/proc/self/oom_score_adj"

const writeFile = fsPromises.writeFile
fsPromises.writeFile = new Proxy(writeFile, {
  apply: (target, _receiver: unknown, args: Parameters<typeof writeFile>): Promise<void> => {
    if (args[0] === OOM_PREFERENCE_PATH) return Promise.reject(new Error("e".repeat(10_000)))
    return target(...args)
  },
})
// The child imports writeFile as an ESM named binding, which only this call re-points at the
// replacement; without it the child writes its real OOM preference.
syncBuiltinESMExports()
