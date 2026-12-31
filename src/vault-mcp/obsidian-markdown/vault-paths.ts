/**
 * How a path inside a vault is spelled, and which spellings name one entry:
 * - Obsidian's rules for reading a path. It reads `\` as a folder separator and
 *   a no-break space as a plain space, and hides dot-prefixed names.
 * - The canonical spelling the server's guards compare (toCanonicalVaultPath).
 * - The fold that gives two spellings one result when Obsidian Sync or some
 *   device holds them as one entry (foldPathAsAnyDevice).
 *
 * The functions are lexical and never check that a path stays inside the vault,
 * so each caller keeps its own safety checks.
 */
import { posix } from "node:path"
import { caseFoldPath } from "../../utils/case-fold-path.js"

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
export const toPlainSpaces = (path: string): string => path.replace(NO_BREAK_SPACE_RE, " ")

/** Matches each run of forward or back slashes in a path setting. */
const SLASH_RUN_RE = /[\\/]+/g

/** Matches a slash at the start or the end of a path setting whose slash
 *  runs are already one slash each. */
const EDGE_SLASH_RE = /^\/|\/$/g

/** Normalizes a path setting Obsidian saved (the daily notes folder, the
 *  new-note folder, a template) to the spelling two comparisons need: the
 *  delete and move guard's in isProtectedPath, and the daily template's in
 *  findDailyNoteTitle.
 *  The first and last steps match Obsidian's normalizePath:
 *  - Slash runs (either direction) become one "/", and leading and trailing
 *    slashes are dropped. Obsidian saves the vault root as "/", which becomes "".
 *  - `.` and `..` segments collapse, so `./Journal` and `Journal/.` name
 *    `Journal`; a setting that collapses to `.` is the vault root too. A `..`
 *    with no folder before it to cancel stays (`../Journal`).
 *  - No-break spaces become plain spaces, and the result is NFC-normalized. */
export const normalizePathSetting = (pathSetting: string): string => {
  // The edge slashes go before toCanonicalVaultPath, because posix.normalize
  // reads a leading "/" as the root and drops a ".." after it. "/../Journal"
  // would then name Journal instead of a folder above the vault.
  const slashesNormalized = pathSetting.replace(SLASH_RUN_RE, "/").replace(EDGE_SLASH_RE, "")
  const dotSegmentsCollapsed = toCanonicalVaultPath(slashesNormalized)
  const path = dotSegmentsCollapsed === "." ? "" : dotSegmentsCollapsed

  return toPlainSpaces(path).normalize("NFC")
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

/** The dotless i, the one character caseFoldPath joins with another ("i") that
 *  APFS keeps apart. Every character caseFoldPath changes was tried as a pair of
 *  file names on an APFS disk, and the letter-case tables of NTFS and ext4 keep
 *  "ı" and "i" apart as well. */
const DOTLESS_I = "ı"

/** Matches a character that renders as nothing, such as a zero-width space, a
 *  soft hyphen or the selector that makes a symbol an emoji. */
const INVISIBLE_CHARACTER_RE = /\p{Default_Ignorable_Code_Point}/gu

/** Matches the dots and spaces at the end of each name in a path. The lookbehind
 *  lets a match start only where such a run starts, so a long run inside a name
 *  can't make the match slow. */
const NAME_END_DOTS_AND_SPACES_RE = /(?<![. ])[. ]+(?=\/|$)/g

/** Folds a path so that two paths with equal results are one entry for Obsidian
 *  Sync or for some device it syncs to. Four differences are left out:
 *  - Letter case and the form of an accent, which a Mac's disk ignores. Windows
 *    and Android ignore letter case too.
 *  - A no-break space in place of a plain one. Obsidian Sync turns it into a
 *    plain one.
 *  - Invisible characters, which Android's shared storage ignores.
 *  - Dots and spaces at the end of a whole name ("Plan.md.", not "Plan .md"),
 *    which FAT drives and many Windows programs drop.
 *
 *  Use it to refuse or classify a name, where joining too much would reject two
 *  names every device can hold ("Sınır" and "Sinir"). caseFoldPath suits two
 *  other checks:
 *  - The protected-folder check. Joining "ı" and "i" as well is the safe side
 *    there, and a folder named only with dots must not fold to an empty name,
 *    which would protect nothing.
 *  - A search for candidates whose identity is checked next. */
export const foldPathAsAnyDevice = (path: string): string => {
  const visiblePath = toPlainSpaces(path).replace(INVISIBLE_CHARACTER_RE, "")
  const caseFoldedExceptDotlessI = visiblePath.split(DOTLESS_I).map(caseFoldPath).join(DOTLESS_I)
  return caseFoldedExceptDotlessI.replace(NAME_END_DOTS_AND_SPACES_RE, "")
}
