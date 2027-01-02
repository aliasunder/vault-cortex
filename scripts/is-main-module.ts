/** Tells a script that was started from the command line from one that a test or
 *  another script imports. */

import { existsSync, realpathSync } from "node:fs"
import { pathToFileURL } from "node:url"

/** `moduleUrl` is the calling module's `import.meta.url`. */
export const isMainModule = (moduleUrl: string): boolean => {
  const entryPath = process.argv[1]

  // `node -e` has no script, so its first argument can be any text
  if (!entryPath || !existsSync(entryPath)) return false
  // Node gives a module's URL by its real path, also when a symlink led to it
  return pathToFileURL(realpathSync(entryPath)).href === moduleUrl
}
