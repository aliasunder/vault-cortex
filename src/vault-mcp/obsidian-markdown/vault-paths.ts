/**
 * Holds Obsidian's rules for reading a path inside a vault, and the canonical
 * spelling the server's guards compare (toCanonicalVaultPath).
 * - Obsidian reads `\` as a folder separator and a no-break space as a plain
 *   space, and hides dot-prefixed names.
 * - The functions are lexical and never check that a path stays inside the
 *   vault, so each caller keeps its own safety checks.
 */
import { posix } from "node:path"
import { MAX_PATH_BYTES } from "../../utils/assert-path-within-max-length.js"

/** Matches every backslash, which Windows paths use as the folder separator. */
const BACKSLASH_RE = /\\/g

/** Turns every backslash in a path into a forward slash. */
export const toForwardSlashes = (path: string): string => {
  return path.replace(BACKSLASH_RE, "/")
}

/** Spells a vault path in its canonical form: backslashes become forward
 *  slashes, then `posix.normalize` collapses `.` and `..` segments and
 *  repeated slashes.
 *  - An absolute or escaping path passes through.
 *  - An empty path becomes `"."`, as `posix.normalize` makes it.
 *  - A trailing slash stays, so `Journal/` and `Journal` remain two
 *    spellings; a caller that compares folders strips it first. */
export const toCanonicalVaultPath = (path: string): string => {
  return posix.normalize(toForwardSlashes(path))
}

/** Matches U+00A0 (no-break space) and U+202F (narrow no-break space). */
const NO_BREAK_SPACE_RE = /[\u00A0\u202F]/g

/** Turns no-break spaces into plain spaces, as Obsidian's normalizePath does,
 *  so a name matches the folder or file Obsidian created. */
export const toPlainSpaces = (name: string): string => name.replace(NO_BREAK_SPACE_RE, " ")

/** Matches each run of forward or back slashes in a path setting. */
const SLASH_RUN_RE = /[\\/]+/g

/** Matches a slash at the start or the end of a path setting whose slash
 *  runs are already one slash each. */
const EDGE_SLASH_RE = /^\/|\/$/g

/** Normalizes a path setting that Obsidian or the Periodic Notes plugin saved (a
 *  notes folder, the new-note folder, a template) to the spelling these
 *  comparisons need: the delete and move guard's, and those that recognise a
 *  daily or periodic note's template.
 *  The first and last steps match Obsidian's normalizePath:
 *  - Slash runs (either direction) become one "/", and leading and trailing
 *    slashes are dropped. Obsidian saves the vault root as "/", which becomes "".
 *  - `.` and `..` segments collapse, so `./Journal` and `Journal/.` name
 *    `Journal`; a setting that collapses to `.` is the vault root too. A `..`
 *    with no folder before it to cancel stays (`../Journal`).
 *  - No-break spaces become plain spaces, and the result is NFC-normalized.
 *  A setting longer than any path comes back as written. */
export const normalizePathSetting = (pathSetting: string): string => {
  // A longer path names nothing on disk, and the steps below can take seconds on
  // a long run of accents or of ".." segments
  if (Buffer.byteLength(pathSetting) > MAX_PATH_BYTES) return pathSetting

  // The edge slashes go before toCanonicalVaultPath, because posix.normalize
  // reads a leading "/" as the root and drops a ".." after it. "/../Journal"
  // would then name Journal instead of a folder above the vault.
  const slashesNormalized = pathSetting.replace(SLASH_RUN_RE, "/").replace(EDGE_SLASH_RE, "")
  const dotSegmentsCollapsed = toCanonicalVaultPath(slashesNormalized)
  const path = dotSegmentsCollapsed === "." ? "" : dotSegmentsCollapsed

  return toPlainSpaces(path).normalize("NFC")
}

/** The vault-relative path of a template that Obsidian or the Periodic Notes
 *  plugin has saved. Both save it with or without ".md", and read either. Null
 *  when no template is set. */
export const parseTemplateSetting = (templateSetting: unknown): string | null => {
  if (typeof templateSetting !== "string") return null

  const templatePath = normalizePathSetting(templateSetting)

  if (!templatePath) return null
  return templatePath.endsWith(".md") ? templatePath : `${templatePath}.md`
}

/** Matches a name whose first character outside the Unicode
 *  Default_Ignorable_Code_Point property is a dot. */
const HIDDEN_NAME_RE = /^\p{Default_Ignorable_Code_Point}*\./u

/** True when the name's first visible character is a dot.
 *  - Obsidian hides dot-prefixed names (`.obsidian`, `.trash`, dotfiles), and
 *    characters that render as nothing in front of the dot never make such a
 *    name visible here.
 *  - Every hidden check in the server uses this one definition, so the
 *    checks can't drift. */
export const isHiddenName = (name: string): boolean => {
  return HIDDEN_NAME_RE.test(name)
}

/** True when any segment of a POSIX vault-relative path is a hidden name. */
export const hasHiddenPathSegment = (relativePath: string): boolean => {
  return relativePath.split("/").some(isHiddenName)
}
