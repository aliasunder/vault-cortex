/** Tells a script that was started from the command line from one that a test or
 *  another script imports. */

import { resolve } from "node:path"
import { pathToFileURL } from "node:url"

/** `moduleUrl` is the calling module's `import.meta.url`. */
export const isMainModule = (moduleUrl: string): boolean => {
  const entryPath = process.argv[1]
  return entryPath ? pathToFileURL(resolve(entryPath)).href === moduleUrl : false
}
