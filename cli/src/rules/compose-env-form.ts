/**
 * Which MEMBER_SECRETS text Docker Compose's .env parser reads the same way
 * as the CLI's (checked with `docker compose config` on Compose 2.40.3):
 * - the CLI reads only `MEMBER_SECRETS=value` at the start of a line, and
 *   takes the value as written;
 * - Compose also reads `export MEMBER_SECRETS=`, `MEMBER_SECRETS: value` and
 *   spaced or indented assignments, strips quotes, cuts a value at a # after
 *   a space, substitutes $ and decodes backslash escapes in double quotes.
 */

/** Matches a character Compose reads differently in a value: a quote, $, a backslash, or # after a space or tab. */
const COMPOSE_SPECIAL_CHARACTER = /["'$\\]|[ \t]#/

/** True when Compose's .env parser could read `text` differently from the CLI. */
export const holdsComposeSpecialCharacter = (text: string): boolean => {
  return COMPOSE_SPECIAL_CHARACTER.test(text)
}

/** Matches every line that sets MEMBER_SECRETS in a form Compose reads, the CLI's own form included. */
const COMPOSE_MEMBER_SECRETS_LINES = /^[ \t]*(?:export[ \t]+)?MEMBER_SECRETS[ \t]*[:=].*$/gm

/** How the one line form the CLI reads and writes begins. */
const CLI_LINE_START = "MEMBER_SECRETS="

/**
 * Why Compose could read a .env's MEMBER_SECRETS differently from the CLI:
 * - "other-form": a line sets it in a form the CLI doesn't read, so Compose
 *   would read a list the CLI never saw;
 * - "special-character": a value holds a character Compose reads differently,
 *   in the entry `entryName` names (undefined when that entry has no colon).
 */
export type ComposeFormProblem =
  { kind: "other-form" } | { kind: "special-character"; entryName: string | undefined }

/** The name part of the first entry in `value` that holds a special character, up to its first colon. */
const findSpecialEntryName = (value: string): string | undefined => {
  const specialEntry = value.split(",").find(holdsComposeSpecialCharacter)
  const separatorIndex = specialEntry?.indexOf(":") ?? -1

  if (!specialEntry || separatorIndex === -1) return undefined
  return specialEntry.slice(0, separatorIndex).trim()
}

/**
 * Why Compose could read the MEMBER_SECRETS this .env text sets differently
 * from the CLI, or undefined when both read the same list: every line that
 * sets it starts with `MEMBER_SECRETS=`, and no value holds a special
 * character. A .env with no such line reads as an empty list to both.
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
