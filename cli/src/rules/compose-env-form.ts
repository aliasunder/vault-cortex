/**
 * Which MEMBER_SECRETS text Docker Compose's .env parser reads the same way
 * as the CLI's (checked with `docker compose config` on Compose 2.40.3):
 * - the CLI reads only `MEMBER_SECRETS=value` at the start of a line, and
 *   takes the value as written, less one pair of matching surrounding quotes;
 * - Compose also reads `export MEMBER_SECRETS=`, `MEMBER_SECRETS: value`, and
 *   assignments with spaces of many kinds around the name, so any other line
 *   that could set it counts as a form the CLI doesn't read;
 * - in a value Compose strips a leading quote's quoting, cuts at a # after a
 *   space and substitutes $; other quotes, backslashes and a # after a tab it
 *   reads as written.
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
 * Matches a line that could set MEMBER_SECRETS: the name as a whole word,
 * followed, past any characters that can't be part of a name, by = or :.
 * It reaches beyond what Compose reads (a mention inside another value), so
 * it never misses a spacing Compose skips.
 */
const MEMBER_SECRETS_ASSIGNMENT = /(?:^|[^A-Za-z0-9_])MEMBER_SECRETS[^A-Za-z0-9_]*[:=]/

/** Matches a comment line, which starts with a # after any spaces; both parsers skip it. */
const COMMENT_LINE = /^[\s\u0085]*#/

/** The start of a MEMBER_SECRETS line in the only form the CLI reads and writes. */
const CLI_LINE_START = "MEMBER_SECRETS="

/** The lines of a .env as Compose reads them: split at line feeds, less a carriage return that ends one. */
const readComposeLines = (envContent: string): string[] => {
  return envContent.split("\n").map((line) => line.replace(/\r$/, ""))
}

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
 * could set it starts with `MEMBER_SECRETS=`, and no value holds special text.
 * A .env with no such line reads as an empty list to both.
 */
export const findComposeFormProblem = (envContent: string): ComposeFormProblem | undefined => {
  const settingLines = readComposeLines(envContent).filter((line) => {
    return !COMMENT_LINE.test(line) && MEMBER_SECRETS_ASSIGNMENT.test(line)
  })

  if (settingLines.some((line) => !line.startsWith(CLI_LINE_START))) return { kind: "other-form" }
  // Both parsers trim the value, so the spaces around it change nothing.
  const values = settingLines.map((line) => line.slice(CLI_LINE_START.length).trim())
  const specialValue = values.find(holdsComposeSpecialCharacter)

  if (!specialValue) return undefined
  return { kind: "special-character", entryName: findSpecialEntryName(specialValue) }
}
