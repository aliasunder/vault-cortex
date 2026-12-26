/** The exact texts a caller gets for the characters in a name it adds, written
 *  out here so a test compares production's wording with its own copy. */

/** The refusal of a new name holding a colon. `addedPath` is the part of the
 *  path that did not exist. */
export const colonNameMessage = (addedPath: string): string => {
  return `EINVAL: Obsidian does not allow ":" in a name, and Obsidian Sync skips "${addedPath}" on every other device; use a name without ":"`
}

/** The refusal of a new name holding a control character, named as "U+000A". */
export const controlCharacterNameMessage = (codePointLabel: string): string => {
  return `EINVAL: a name can't hold a control character (${codePointLabel}), which not every device can store; use a name without it`
}

/** The advisory for one character that Windows and Android can't store.
 *  `quotedCharacter` includes its quotes. */
export const deviceAdvisory = (params: { quotedCharacter: string; addedPath: string }): string => {
  return `Windows and Android can't store ${params.quotedCharacter} in a name, so "${params.addedPath}" can't be kept on a device that runs either; a name without it can.`
}

/** The advisory for one character that link syntax uses. */
export const linkAdvisory = (params: { quotedCharacter: string; addedPath: string }): string => {
  return `Links to "${params.addedPath}" may not work, because Obsidian uses ${params.quotedCharacter} in link syntax; a name without it avoids that.`
}
