/**
 * Reads paths inside a vault by Obsidian's rules, and spells them in the one
 * canonical form that the server's guards compare.
 * - Obsidian reads `\` as a folder separator, names files and folders with
 *   plain spaces where a path holds a no-break space, and hides a name whose
 *   first visible character is a dot.
 * - The canonical form also collapses `.` and `..` segments and repeated
 *   slashes.
 * Every function here is lexical. None checks that a path stays inside the
 * vault, so each caller keeps its own safety checks.
 */
import { posix } from "node:path"

/** Matches every backslash, which Windows paths use as the folder separator. */
const BACKSLASH_PATTERN = /\\/g

/** Turns every backslash in a path into a forward slash. */
export const toForwardSlashes = (path: string): string => {
  return path.replace(BACKSLASH_PATTERN, "/")
}

/** Spells a vault path in its canonical form: backslashes become forward
 *  slashes, then `posix.normalize` collapses `.` and `..` segments and
 *  repeated slashes.
 *  - An absolute or escaping path passes through.
 *  - An empty path becomes `"."`, as `posix.normalize` makes it. */
export const toCanonicalVaultPath = (path: string): string => {
  return posix.normalize(toForwardSlashes(path))
}

/** Matches U+00A0 (no-break space) and U+202F (narrow no-break space). */
const NO_BREAK_SPACE_RE = /[\u00A0\u202F]/g

/** Turns no-break spaces into plain spaces, as Obsidian's normalizePath does,
 *  so a name matches the folder or file Obsidian created. */
export const toPlainSpaces = (name: string): string => name.replace(NO_BREAK_SPACE_RE, " ")

/** Matches each run of forward or back slashes in a folder setting. */
const SLASH_RUN_RE = /[\\/]+/g

/** Matches a slash at the start or the end of a folder setting whose slash
 *  runs are already one slash each. */
const EDGE_SLASH_RE = /^\/|\/$/g

/** Normalizes a folder setting Obsidian saved (the daily notes folder, the
 *  new-note folder) to the spelling the delete and move guard compares
 *  against. The first and last steps match Obsidian's normalizePath:
 *  - Slash runs (either direction) become one "/", and leading and trailing
 *    slashes are dropped. Obsidian saves the vault root as "/", which becomes "".
 *  - `.` and `..` segments collapse, so `./Journal` and `Journal/.` name
 *    `Journal`; a setting that collapses to `.` is the vault root too. A `..`
 *    with no folder before it to cancel stays (`../Journal`).
 *  - No-break spaces become plain spaces, and the result is NFC-normalized. */
export const normalizeFolderSetting = (folderSetting: string): string => {
  const slashesNormalized = folderSetting.replace(SLASH_RUN_RE, "/").replace(EDGE_SLASH_RE, "")
  const dotSegmentsCollapsed = toCanonicalVaultPath(slashesNormalized)
  const folder = dotSegmentsCollapsed === "." ? "" : dotSegmentsCollapsed

  return toPlainSpaces(folder).normalize("NFC")
}

/** Matches a name whose first character outside the Unicode
 *  Default_Ignorable_Code_Point property is a dot. */
const HIDDEN_NAME_PATTERN = /^\p{Default_Ignorable_Code_Point}*\./u

/** True when Obsidian hides the name (`.obsidian`, `.trash`, dotfiles).
 *  - Characters that render as nothing in front of the dot never make a
 *    hidden name visible.
 *  - Listings, the file watcher, index rebuilds and the path-safety guard
 *    share this one definition, so they can't drift. */
export const isHiddenName = (name: string): boolean => {
  return HIDDEN_NAME_PATTERN.test(name)
}

/** True when any segment of a POSIX vault-relative path is a hidden name. */
export const hasHiddenPathSegment = (relativePath: string): boolean => {
  return relativePath.split("/").some(isHiddenName)
}
