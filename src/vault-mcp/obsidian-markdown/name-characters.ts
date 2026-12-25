/** Which characters a new note, file or folder name may hold, and what a caller
 *  is told about the ones that some devices or links can't use. Only a name a
 *  call adds is judged, so a name already in the vault keeps working. */

import { posix } from "node:path"

/** What a call would add to the vault. */
type NewNames = Readonly<{
  /** The path's names that don't exist yet, in order. */
  newNames: readonly string[]
  /** For a move, the path the note or file leaves. */
  sourcePath?: string | undefined
}>

/** Matches an ASCII control character: U+0000 to U+001F, which Windows and
 *  Android can't store in a name, or U+007F, which Android can't. */
// eslint-disable-next-line no-control-regex -- matching control characters is the purpose of this rule
const CONTROL_CHARACTER_RE = /[\x00-\x1F\x7F]/

/** The characters that neither Windows nor Android can store in a name.
 *  Obsidian allows them on macOS and Linux, so a name holding one is created
 *  with an advisory. Two more are left out: Obsidian refuses ":" on every
 *  platform, and no new name holds "\", which separates folders. */
const DEVICE_LIMITED_CHARACTERS = ["*", "?", '"', "<", ">", "|"] as const

/** The characters Obsidian warns about when a file is named: "Links will not
 *  work with file names containing any of these characters". */
const LINK_SYNTAX_CHARACTERS = ["#", "^", "[", "]", "|"] as const

/** Refuses new names that hold a control character or a colon.
 *  - A character the source path already holds is let through. A path that holds
 *    one is already limited, whichever of its names has it, so a move or a
 *    rename makes it no worse.
 *  - Control characters are judged first, because the colon's message quotes the
 *    name, and a line break in it would split the message.
 *  - The messages start with an error code, as a Node filesystem error's do, so
 *    the tools' FILESYSTEM_ERROR_ENTRY covers them. The errors carry no `code`,
 *    so the tool layer adds no second remedy. */
export const assertNewNameCharactersAllowed = ({ newNames, sourcePath = "" }: NewNames): void => {
  const joinedNewNames = newNames.join("/")
  const charactersNotInSource = [...joinedNewNames].filter((character) => {
    return !sourcePath.includes(character)
  })
  const controlCharacter = charactersNotInSource.find((character) => {
    return CONTROL_CHARACTER_RE.test(character)
  })

  if (controlCharacter) {
    const codePointHex = controlCharacter.charCodeAt(0).toString(16).toUpperCase().padStart(4, "0")
    throw new Error(
      `EINVAL: a name can't hold a control character (U+${codePointHex}), which not every device can store; use a name without it`,
    )
  }

  if (charactersNotInSource.includes(":")) {
    throw new Error(
      `EINVAL: Obsidian does not allow ":" in a name, and Obsidian Sync skips "${joinedNewNames}" on every other device; use a name without ":"`,
    )
  }
}

const listFormat = new Intl.ListFormat("en", { type: "conjunction" })

/** Quotes each character and joins them with "and". The double quote goes in
 *  single quotes. */
const quoteCharacters = (characters: readonly string[]): string => {
  return listFormat.format(
    characters.map((character) => (character === '"' ? `'"'` : `"${character}"`)),
  )
}

/** The advisories for new names that are allowed but limited: one sentence when
 *  Windows and Android can't store them, and one when links to them may not
 *  work. Each names what avoids the limit.
 *  - A device character is left out when the source path holds it, as in
 *    assertNewNameCharactersAllowed.
 *  - A link character is left out only when the source's own file name holds it,
 *    because a link can write the file name alone. "[[notes]]" reaches
 *    "C#/notes.md", but "[[C# notes]]" names a heading in a note "C".
 *  - A new folder's name counts, because a link can also write the path. */
export const describeNewNameLimits = ({ newNames, sourcePath = "" }: NewNames): string[] => {
  const joinedNewNames = newNames.join("/")
  const sourceFileName = posix.basename(sourcePath)
  const deviceLimitedCharacters = DEVICE_LIMITED_CHARACTERS.filter((character) => {
    return joinedNewNames.includes(character) && !sourcePath.includes(character)
  })
  const linkSyntaxCharacters = LINK_SYNTAX_CHARACTERS.filter((character) => {
    return joinedNewNames.includes(character) && !sourceFileName.includes(character)
  })
  const advisories: string[] = []

  if (deviceLimitedCharacters.length > 0) {
    const pronoun = deviceLimitedCharacters.length === 1 ? "it" : "them"
    advisories.push(
      `Windows and Android can't store ${quoteCharacters(deviceLimitedCharacters)} in a name, so "${joinedNewNames}" can't be kept on a device that runs either; a name without ${pronoun} can.`,
    )
  }
  if (linkSyntaxCharacters.length > 0) {
    const pronoun = linkSyntaxCharacters.length === 1 ? "it" : "them"
    advisories.push(
      `Links to "${joinedNewNames}" may not work, because Obsidian uses ${quoteCharacters(linkSyntaxCharacters)} in link syntax; a name without ${pronoun} avoids that.`,
    )
  }
  return advisories
}
