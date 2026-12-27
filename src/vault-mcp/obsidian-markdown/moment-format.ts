/** Reads a date-format setting, writes dates in Obsidian's date formats, and tells
 *  whether a note name is a date as a daily-note format writes it. A format is a Moment.js format string,
 *  so Moment itself writes and reads the dates here, and its locales say how a
 *  region numbers weeks. Every other date in the server is a Luxon DateTime. */

import { isDeepStrictEqual } from "node:util"
import type { DateTime } from "luxon"
import moment from "moment"

/** The longest format a settings file may set. The server works through the whole
 *  format again for every link or placeholder that uses it, so a very long format
 *  would be slow. Real formats stay below 50 characters. */
const MAX_FORMAT_SETTING_LENGTH = 500

/** The format a settings file holds, or the default when the setting is missing,
 *  empty, not text or too long to be a real format. */
export const parseFormatSetting = (formatSetting: unknown, defaultFormat: string): string => {
  const isUsable =
    typeof formatSetting === "string" &&
    formatSetting.length > 0 &&
    formatSetting.length <= MAX_FORMAT_SETTING_LENGTH
  return isUsable ? formatSetting : defaultFormat
}

/** How weeks are numbered, in the two values Moment keeps for it
 *  (https://momentjs.com/docs/#/customization/dow-doy/):
 *  - `dow` is the day a week starts on, where 0 is Sunday.
 *  - `doy` decides, together with `dow`, which week is the year's first. */
export type WeekRule = Readonly<{ dow: number; doy: number }>

/** Weeks start on Sunday, and January 1 is in the first week. English Obsidian
 *  counts this way on a US system. */
export const US_WEEK_RULE: WeekRule = { dow: 0, doy: 6 }

/** Weeks start on Monday, and January 4 is in the first week (ISO 8601). */
export const ISO_WEEK_RULE: WeekRule = { dow: 1, doy: 4 }

/** Longer than every locale name Moment has. For a name it does not know, Moment
 *  looks for a file for each dash-separated part and remembers every miss, so a
 *  long name could fill the server's memory. */
const MAX_LOCALE_NAME_LENGTH = 35

/** The week rule of a locale Moment knows, in any letter case, or null for any
 *  other name. A regional name Moment lacks gets its language's rule. */
export const findLocaleWeekRule = (localeName: string): WeekRule | null => {
  if (localeName.length > MAX_LOCALE_NAME_LENGTH) return null

  const locale = moment.localeData(localeName)
  // Moment answers a name it does not know with the locale in use, English
  const isUnknownName = locale === moment.localeData() && !/^en(?:[-_]|$)/i.test(localeName)

  if (isUnknownName) return null
  return { dow: locale.firstDayOfWeek(), doy: locale.firstDayOfYear() }
}

/** The locales getWeekRuleLocale has defined. Moment's own list also holds every
 *  name it was asked for and did not know, and a settings file can hold any name. */
const definedWeekRuleLocales = new Set<string>()

/** The name of an English locale that numbers weeks by the rule. Each rule's
 *  locale is defined once and kept, and there are only a few rules. */
const getWeekRuleLocale = ({ dow, doy }: WeekRule): string => {
  const localeName = `en-week-${dow}-${doy}`

  if (definedWeekRuleLocales.has(localeName)) return localeName

  const localeInUse = moment.locale()
  moment.defineLocale(localeName, { parentLocale: "en", week: { dow, doy } })
  // defineLocale also switches every later date to the new locale
  moment.locale(localeInUse)
  definedWeekRuleLocales.add(localeName)
  return localeName
}

/** The tokens that stand for a whole format of the locale, such as `L` for
 *  `MM/DD/YYYY`. */
const LOCALIZED_TOKENS = ["LTS", "LT", "L", "LL", "LLL", "LLLL", "l", "ll", "lll", "llll"] as const

const isLocalizedToken = (piece: string): piece is (typeof LOCALIZED_TOKENS)[number] => {
  return LOCALIZED_TOKENS.some((token) => token === piece)
}

/** Matches a localized token. A [literal] and a token after a backslash match
 *  too, so that a caller can leave them alone. Copied from Moment 2.31.0
 *  (`localFormattingTokens`). */
const LOCALIZED_PIECE_RE = /\[[^[]*\]|\\?(?:LTS|LT|LL?L?L?|l{1,4})/g

/** Matches each piece Moment cuts a format into: a [literal], a token, or any
 *  other single character, the last two with a backslash before them or not.
 *  Copied from Moment 2.31.0 (`formattingTokens`), its two oddities included:
 *  a literal runs to the last "]" before the next "[", and `w|` is one piece. */
const FORMAT_PIECE_RE =
  /\[[^[]*\]|\\e|\\?(?:eHHmm|[Hh]mm(?:ss)?|Mo|MM?M?M?|Do|DDDo|DD?D?D?|ddd?d?|do?|w[o|w]?|W[o|W]?|Qo?|N{1,5}|YYYYYY|YYYYY|YYYY|YY|y{2,4}|yo?|gg(?:ggg?)?|GG(?:GGG?)?|e|E|a|A|hh?|HH?|kk?|mm?|ss?|S{1,9}|x|X|zz?|ZZ?|.)/g

/** Writes the date as Moment's own `format` does, but gives Moment one token at
 *  a time. Moment keeps every format it has written for the life of the process,
 *  and a template's formats come from a client, so whole formats would fill the
 *  server's memory. The tokens are a small fixed set. The text is the same only in
 *  English, because some locales choose a month's ending from the whole format. */
const writeTokenByToken = (date: moment.Moment, momentFormat: string): string => {
  // Expanded before the split, as Moment does. In "ML", the "M" joins the "MM"
  // that "L" expands to, and Moment writes "Dec/26/2026".
  const expandedFormat = momentFormat.replace(LOCALIZED_PIECE_RE, (piece) => {
    return isLocalizedToken(piece) ? date.localeData().longDateFormat(piece) : piece
  })
  const pieces = expandedFormat.match(FORMAT_PIECE_RE) ?? []

  const writtenPieces = pieces.map((piece) => {
    // A "[" that nothing closes is a piece of its own, and plain text
    const isLiteral = piece.length > 1 && piece.startsWith("[")

    if (isLiteral) return piece.slice(1, -1)

    // The split can leave a bare "L", from an escaped "\LL" for example. It is
    // text, but Moment would write it as a whole date.
    const mayBeToken = /^[A-Za-z]+$/.test(piece) && !isLocalizedToken(piece)

    if (mayBeToken) return date.format(piece)
    return piece.replaceAll("\\", "")
  })

  return writtenPieces.join("")
}

/** Writes a date the way Obsidian writes it for the format, with month and
 *  weekday names in English and weeks numbered by the rule. Without a rule, weeks
 *  are US weeks, which is how the server names daily notes. An empty format gives
 *  no text, so callers pass their default format instead. */
export const formatObsidianDate = (params: {
  dateTime: DateTime
  momentFormat: string
  weekRule?: WeekRule
}): string => {
  const { dateTime, momentFormat, weekRule = US_WEEK_RULE } = params
  const { year, month, day, hour, minute, second, millisecond } = dateTime
  const dateFields = [year, month - 1, day, hour, minute, second, millisecond]
  const sameInstant = moment(dateTime.toMillis())

  // Neither the timestamp nor the fields alone give Moment every date:
  // - Luxon rounds an old time zone offset such as New York's in 1850 to the
  //   minute, so the timestamp of that day's midnight falls on the day before
  //   for Moment. The fields keep the day.
  // - The hour that clocks repeat in autumn has the same fields twice, and
  //   Moment takes the first, so `Z` would be an hour off in the second. The
  //   timestamp keeps the offset.
  const readsSameFields = isDeepStrictEqual(sameInstant.toArray(), dateFields)
  const momentDate = readsSameFields ? sameInstant : moment(dateFields)
  return writeTokenByToken(momentDate.locale(getWeekRuleLocale(weekRule)), momentFormat)
}

/** Matches Moment.js [literal] escape groups, such as [Daily Note]. Moment runs
 *  one on to a later stray "]", which no known format has. */
const MOMENT_ESCAPE_RE = /\[[^\]]*\]/g

/** The format after its last "/", or the whole format when it has none.
 *  Obsidian treats the formatted text before that slash as folders,
 *  including a slash written inside a [literal] escape, so this part names
 *  the file. */
const findFileNameFormat = (momentFormat: string): string => {
  const lastSlashIndex = momentFormat.lastIndexOf("/")

  if (lastSlashIndex === -1) return momentFormat

  const fileNameFormat = momentFormat.slice(lastSlashIndex + 1)
  const isSlashInLiteral = [...momentFormat.matchAll(MOMENT_ESCAPE_RE)].some((literal) => {
    const literalEnd = literal.index + literal[0].length
    return literal.index < lastSlashIndex && lastSlashIndex < literalEnd
  })

  if (!isSlashInLiteral) return fileNameFormat

  // The cut leaves the rest of the literal and its "]", so reopen it, and
  // drop the literal entirely when nothing of it follows the slash:
  // "[a/b]YYYY" gives "[b]YYYY", and "[Journal/]YYYY" gives "YYYY".
  const literalEndsAtSlash = fileNameFormat.startsWith("]")
  return literalEndsAtSlash ? fileNameFormat.slice(1) : `[${fileNameFormat}`
}

/** The format without its [literal] parts. "|" is no Moment token, so tokens on
 *  either side of a literal stay apart. */
const cutLiterals = (momentFormat: string): string => momentFormat.replace(MOMENT_ESCAPE_RE, "|")

/** Whether the format numbers weeks by ISO 8601 alone: with `W` or `G` tokens,
 *  and without the `w` and `g` tokens that follow the week rule. */
export const usesOnlyIsoWeeks = (momentFormat: string): boolean => {
  const formatOutsideLiterals = cutLiterals(momentFormat)
  return /[WG]/.test(formatOutsideLiterals) && !/[wg]/.test(formatOutsideLiterals)
}

/** Whether the format can give the last days of a year the name of its first week.
 *  In US weeks, `YYYY-[W]ww` names both January 1 and December 31, 2026 `2026-W01`.
 *  - A month, a day of the month or year, a quarter or the week's own year (`gggg`)
 *    tells the two apart. A weekday does not: `YYYY-[W]ww-ddd` gives both days
 *    `2026-W01-Thu`.
 *  - A format without a year counts as false, because its names repeat every year. */
export const repeatsNamesAtYearEnd = (momentFormat: string): boolean => {
  const formatOutsideLiterals = cutLiterals(momentFormat)
  return /y/i.test(formatOutsideLiterals) && !/[MDLlQgG]/.test(formatOutsideLiterals)
}

/** Whether the format's tokens fix one calendar day: a year, plus a month and a
 *  day of the month, or a day of the year. Moment fills a missing unit from
 *  today's date, so a format without one would match names such as "07" or
 *  "1984" that are not dates. A localized token such as
 *  `ll` is not counted, so a link to a day not yet written in such a format
 *  counts as broken. */
const namesCompleteDate = (momentFormat: string): boolean => {
  const formatOutsideLiterals = cutLiterals(momentFormat)
  // Moment writes the same year for "yyyy" as for "YYYY"
  const hasYear = /y/i.test(formatOutsideLiterals)
  const hasMonth = /M/.test(formatOutsideLiterals)
  // D and DD are the day of the month; DDD and DDDD are the day of the year
  const hasDayOfMonth = /(?<!D)D{1,2}(?!D)/.test(formatOutsideLiterals)
  const hasDayOfYear = /D{3}/.test(formatOutsideLiterals)

  return hasYear && ((hasMonth && hasDayOfMonth) || hasDayOfYear)
}

/** The file-name part of a daily-note format. The object keeps a format that
 *  still has folders from reaching matchesDailyNoteName. */
type DailyNoteNameFormat = { momentFormat: string }

/** Reads the format of the note's file name out of a daily-note format, for
 *  matchesDailyNoteName. Null when that file name does not fix one calendar
 *  day, since no name can then be read back as a date. The folder part is not
 *  checked, because the names matched here carry no folder. */
export const dailyNoteFormatToNameFormat = (momentFormat: string): DailyNoteNameFormat | null => {
  // Obsidian trims the formatted date before naming the file, so a format
  // with a space at either end still names "2026-05-13.md".
  const fileNameFormat = findFileNameFormat(momentFormat).trim()

  if (!namesCompleteDate(fileNameFormat)) return null
  return { momentFormat: fileNameFormat }
}

/** The most bytes a file name holds on common disks. A name with more characters
 *  than this has more bytes too. */
const MAX_FILE_NAME_LENGTH = 255

/** Whether a note name (no folder, no extension) is a date written exactly
 *  as the daily-note format writes it, ignoring letter case, because a link
 *  that differs from a file name only in case still resolves to it. */
export const matchesDailyNoteName = (params: {
  name: string
  format: DailyNoteNameFormat
}): boolean => {
  const { momentFormat } = params.format

  // No daily note can have such a name, and Moment takes far longer to read a
  // long run of digits when the format holds a month or weekday name
  if (params.name.length > MAX_FILE_NAME_LENGTH) return false

  const lowercaseName = params.name.toLowerCase()
  // Moment reads month and weekday names in any letter case, but skips a
  // [literal] only when it matches exactly, so the literals are lowercased like
  // the name. Otherwise the "1" of "[Week 1]" would be read as part of the date.
  const formatWithLowercaseLiterals = momentFormat.replace(MOMENT_ESCAPE_RE, (literal) => {
    return literal.toLowerCase()
  })
  // Not strict: a strict parse refuses the lowercased "t" of "YYYY-MM-DDTHHmm",
  // and the comparison below decides anyway.
  const parsedDate = moment(lowercaseName, formatWithLowercaseLiterals)

  if (!parsedDate.isValid()) return false

  // Moment parses "2026-01-07" under "YYYY-M-D", but Obsidian names that day
  // "2026-1-7", so only the date's own text is its daily note's name.
  return writeTokenByToken(parsedDate, momentFormat).toLowerCase() === lowercaseName
}
