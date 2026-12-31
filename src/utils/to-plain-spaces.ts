/** Matches U+00A0 (no-break space) and U+202F (narrow no-break space). */
const NO_BREAK_SPACE_RE = /[\u00A0\u202F]/g

/** Turns no-break spaces into plain spaces, as Obsidian's normalizePath does,
 *  so a name matches the folder or file Obsidian created. */
export const toPlainSpaces = (name: string): string => name.replace(NO_BREAK_SPACE_RE, " ")
