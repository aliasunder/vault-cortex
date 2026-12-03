import { posix } from "node:path"

/** Matches every backslash, which Windows paths use as the folder separator. */
const BACKSLASH_PATTERN = /\\/g

/** Turns every backslash in a path into a forward slash. */
export const toForwardSlashes = (path: string): string => {
  return path.replace(BACKSLASH_PATTERN, "/")
}

/** Spells a path one way: backslashes become forward slashes, then
 *  `posix.normalize` collapses `.` and `..` segments and repeated slashes.
 *  - The change is lexical, so an absolute or escaping path passes through
 *    and each caller keeps its own safety checks.
 *  - An empty path becomes `"."`, as `posix.normalize` makes it. */
export const toNormalizedPosixPath = (path: string): string => {
  return posix.normalize(toForwardSlashes(path))
}
