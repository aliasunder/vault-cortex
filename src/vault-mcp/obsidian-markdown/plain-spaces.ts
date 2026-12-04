/** Obsidian's normalizePath turns the no-break spaces U+00A0 and U+202F into
 *  plain spaces, so a folder or file Obsidian names never holds one. */

/** Matches U+00A0 (no-break space) and U+202F (narrow no-break space). */
const NO_BREAK_SPACE_RE = /[\u00A0\u202F]/g

export const toPlainSpaces = (name: string): string => name.replace(NO_BREAK_SPACE_RE, " ")
