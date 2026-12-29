/** Reads a date-format setting, writes dates in Obsidian's date formats, and tells
 *  whether a note name is a date as a daily-note format writes it. A format is a
 *  Moment.js format string, so Moment itself writes and reads the dates here, and
 *  its locales say how a region numbers weeks. Every other date in the server is a
 *  Luxon DateTime. */

import { isDeepStrictEqual } from "node:util"
import type { DateTime } from "luxon"
import moment from "moment"

/** The longest format a settings file may set. The server works through the whole
 *  format again for every link or placeholder that uses it, so a very long format
 *  would be slow. Real formats stay below 50 characters. */
const MAX_FORMAT_SETTING_LENGTH = 500

/** The format a settings file holds, or the default when the setting is missing,
 *  empty, not text or too long to be a real format. */
export const parseFormatSetting = (params: {
  formatSetting: unknown
  defaultFormat: string
}): string => {
  const { formatSetting, defaultFormat } = params
  const isUsable =
    typeof formatSetting === "string" &&
    formatSetting.length > 0 &&
    formatSetting.length <= MAX_FORMAT_SETTING_LENGTH
  return isUsable ? formatSetting : defaultFormat
}

/** How weeks are numbered, in the two values Moment keeps for it
 *  (https://momentjs.com/docs/#/customization/dow-doy/):
 *  - `firstWeekday` is the day a week starts on, where 0 is Sunday. Moment calls it
 *    `dow`.
 *  - `firstWeekOffset` sets which week is the year's first: the one that holds
 *    January `7 + firstWeekday - firstWeekOffset`. Moment calls it `doy`. */
export type WeekRule = Readonly<{ firstWeekday: number; firstWeekOffset: number }>

/** Weeks start on Sunday, and January 1 is in the first week. English Obsidian
 *  counts this way on a US system. */
export const US_WEEK_RULE: WeekRule = { firstWeekday: 0, firstWeekOffset: 6 }

/** Weeks start on Monday, and January 4 is in the first week (ISO 8601). */
export const ISO_WEEK_RULE: WeekRule = { firstWeekday: 1, firstWeekOffset: 4 }

/** Longer than every locale name Moment has. For a name it does not know, Moment
 *  looks for a file for each dash-separated part and remembers every miss, so a
 *  long name could fill the server's memory. */
const MAX_LOCALE_NAME_LENGTH = 35

/** The week rule of a locale Moment knows, in any letter case, or null for any
 *  other name. A regional name Moment lacks gets its language's rule. */
export const findLocaleWeekRule = (localeName: string): WeekRule | null => {
  if (localeName.length > MAX_LOCALE_NAME_LENGTH) return null

  const locale = moment.localeData(localeName)
  // Moment answers a name it does not know with the locale in use, English. For an
  // English name, that answer is right.
  const isUnknownName = locale === moment.localeData() && !/^en(?:[-_]|$)/i.test(localeName)

  if (isUnknownName) return null
  return { firstWeekday: locale.firstDayOfWeek(), firstWeekOffset: locale.firstDayOfYear() }
}

/** The locales getOrDefineWeekRuleLocale has defined. Moment's own list cannot show
 *  which those are, because it also holds every name Moment was asked for and did
 *  not know, and a settings file can hold any name. */
const definedWeekRuleLocales = new Set<string>()

/** The name of an English locale that numbers weeks by the rule. Each rule's
 *  locale is defined in Moment once and kept, and there are only a few rules. */
const getOrDefineWeekRuleLocale = ({ firstWeekday, firstWeekOffset }: WeekRule): string => {
  const localeName = `en-week-${firstWeekday}-${firstWeekOffset}`

  if (definedWeekRuleLocales.has(localeName)) return localeName

  const localeInUse = moment.locale()
  moment.defineLocale(localeName, {
    parentLocale: "en",
    week: { dow: firstWeekday, doy: firstWeekOffset },
  })
  // defineLocale also switches every later date to the new locale
  moment.locale(localeInUse)
  definedWeekRuleLocales.add(localeName)
  return localeName
}

/** The tokens that stand for a whole format of the locale, such as `L` for
 *  `MM/DD/YYYY`. */
const LOCALIZED_TOKENS = ["LTS", "LT", "L", "LL", "LLL", "LLLL", "l", "ll", "lll", "llll"] as const

const isLocalizedToken = (text: string): text is (typeof LOCALIZED_TOKENS)[number] => {
  return LOCALIZED_TOKENS.some((token) => token === text)
}

/** Matches a localized token. A [literal] and a token after a backslash match
 *  too, so that a caller can leave them alone. Copied from Moment 2.31.0
 *  (`localFormattingTokens`). */
const LOCALIZED_TOKEN_RE = /\[[^[]*\]|\\?(?:LTS|LT|LL?L?L?|l{1,4})/g

/** Matches one part of a format as Moment splits it: a [literal], a token, or any
 *  other single character, the last two with a backslash before them or not.
 *  Copied from Moment 2.31.0 (`formattingTokens`), its two oddities included:
 *  a literal runs to the last "]" before the next "[", and `w|` is one part. */
const FORMAT_PART_RE =
  /\[[^[]*\]|\\e|\\?(?:eHHmm|[Hh]mm(?:ss)?|Mo|MM?M?M?|Do|DDDo|DD?D?D?|ddd?d?|do?|w[o|w]?|W[o|W]?|Qo?|N{1,5}|YYYYYY|YYYYY|YYYY|YY|y{2,4}|yo?|gg(?:ggg?)?|GG(?:GGG?)?|e|E|a|A|hh?|HH?|kk?|mm?|ss?|S{1,9}|x|X|zz?|ZZ?|.)/g

/** One part of a date format. In `YYYY [week] W`, `YYYY` and `W` are tokens, which
 *  stand for a value of the date, and the word and the spaces are text. */
type FormatPart = { kind: "token"; token: string } | { kind: "text"; text: string }

/** Replaces each localized token with the format it stands for, so `L` becomes
 *  `MM/DD/YYYY`. */
const expandLocalizedTokens = (momentFormat: string): string => {
  return momentFormat.replace(LOCALIZED_TOKEN_RE, (matchedText) => {
    return isLocalizedToken(matchedText)
      ? moment.localeData().longDateFormat(matchedText)
      : matchedText
  })
}

/** Reads one match of FORMAT_PART_RE as a token or as the text it leaves in the
 *  written date, without its brackets or backslash. */
const toFormatPart = (matchedText: string): FormatPart => {
  // A "[" that nothing closes is matched alone, and is plain text
  const isLiteral = matchedText.length > 1 && matchedText.startsWith("[")

  if (isLiteral) return { kind: "text", text: matchedText.slice(1, -1) }

  // - An "L" left here is text, from an escaped "\LL" for example, because the
  //   localized tokens are already expanded. Given that "L" alone, Moment would
  //   write a whole date.
  // - A letter that is no token, such as "b", is still passed to Moment as one,
  //   because Moment writes it unchanged.
  const isToken = /^[A-Za-z]+$/.test(matchedText) && !isLocalizedToken(matchedText)

  if (isToken) return { kind: "token", token: matchedText }
  return { kind: "text", text: matchedText.replaceAll("\\", "") }
}

/** Splits a format into its tokens and the text between them. */
const splitFormat = (momentFormat: string): FormatPart[] => {
  // Localized tokens are expanded before the split, as in Moment, because the
  // expanded text can join the token before it. In "ML", the "M" joins the "MM"
  // that "L" expands to, and Moment writes "Dec/26/2026".
  const expandedFormat = expandLocalizedTokens(momentFormat)
  const matchedTexts = expandedFormat.match(FORMAT_PART_RE) ?? []
  return matchedTexts.map(toFormatPart)
}

/** Gives the same text as Moment's `date.format(momentFormat)`, without filling the
 *  server's memory. Moment remembers every format it is given until the server
 *  stops, and a client can write templates with any number of formats. So Moment
 *  only gets a format's tokens here, one at a time, and it knows about 80 of them.
 *  The text is the same only in English, because some languages choose a month's
 *  ending from the whole format. */
const formatWithoutCaching = (params: { date: moment.Moment; momentFormat: string }): string => {
  const { date, momentFormat } = params
  const writtenParts = splitFormat(momentFormat).map((part) => {
    return part.kind === "token" ? date.format(part.token) : part.text
  })
  return writtenParts.join("")
}

/** Converts a Luxon date in the server's time zone to the Moment date that shows
 *  the same day, time and time zone offset. The timestamp gives that for every date
 *  except some from before time zones had whole-minute offsets. */
const luxonToMoment = (dateTime: DateTime): moment.Moment => {
  const { year, month, day, hour, minute, second, millisecond } = dateTime
  // Moment takes these values in this order, and counts months from 0
  const dayAndTime = [year, month - 1, day, hour, minute, second, millisecond]
  const momentFromTimestamp = moment(dateTime.toMillis())
  const showsSameDayAndTime = isDeepStrictEqual(momentFromTimestamp.toArray(), dayAndTime)

  // The timestamp is used when it can be, because when clocks go back in autumn,
  // one hour happens twice with the same day and time. From the day and time alone,
  // Moment picks the first, so `Z` would be an hour off in the second.
  if (showsSameDayAndTime) return momentFromTimestamp

  // Luxon rounds an old time zone offset, such as New York's in 1850, to the
  // minute, so for Moment the timestamp of that day's midnight falls on the day
  // before.
  return moment(dayAndTime)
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
  const date = luxonToMoment(dateTime).locale(getOrDefineWeekRuleLocale(weekRule))
  return formatWithoutCaching({ date, momentFormat })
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

/** The tokens of a format, without the text between them. */
const listTokens = (momentFormat: string): string[] => {
  return splitFormat(momentFormat).flatMap((part) => (part.kind === "token" ? [part.token] : []))
}

/** Whether the format numbers weeks by ISO 8601 alone: with `W` or `G` tokens,
 *  and without the `w` and `g` tokens that follow the week rule. */
export const usesOnlyIsoWeeks = (momentFormat: string): boolean => {
  const tokens = listTokens(momentFormat)
  const hasIsoWeekToken = tokens.some((token) => /^[WG]/.test(token))
  const hasWeekRuleToken = tokens.some((token) => /^[wg]/.test(token))
  return hasIsoWeekToken && !hasWeekRuleToken
}

/** Whether the format can give the last days of a year the name of its first week.
 *  In US weeks, `YYYY-[W]ww` gives both January 1 and December 31, 2026 the name
 *  `2026-W01`.
 *  - A month, a day of the month or year, a quarter or the week's own year (`gggg`)
 *    tells the two apart. A weekday does not: `YYYY-[W]ww-ddd` gives both days
 *    `2026-W01-Thu`.
 *  - A format without a year counts as false, because its names repeat every year,
 *    whichever day names the note. */
export const canNameDecemberLikeJanuary = (momentFormat: string): boolean => {
  const tokens = listTokens(momentFormat)
  const hasYear = tokens.some((token) => /^y/i.test(token))
  const tellsJanuaryFromDecember = tokens.some((token) => /^[MDQgG]/.test(token))
  return hasYear && !tellsJanuaryFromDecember
}

/** Whether the format's tokens fix one calendar day: a year, plus a month and a
 *  day of the month, or a day of the year. Moment fills a missing unit from
 *  today's date, so a format without one would match names such as "07" or
 *  "1984" that are not dates. A localized token such as
 *  `ll` is not counted, so a link to a day not yet written in such a format
 *  counts as broken. */
const namesCompleteDate = (momentFormat: string): boolean => {
  // listTokens would expand a localized token, so the format's own text is searched.
  // "|" is no Moment token, so tokens on either side of a literal stay apart.
  const formatOutsideLiterals = momentFormat.replace(MOMENT_ESCAPE_RE, "|")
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
  const fileNameFormat = findFileNameFormat(momentFormat)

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
  // Trimmed because Obsidian trims it before naming the file, so a format with a
  // space at either end still names "2026-05-13".
  const dailyNoteName = formatWithoutCaching({ date: parsedDate, momentFormat }).trim()
  return dailyNoteName.toLowerCase() === lowercaseName
}
