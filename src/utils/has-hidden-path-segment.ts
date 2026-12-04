/**
 * The single definition of "hidden", shared by listings, the watcher, index
 * rebuilds, and the path-safety guard so they can't drift.
 * - A name is hidden when its first visible character is a dot
 *   (".obsidian", ".trash", dotfiles).
 * - So characters that render as nothing in front of the dot never make a
 *   hidden name visible.
 */

/** Matches a name whose first character outside the Unicode
 *  Default_Ignorable_Code_Point property is a dot. */
const HIDDEN_NAME_PATTERN = /^\p{Default_Ignorable_Code_Point}*\./u

export const isHiddenName = (name: string): boolean => {
  return HIDDEN_NAME_PATTERN.test(name)
}

/** True when any segment of a POSIX vault-relative path is a hidden name. */
export const hasHiddenPathSegment = (relativePath: string): boolean => {
  return relativePath.split("/").some(isHiddenName)
}
