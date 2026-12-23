/**
 * Which MEMBER_SECRETS text Docker Compose's .env parser reads the same way
 * as the CLI's (checked with `docker compose config` on Compose 2.40.3):
 * - the CLI reads only `MEMBER_SECRETS=value` at the start of a line, and
 *   takes the value as written, less one pair of matching surrounding quotes;
 * - Compose also reads `export MEMBER_SECRETS=`, `MEMBER_SECRETS: value`, and
 *   assignments with spaces around the name or a byte order mark before it.
 *   In a value it strips a leading quote's quoting, cuts at a # after a
 *   space and substitutes $; other quotes, backslashes and a # after a tab
 *   it reads as written.
 */

/** Matches what Compose reads differently in a value or a name at its start: a leading quote, a $, or a # after a space. */
const COMPOSE_SPECIAL_TEXT = /^["']|\$| #/

/** Matches what Compose reads differently in text that follows a comma inside a value: a $, or a # after a space. */
const COMPOSE_SPECIAL_TEXT_INSIDE = /\$| #/

/** True when Compose's .env parser could read `text`, at the start of a value, differently from the CLI. */
const holdsComposeSpecialCharacter = (text: string): boolean => {
  return COMPOSE_SPECIAL_TEXT.test(text)
}

/**
 * Matches every line that sets MEMBER_SECRETS in a form Compose reads, the
 * CLI's own form included. Compose skips a byte order mark and Go's spaces
 * (tab, vertical tab, form feed, space, U+0085, U+00A0) around the name; the
 * class holds no line break, so a match never spans two lines.
 */
const COMPOSE_MEMBER_SECRETS_LINES =
  /^[\t\v\f \u0085\u00A0\uFEFF]*(?:export[\t\v\f \u0085\u00A0]+)?MEMBER_SECRETS[\t\v\f \u0085\u00A0]*[:=].*$/gm

/** The start of a MEMBER_SECRETS line in the only form the CLI reads and writes. */
const CLI_LINE_START = "MEMBER_SECRETS="

/**
 * Why Compose could read a .env's MEMBER_SECRETS differently from the CLI:
 * - "other-form": a line sets it in a form the CLI doesn't read, so Compose
 *   would read a list the CLI never saw;
 * - "special-character": a value holds text Compose reads differently, in
 *   the entry `entryName` names (undefined when that entry has no colon).
 */
export type ComposeFormProblem =
  { kind: "other-form" } | { kind: "special-character"; entryName: string | undefined }

/**
 * Whether the entry at `position` (counted from 0) in a MEMBER_SECRETS value
 * holds text Compose reads differently from the CLI. A leading quote counts
 * only in the first entry, where it starts the value.
 */
export const entryHoldsComposeSpecialText = (entryText: string, position: number): boolean => {
  return position === 0
    ? COMPOSE_SPECIAL_TEXT.test(entryText)
    : COMPOSE_SPECIAL_TEXT_INSIDE.test(entryText)
}

/** The name part of the first entry in `value` that holds special text, up to its first colon. */
const findSpecialEntryName = (value: string): string | undefined => {
  const specialEntry = value.split(",").find(entryHoldsComposeSpecialText)

  if (!specialEntry) return undefined
  const separatorIndex = specialEntry.indexOf(":")

  if (separatorIndex === -1) return undefined
  return specialEntry.slice(0, separatorIndex).trim()
}

/**
 * Why Compose could read the MEMBER_SECRETS this .env text sets differently
 * from the CLI, or undefined when both read the same list: every line that
 * sets it starts with `MEMBER_SECRETS=`, and no value holds special text.
 * A .env with no such line reads as an empty list to both.
 */
export const findComposeFormProblem = (envContent: string): ComposeFormProblem | undefined => {
  const settingLines = envContent.match(COMPOSE_MEMBER_SECRETS_LINES) ?? []

  if (settingLines.some((line) => !line.startsWith(CLI_LINE_START))) return { kind: "other-form" }
  // Both parsers trim the value, so the spaces around it change nothing.
  const values = settingLines.map((line) => line.slice(CLI_LINE_START.length).trim())
  const specialValue = values.find(holdsComposeSpecialCharacter)

  if (!specialValue) return undefined
  return { kind: "special-character", entryName: findSpecialEntryName(specialValue) }
}
