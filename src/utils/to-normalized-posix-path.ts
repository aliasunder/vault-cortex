import { posix } from "node:path"

/** Matches every backslash, which Windows paths use as the folder separator. */
const BACKSLASH_PATTERN = /\\/g

/** Turns every backslash in a path into a forward slash. */
export const toForwardSlashes = (path: string): string => {
  return path.replace(BACKSLASH_PATTERN, "/")
}

/** Spells a relative path one way: backslashes become forward slashes, then
 *  `.` and `..` segments and repeated slashes collapse (`posix.normalize`).
 *  Lexical only, so an absolute or escaping path passes through and each
 *  caller keeps its own safety checks. An empty path becomes `"."`, as
 *  `posix.normalize` makes it. */
export const toNormalizedPosixPath = (path: string): string => {
  return posix.normalize(toForwardSlashes(path))
}
