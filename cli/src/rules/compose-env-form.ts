/**
 * Which MEMBER_SECRETS text Docker Compose's .env parser reads the same way
 * as the CLI's (checked with `docker compose config` on Compose 2.40.3):
 * - the CLI reads only `MEMBER_SECRETS=value` at the start of a line, after
 *   any spaces or tabs, and takes the value as written, less one pair of
 *   matching surrounding quotes;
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

/**
 * Matches a line that could set MEMBER_SECRETS: the name as a whole word,
 * then any characters a name can't hold, then = or :. Because that run allows
 * any such characters, it matches whatever spaces Compose skips around the
 * name, and also a mention inside another value.
 */
const MEMBER_SECRETS_ASSIGNMENT = /(?:^|[^A-Za-z0-9_])MEMBER_SECRETS[^A-Za-z0-9_]*[:=]/

/**
 * Matches a comment line, which starts with a # after any of Go's spaces;
 * both parsers skip it. JavaScript's \s covers all of them except U+0085.
 */
const COMMENT_LINE = /^[\s\u0085]*#/

/** Matches a quote, which in a comment line can close a value Compose reads across lines. */
const QUOTE = /["']/

/** Matches a line break the CLI's reader ends a line at and Compose reads as value text. */
const CLI_ONLY_LINE_BREAK = /[\r\u2028\u2029]/

/** Matches the start of a MEMBER_SECRETS line in the only form the CLI reads. */
const CLI_LINE_START = /^[ \t]*MEMBER_SECRETS=/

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

/** Matches a .env value that starts with a quote, as the CLI reads it before stripping quotes. */
const QUOTED_START = /^["']/

/**
 * Whether an entry pasted after the listed ones holds text Compose reads
 * differently from the CLI. A leading quote matters only when the pasted entry
 * starts the value: the list is empty, or the list itself is quoted, where the
 * entry's quote would close the list's.
 */
export const pastedEntryHoldsComposeSpecialText = (params: {
  entryText: string
  /** The MEMBER_SECRETS value parseEnvValues returns, quotes included; undefined when .env has no MEMBER_SECRETS line. */
  listValue: string | undefined
  listedCount: number
}): boolean => {
  const { entryText, listValue, listedCount } = params
  const listQuoted = Boolean(listValue && QUOTED_START.test(listValue))
  const position = listQuoted ? 0 : listedCount

  return entryHoldsComposeSpecialText(entryText, position)
}

/** The name part of the first entry in `value` that holds special text, up to its first colon. */
const findSpecialEntryName = (value: string): string | undefined => {
  const specialEntry = value.split(",").find((entryText, position) => {
    return entryHoldsComposeSpecialText(entryText, position)
  })

  if (!specialEntry) return undefined
  const separatorIndex = specialEntry.indexOf(":")

  if (separatorIndex === -1) return undefined
  return specialEntry.slice(0, separatorIndex).trim()
}

/**
 * Whether a line, as Compose splits lines, could set MEMBER_SECRETS. A comment
 * line is skipped unless a quote stands before the name's last mention, since
 * that quote can close an earlier value Compose reads across lines and leave
 * the rest as an assignment.
 */
const couldSetMemberSecrets = (line: string): boolean => {
  if (!MEMBER_SECRETS_ASSIGNMENT.test(line)) return false
  if (!COMMENT_LINE.test(line)) return true
  const textBeforeName = line.slice(0, line.lastIndexOf("MEMBER_SECRETS"))

  return QUOTE.test(textBeforeName)
}

/**
 * Why Compose could read the MEMBER_SECRETS this .env text sets differently
 * from the CLI, or undefined when both read the same list: every line that
 * could set it starts with `MEMBER_SECRETS=`, after any spaces or tabs, and no
 * value holds special text. A .env with no such line reads as an empty list to
 * both.
 */
export const findComposeFormProblem = (envContent: string): ComposeFormProblem | undefined => {
  const settingLines = readComposeLines(envContent).filter(couldSetMemberSecrets)
  const otherFormLine = settingLines.find((line) => {
    return !CLI_LINE_START.test(line) || CLI_ONLY_LINE_BREAK.test(line)
  })

  if (otherFormLine) return { kind: "other-form" }
  // Both parsers trim the value, so the spaces around it change nothing.
  const values = settingLines.map((line) => line.replace(CLI_LINE_START, "").trim())
  const specialValue = values.find((value) => COMPOSE_SPECIAL_TEXT.test(value))

  if (!specialValue) return undefined
  return { kind: "special-character", entryName: findSpecialEntryName(specialValue) }
}
