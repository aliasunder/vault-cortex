/** Writes dates in Obsidian's date formats, and tells whether a note name is a
 *  date as a daily-note format writes it. A format is a Moment.js format string,
 *  so Moment itself writes and reads the dates here. Every other date in the
 *  server is a Luxon DateTime. */

import { isDeepStrictEqual } from "node:util"
import type { DateTime } from "luxon"
import moment from "moment"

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
 *  weekday names in English. An empty format gives no text, so callers pass their
 *  default format instead. */
export const formatObsidianDate = (dateTime: DateTime, momentFormat: string): string => {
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
  return writeTokenByToken(readsSameFields ? sameInstant : moment(dateFields), momentFormat)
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

/** Whether the format's tokens fix one calendar day: a year, plus a month and a
 *  day of the month, or a day of the year. Moment fills a missing unit from
 *  today's date, so a format without one would match names such as "07" or
 *  "1984" that are not dates. A localized token such as
 *  `ll` is not counted, so a link to a day not yet written in such a format
 *  counts as broken. */
const namesCompleteDate = (momentFormat: string): boolean => {
  // "|" is no Moment token, so tokens on either side of a literal stay apart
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
