/** Fills in the placeholders of a template note as Obsidian's Templates and
 *  Daily notes plugins do, or as the Periodic Notes plugin does, and tells
 *  whether it holds Templater commands, which the server never runs. */

import type { DateTime, DurationUnit } from "luxon"
import { formatObsidianDate } from "./moment-format.js"
import type { WeekRule } from "./moment-format.js"

/** What a template's placeholders stand for in one new note. */
export type TemplateValues = Readonly<{
  title: string
  now: DateTime
  /** The format of a `{{date}}` that names none, in Obsidian's date tokens. */
  dateFormat: string
  /** The format of a `{{time}}` that names none, in Obsidian's date tokens. */
  timeFormat: string
}>

/** Matches `{{title}}`, `{{date}}`, `{{time}}`, and a date or time with its own
 *  format (`{{date:YYYY}}`), in any letter case.
 *  - Obsidian leaves a placeholder with spaces around the name as text, so this
 *    does too.
 *  - A format over 100 characters stays as text, which keeps the search linear on
 *    a line of placeholders that never close. The longest format in 248 public
 *    templates has 21. */
const PLACEHOLDER_RE = /\{\{(?:title|(date|time)(?::(.{0,100}?))?)\}\}/gi

/** Bounds how far a small template can grow. The most placeholders in 248 public
 *  templates is 8. */
const MAX_PLACEHOLDERS = 1_000

/** Thrown for a template with more than MAX_PLACEHOLDERS placeholders. */
export class TooManyPlaceholdersError extends Error {}

const assertPlaceholderCount = (params: { templateText: string; placeholderRe: RegExp }): void => {
  const placeholderCount = params.templateText.match(params.placeholderRe)?.length ?? 0

  if (placeholderCount > MAX_PLACEHOLDERS) {
    throw new TooManyPlaceholdersError(`more than ${MAX_PLACEHOLDERS} placeholders`)
  }
}

/** The text one placeholder stands for.
 *  - `dateOrTime` is the word in `{{date}}` or `{{time}}`, and undefined for
 *    `{{title}}`.
 *  - `placeholderFormat` is what follows the colon in `{{date:YYYY}}`, if any. */
const resolvePlaceholder = (params: {
  dateOrTime: string | undefined
  placeholderFormat: string | undefined
  values: TemplateValues
}): string => {
  const { dateOrTime, placeholderFormat, values } = params

  if (!dateOrTime) return values.title

  const defaultFormat = dateOrTime.toLowerCase() === "date" ? values.dateFormat : values.timeFormat
  return formatObsidianDate({
    dateTime: values.now,
    // `{{date:}}` has an empty format, which means the default one
    momentFormat: placeholderFormat || defaultFormat,
  })
}

/** Replaces every placeholder in one pass, so a title that itself reads
 *  `{{date}}` stays as it is. Placeholders in the properties block and in code are
 *  replaced too, as in Obsidian. Throws TooManyPlaceholdersError past the limit. */
export const expandCorePluginPlaceholders = (params: {
  templateText: string
  values: TemplateValues
}): string => {
  const { templateText, values } = params
  assertPlaceholderCount({ templateText, placeholderRe: PLACEHOLDER_RE })

  return templateText.replace(
    PLACEHOLDER_RE,
    // String.replace passes the match, then the two groups of PLACEHOLDER_RE
    (_placeholder, dateOrTime: string | undefined, placeholderFormat: string | undefined) => {
      return resolvePlaceholder({ dateOrTime, placeholderFormat, values })
    },
  )
}

/** What the placeholders of a weekly, monthly, quarterly or yearly note's
 *  template stand for in one new note. */
export type PeriodTemplateValues = Readonly<{
  title: string
  /** The time of day is the one the note is made at, for `{{time}}`. */
  firstDayAtCurrentTime: DateTime
  /** The format of a `{{date}}` that names none: the one that names the note. */
  dateFormat: string
  weekRule: WeekRule
  /** Whether `{{monday:…}}` to `{{sunday:…}}` stand for days of the period. */
  isWeek: boolean
}>

/** The weekday names in Luxon's order, which counts Monday as 1. */
const WEEKDAYS_FROM_MONDAY = [
  "monday",
  "tuesday",
  "wednesday",
  "thursday",
  "friday",
  "saturday",
  "sunday",
]

// The parts of PERIOD_PLACEHOLDER_RE. Its comment gives the reason for the limits.
const SPACES = String.raw`\s{0,10}`
/** An amount of time to add to the date or subtract from it, such as `+4d` or
 *  `-7d`. PERIOD_PLACEHOLDER_RE matches the unit in either letter case. */
const DATE_OFFSET = String.raw`(?<amount>[+-]\d{1,9})(?<unit>[yqmwdhs])`
/** `date` or `time`, with an offset, a format, both or neither. */
const DATE_OR_TIME = String.raw`(?<dateOrTime>date|time)(?:${SPACES}${DATE_OFFSET})?${SPACES}(?::(?<placeholderFormat>.{0,100}?))?`
/** A weekday with a format that is not empty, such as `monday:YYYY-MM-DD`. */
const WEEKDAY = String.raw`(?<weekday>${WEEKDAYS_FROM_MONDAY.join("|")})${SPACES}:(?!\}\})(?<weekdayFormat>.{1,100}?)`

/** Matches the placeholders of the Periodic Notes plugin, in any letter case:
 *  - `{{title}}`
 *  - `{{date}}` and `{{time}}`, with an offset (`{{date+4d}}`), a format
 *    (`{{date:YYYY}}`) or both
 *  - a weekday with a format (`{{monday:YYYY-MM-DD}}`)
 *
 *  The plugin allows any number of spaces between the parts. This allows 10,
 *  which with the 100 characters of a format keeps the search linear. The spaces
 *  after a format are matched as part of it. If they were matched separately, the
 *  search would try every way to divide them between the two, which is slow. */
const PERIOD_PLACEHOLDER_RE = new RegExp(
  String.raw`\{\{${SPACES}(?:title${SPACES}|${DATE_OR_TIME}|${WEEKDAY})\}\}`,
  "gi",
)

/** The named groups of PERIOD_PLACEHOLDER_RE for one placeholder. `{{date+4d:YYYY}}`
 *  has the word `date`, the amount `+4`, the unit `d` and the format `YYYY`. */
type PeriodPlaceholderParts = Partial<
  Record<
    "dateOrTime" | "amount" | "unit" | "placeholderFormat" | "weekday" | "weekdayFormat",
    string
  >
>

/** The units of an offset, in the letter cases Moment reads. `M` is a month and `m` a
 *  minute. `q` and `D` are left out on purpose (see addToDate). */
const OFFSET_UNITS: Readonly<Record<string, DurationUnit>> = {
  y: "years",
  Y: "years",
  Q: "quarters",
  M: "months",
  w: "weeks",
  W: "weeks",
  d: "days",
  h: "hours",
  H: "hours",
  m: "minutes",
  s: "seconds",
  S: "seconds",
}

/** The date an offset gives. As in the plugin, two units add nothing: `q`, which
 *  Moment lacks, and `D`, which it reads as the day of the month. */
const addToDate = (params: { date: DateTime; amount: string; unit: string }): DateTime => {
  const { date, amount, unit } = params
  const durationUnit = OFFSET_UNITS[unit]

  if (!durationUnit) return date
  return date.plus({ [durationUnit]: Number(amount) })
}

/** The format of a `{{time}}` that names none, the default in Obsidian's
 *  Templates options. */
const DEFAULT_TIME_FORMAT = "HH:mm"

/** Writes the day a placeholder such as `{{sunday:YYYY-MM-DD}}` stands for: that
 *  weekday in the week of the note. */
const formatWeekday = (params: {
  weekday: string
  weekdayFormat: string
  values: PeriodTemplateValues
}): string => {
  const { weekday, weekdayFormat, values } = params
  // Every weekday is 0 to 6 days after the week's first day.
  // Luxon counts Monday as 1.
  const weekdayNumber = WEEKDAYS_FROM_MONDAY.indexOf(weekday.toLowerCase()) + 1
  const daysFromStart = (weekdayNumber - values.firstDayAtCurrentTime.weekday + 7) % 7
  // The plugin gives a weekday no time of day, so `{{monday:HH:mm}}` is 00:00
  const day = values.firstDayAtCurrentTime.startOf("day").plus({ days: daysFromStart })
  return formatObsidianDate({
    dateTime: day,
    momentFormat: weekdayFormat,
    weekRule: values.weekRule,
  })
}

/** The text one placeholder of a period's template stands for, or the placeholder
 *  itself when it stands for nothing. */
const resolvePeriodPlaceholder = (params: {
  placeholder: string
  parts: PeriodPlaceholderParts
  values: PeriodTemplateValues
}): string => {
  const { placeholder, parts, values } = params
  const { dateOrTime, amount, unit, weekday } = parts

  if (weekday) {
    const weekdayFormat = parts.weekdayFormat?.trim()

    if (!values.isWeek || !weekdayFormat) return placeholder
    return formatWeekday({ weekday, weekdayFormat, values })
  }

  if (!dateOrTime) return values.title

  const date =
    amount && unit
      ? addToDate({ date: values.firstDayAtCurrentTime, amount, unit })
      : values.firstDayAtCurrentTime

  // An offset can leave the range of dates that exist
  if (!date.isValid) return placeholder

  const defaultFormat =
    dateOrTime.toLowerCase() === "date" ? values.dateFormat : DEFAULT_TIME_FORMAT
  return formatObsidianDate({
    dateTime: date,
    momentFormat: parts.placeholderFormat?.trim() || defaultFormat,
    weekRule: values.weekRule,
  })
}

/** Replaces every placeholder as the Periodic Notes plugin does when it makes a
 *  period's note, in one pass. Dates count from the period's first day. Throws
 *  TooManyPlaceholdersError past the limit.
 *
 *  Three placeholders differ from the plugin, whose text for them is a fault:
 *  - `{{time}}` is the time of day; the plugin writes the note's name.
 *  - `{{date:}}` and `{{time:}}` have an empty format, which means the default
 *    one; the plugin runs on to a later "}}".
 *  - `{{monday:}}` stays as written; the plugin writes an ISO timestamp. */
export const expandPeriodPlaceholders = (params: {
  templateText: string
  values: PeriodTemplateValues
}): string => {
  const { templateText, values } = params
  assertPlaceholderCount({ templateText, placeholderRe: PERIOD_PLACEHOLDER_RE })

  return templateText.replace(PERIOD_PLACEHOLDER_RE, (placeholder: string, ...matchDetails) => {
    // String.replace passes the named groups last
    const parts: PeriodPlaceholderParts = matchDetails.at(-1)
    return resolvePeriodPlaceholder({ placeholder, parts, values })
  })
}

/** Whether the text holds a command of the Templater plugin (`<% … %>`). */
export const hasTemplaterCommands = (text: string): boolean => {
  const openingIndex = text.indexOf("<%")

  return openingIndex !== -1 && text.includes("%>", openingIndex)
}
