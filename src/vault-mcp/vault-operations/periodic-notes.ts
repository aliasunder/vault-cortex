/** Periodic notes: finds the weekly, monthly, quarterly or yearly note of a date,
 *  and what a period's template puts into a new one, from the settings of the
 *  Periodic Notes plugin. The Calendar plugin's settings can say how the user's
 *  weeks are numbered. */

import { join, posix } from "node:path"
import { DateTime } from "luxon"
import type { DateTimeUnit } from "luxon"
import type { Logger } from "../../logger.js"
import {
  findLocaleWeekRule,
  formatObsidianDate,
  ISO_WEEK_RULE,
  parseFormatSetting,
  repeatsNamesAtYearEnd,
  US_WEEK_RULE,
  usesOnlyIsoWeeks,
} from "../obsidian-markdown/moment-format.js"
import type { WeekRule } from "../obsidian-markdown/moment-format.js"
import type { PeriodTemplateValues } from "../obsidian-markdown/template-placeholders.js"
import { normalizePathSetting, parseTemplateSetting } from "../obsidian-markdown/vault-paths.js"
import { describeError, describeErrorForLog } from "../../utils/describe-error.js"
import { readFileOrNull } from "../../utils/fs.js"
import { isRecord } from "../../utils/is-record.js"
import { parseNoteDate } from "./daily-notes.js"
import { vaultFs } from "./vault-filesystem.js"

const NOTE_PERIODS = ["weekly", "monthly", "quarterly", "yearly"] as const

export type NotePeriod = (typeof NOTE_PERIODS)[number]

type PeriodDefinition = Readonly<{
  /** Luxon's name for the period's length. The plugin's 1.0 beta uses the same
   *  word as the period's key in a calendar set. */
  unit: DateTimeUnit
  /** The plugin's format for a period whose format setting is blank. */
  defaultFormat: string
}>

const PERIOD_DEFINITIONS: Readonly<Record<NotePeriod, PeriodDefinition>> = {
  weekly: { unit: "week", defaultFormat: "gggg-[W]ww" },
  monthly: { unit: "month", defaultFormat: "YYYY-MM" },
  quarterly: { unit: "quarter", defaultFormat: "YYYY-[Q]Q" },
  yearly: { unit: "year", defaultFormat: "YYYY" },
}

// ── Settings ────────────────────────────────────────────────────

type PeriodSettings = Readonly<{
  period: NotePeriod
  /** Vault-relative, with no leading or trailing slash; "" is the vault root. */
  folder: string
  format: string
  /** The vault-relative path of the period's template, or null when none is set. */
  templatePath: string | null
  /** The 1.0 beta names a note from the day the user opened it, the released
   *  plugin from the period's first day. */
  namedFromAnyDay: boolean
}>

const PERIODIC_NOTES_FILE = ".obsidian/plugins/periodic-notes/data.json"

/** The plugin's settings, or null when it has none in this vault. Throws when
 *  the file exists but cannot be read or parsed: a guessed folder would send the
 *  next write to the wrong place. */
const readPeriodicNotesFile = async (
  vaultPath: string,
): Promise<Record<string, unknown> | null> => {
  try {
    // Read on every call, so a change in the plugin applies to the next one
    const fileContent = await readFileOrNull(join(vaultPath, PERIODIC_NOTES_FILE))

    if (fileContent === null) return null

    const parsedFile: unknown = JSON.parse(fileContent)
    // Valid JSON can be `null` or a bare value, which turns no period on
    return isRecord(parsedFile) ? parsedFile : {}
  } catch (error) {
    throw new Error(`cannot read periodic notes settings from ${PERIODIC_NOTES_FILE}`, {
      cause: error,
    })
  }
}

/** The settings of a period that is turned on, or null for one that is off. The
 *  file has one of two shapes:
 *  - The released plugin keeps a record for each period at the top of the file.
 *  - Its 1.0 beta keeps the records in calendar sets, of which the active one
 *    counts, and calls the template `templatePath`. Without an active set, every
 *    period is off. A file with an empty list of sets is the released plugin's. */
const findPeriodSettings = (params: {
  pluginSettings: Readonly<Record<string, unknown>>
  period: NotePeriod
}): PeriodSettings | null => {
  const { pluginSettings, period } = params
  const { unit, defaultFormat } = PERIOD_DEFINITIONS[period]
  const { calendarSets: calendarSetList, activeCalendarSet } = pluginSettings
  const calendarSets = Array.isArray(calendarSetList) ? calendarSetList.filter(isRecord) : []
  // The beta keeps the released version's keys beside its calendar sets, but no
  // longer reads them
  const isBetaFile = calendarSets.length > 0
  const activeSet = calendarSets.find((calendarSet) => calendarSet.id === activeCalendarSet)
  const periodRecord = isBetaFile ? activeSet?.[unit] : pluginSettings[period]

  if (!isRecord(periodRecord) || periodRecord.enabled !== true) return null

  const { folder, format } = periodRecord
  const template = isBetaFile ? periodRecord.templatePath : periodRecord.template
  // The plugin trims the folder and the template path, but not the format
  return {
    period,
    folder: typeof folder === "string" ? normalizePathSetting(folder.trim()) : "",
    format: parseFormatSetting({ formatSetting: format, defaultFormat }),
    templatePath: typeof template === "string" ? parseTemplateSetting(template.trim()) : null,
    namedFromAnyDay: isBetaFile,
  }
}

/** The settings of a period that is turned on. Throws when it is off, or when
 *  the vault has no settings of the plugin. */
const readPeriodSettings = async (params: {
  vaultPath: string
  period: NotePeriod
}): Promise<PeriodSettings> => {
  const { vaultPath, period } = params
  const pluginSettings = await readPeriodicNotesFile(vaultPath)

  if (!pluginSettings) throw new Error(`periodic notes settings not found: ${PERIODIC_NOTES_FILE}`)

  const settings = findPeriodSettings({ pluginSettings, period })

  if (!settings) throw new Error(`${period} notes are not turned on in the Periodic Notes plugin`)
  return settings
}

// ── Week rule ───────────────────────────────────────────────────

/** The Calendar plugin's names for the day a week starts on, in Moment's order. */
const WEEKDAYS = ["sunday", "monday", "tuesday", "wednesday", "thursday", "friday", "saturday"]

/** What the Calendar plugin's settings say about weeks. That plugin changes the
 *  week rule of the whole app, so it decides how Periodic Notes names a week. */
type CalendarWeekSettings = Readonly<{
  /** The rule of the locale the user chose there, or null when none is chosen. */
  localeRule: WeekRule | null
  /** The first day of the week the user chose there (0 is Sunday), or null. */
  firstWeekday: number | null
}>

const NO_CALENDAR_SETTINGS: CalendarWeekSettings = { localeRule: null, firstWeekday: null }

/** Reads the Calendar plugin's settings. A missing file gives no locale and no
 *  first weekday. So does one that cannot be read or parsed, with a `warn`, and
 *  findPossibleWeekRules then gives both rules unless the format settles it. */
const readCalendarWeekSettings = async (
  params: { vaultPath: string },
  logger: Logger,
): Promise<CalendarWeekSettings> => {
  try {
    const fileContent = await readFileOrNull(
      join(params.vaultPath, ".obsidian", "plugins", "calendar", "data.json"),
    )

    if (fileContent === null) return NO_CALENDAR_SETTINGS

    const parsedFile: unknown = JSON.parse(fileContent)
    const { localeOverride, weekStart } = isRecord(parsedFile) ? parsedFile : {}
    // "system-default" and "locale" are the plugin's words for "not chosen".
    // Neither names a locale or a weekday, so both lookups find nothing.
    const localeRule =
      typeof localeOverride === "string" ? findLocaleWeekRule(localeOverride) : null
    const weekdayIndex = WEEKDAYS.findIndex((weekday) => weekday === weekStart)
    return { localeRule, firstWeekday: weekdayIndex === -1 ? null : weekdayIndex }
  } catch (error) {
    logger.warn("cannot read calendar settings, week rule unknown", {
      error: describeError(error),
    })
    return NO_CALENDAR_SETTINGS
  }
}

/** The one or two week rules the user's Obsidian may follow for the format. US
 *  weeks come first, so in a PeriodicNoteResult `path` follows them and
 *  `alternative` follows ISO weeks.
 *  - One rule when the vault's files settle it. A format with ISO week tokens
 *    alone does, because the plugin works with it only where weeks start on
 *    Monday. Where they start on Sunday, it names the note after the ISO week
 *    before and cannot open it a second time.
 *  - Otherwise two, because Obsidian takes the rule from the language and region
 *    of the user's system, which no file in the vault names. Both rules give the same
 *    month, quarter or year note when its format has no week tokens. */
const findPossibleWeekRules = (params: {
  format: string
  calendarSettings: CalendarWeekSettings
}): readonly [WeekRule, ...WeekRule[]] => {
  const { format, calendarSettings } = params
  const { localeRule, firstWeekday } = calendarSettings

  if (usesOnlyIsoWeeks(format)) return [ISO_WEEK_RULE]

  // The Calendar plugin replaces the first weekday and leaves `doy` as it is
  const applyFirstWeekday = (rule: WeekRule): WeekRule => {
    return firstWeekday === null ? rule : { ...rule, firstWeekday }
  }

  if (localeRule) return [applyFirstWeekday(localeRule)]

  // With a first weekday set, both weeks start on the same day and can still have
  // different numbers
  return [applyFirstWeekday(US_WEEK_RULE), applyFirstWeekday(ISO_WEEK_RULE)]
}

// ── A period and its note ───────────────────────────────────────

/** One week, month, quarter or year under a week rule, such as the US week from
 *  March 7 to 13, 2027. */
type DatedPeriod = Readonly<{
  start: DateTime
  /** The last day of the period. */
  end: DateTime
  /** The path of a note named from the first day, as the released plugin names
   *  one. listNotePaths gives every path the note may have. */
  firstDayPath: string
  weekRule: WeekRule
}>

const findPeriodStart = (params: {
  date: DateTime
  period: NotePeriod
  weekRule: WeekRule
}): DateTime => {
  const { date, period, weekRule } = params

  if (period !== "weekly") return date.startOf(PERIOD_DEFINITIONS[period].unit)

  // Luxon's own weeks always start on Monday, so the first day is counted back by
  // hand. Luxon numbers Sunday 7, and the week rule numbers it 0.
  const weekday = date.weekday % 7
  const daysIntoWeek = (weekday - weekRule.firstWeekday + 7) % 7
  return date.startOf("day").minus({ days: daysIntoWeek })
}

/** The start of every path in the folder; "" for the vault root. */
const toFolderPrefix = (folder: string): string => (folder ? `${folder}/` : "")

/** The path the settings give a note named from the day. The name is not
 *  trimmed, because the plugin does not trim it. */
const buildNotePath = (params: {
  settings: PeriodSettings
  day: DateTime
  weekRule: WeekRule
}): string => {
  const { settings, day, weekRule } = params
  const name = formatObsidianDate({ dateTime: day, momentFormat: settings.format, weekRule })
  return normalizePathSetting(`${toFolderPrefix(settings.folder)}${name}.md`)
}

/** The period that holds the date, which can be any day in it. */
const findDatedPeriod = (params: {
  settings: PeriodSettings
  date: DateTime
  weekRule: WeekRule
}): DatedPeriod => {
  const { settings, date, weekRule } = params
  const { period } = settings
  const start = findPeriodStart({ date, period, weekRule })
  return {
    start,
    end: start.plus({ [PERIOD_DEFINITIONS[period].unit]: 1 }).minus({ days: 1 }),
    firstDayPath: buildNotePath({ settings, day: start, weekRule }),
    weekRule,
  }
}

// ── Reading a period's note ─────────────────────────────────────

/** The days as the client sees them, in YYYY-MM-DD form. */
type PeriodDates = { period_start: string; period_end: string }

type NoteOfPeriod = PeriodDates & { path: string }

export type PeriodicNoteResult = NoteOfPeriod &
  ({ content: string; exists: true } | { content: null; exists: false }) & {
    /** The note of the date under the other possible week rule, when the vault does
     *  not say which rule the user's Obsidian follows and the path or the days
     *  differ. */
    alternative?: NoteOfPeriod
    /** The period's template, when one is set. A note that exists has it too,
     *  because the alternative may still have to be made. */
    template?: string
  }

const toPeriodDates = ({ start, end }: DatedPeriod): PeriodDates => {
  return { period_start: start.toFormat("yyyy-MM-dd"), period_end: end.toFormat("yyyy-MM-dd") }
}

/** The paths the period's note may have, starting with the one a new note gets. The
 *  1.0 beta names a weekly note from the day the user opened it, so each day of
 *  the week can give another path:
 *  - In most formats, such as `YYYY-MM-DD-[w]ww`, every day counts.
 *  - A format such as `YYYY-[W]ww` gives the last days of a year the name of a
 *    week in its January. In US weeks, the last days of December 2026 are in week
 *    1 of 2027, and their `2026-W01` is a week in January 2026. So only the days
 *    in the year the week belongs to count. */
const listNotePaths = (params: {
  settings: PeriodSettings
  datedPeriod: DatedPeriod
}): readonly [string, ...string[]] => {
  const { settings, datedPeriod } = params
  const { firstDayPath, start, weekRule } = datedPeriod

  // Only a week's other days are tried. In a longer period they could name a
  // different note: with the format `YYYY-MM-DD`, a daily note would pass for the
  // month's.
  if (!settings.namedFromAnyDay || settings.period !== "weekly") return [firstDayPath]

  const daysOfWeek = [0, 1, 2, 3, 4, 5, 6].map((dayIndex) => start.plus({ days: dayIndex }))
  const weekYear = formatObsidianDate({ dateTime: start, momentFormat: "gggg", weekRule })
  const namingDays = repeatsNamesAtYearEnd(settings.format)
    ? daysOfWeek.filter((day) => String(day.year) === weekYear)
    : daysOfWeek
  const paths = namingDays.map((day) => buildNotePath({ settings, day, weekRule }))

  // The week's own year may hold none of its days: with weeks from Saturday and
  // the ISO `doy`, January 2 to 8, 2027 is the last week of 2026. The first
  // day names the note then.
  const [firstPath = firstDayPath, ...otherPaths] = new Set(paths)
  return [firstPath, ...otherPaths]
}

/** Reads the first note that exists among the paths, or returns null. */
const readFirstNote = async (
  { vaultPath, paths }: { vaultPath: string; paths: readonly string[] },
  logger: Logger,
): Promise<{ path: string; content: string } | null> => {
  for (const path of paths) {
    const content = await vaultFs.readNoteOrNull({ vaultPath, path }, logger)

    if (content !== null) return { path, content }
  }
  return null
}

/** The path of the period's note: the note that exists, or else the first path
 *  it may have. When the note has only one possible path, nothing is read, because
 *  the caller needs no text. */
const findNotePath = async (
  params: {
    vaultPath: string
    settings: PeriodSettings
    datedPeriod: DatedPeriod
  },
  logger: Logger,
): Promise<string> => {
  const { vaultPath, settings, datedPeriod } = params
  const paths = listNotePaths({ settings, datedPeriod })
  const [firstPath] = paths

  if (paths.length === 1) return firstPath

  const note = await readFirstNote({ vaultPath, paths }, logger)
  return note?.path ?? firstPath
}

/** The date's period under the other week rule, or null when there is no other rule
 *  or it gives the same path and the same days. */
const findAlternativePeriod = (params: {
  settings: PeriodSettings
  date: DateTime
  datedPeriod: DatedPeriod
  otherWeekRule: WeekRule | undefined
}): DatedPeriod | null => {
  const { settings, date, datedPeriod, otherWeekRule } = params

  if (!otherWeekRule) return null

  const otherPeriod = findDatedPeriod({ settings, date, weekRule: otherWeekRule })
  const isSamePeriod =
    otherPeriod.firstDayPath === datedPeriod.firstDayPath &&
    otherPeriod.start.equals(datedPeriod.start)
  return isSamePeriod ? null : otherPeriod
}

/** Reads the weekly, monthly, quarterly or yearly note of a date, or of today
 *  without a date. Throws when the Periodic Notes plugin's settings do not say
 *  where that period's notes are. */
export const getPeriodicNote = async (
  params: { vaultPath: string; period: NotePeriod; date?: string | undefined },
  logger: Logger,
): Promise<PeriodicNoteResult> => {
  const { vaultPath, period } = params
  const date = parseNoteDate(params.date)
  const settings = await readPeriodSettings({ vaultPath, period })
  const calendarSettings = await readCalendarWeekSettings({ vaultPath }, logger)
  const [weekRule, otherWeekRule] = findPossibleWeekRules({
    format: settings.format,
    calendarSettings,
  })
  const datedPeriod = findDatedPeriod({ settings, date, weekRule })
  const alternativePeriod = findAlternativePeriod({ settings, date, datedPeriod, otherWeekRule })

  const paths = listNotePaths({ settings, datedPeriod })
  const note = await readFirstNote({ vaultPath, paths }, logger)
  const alternative = alternativePeriod && {
    path: await findNotePath({ vaultPath, settings, datedPeriod: alternativePeriod }, logger),
    ...toPeriodDates(alternativePeriod),
  }

  const periodDetails = {
    ...toPeriodDates(datedPeriod),
    ...(settings.templatePath && { template: settings.templatePath }),
    ...(alternative && { alternative }),
  }

  if (note) return { ...note, exists: true, ...periodDetails }

  const [path] = paths
  logger.info("periodic note not found", { period, path })
  return { path, content: null, exists: false, ...periodDetails }
}

// ── Notes made from a period's template ─────────────────────────

/** The periods that are turned on and start their notes from the template. The
 *  plugin lets periods share a template. */
const listPeriodsUsingTemplate = (params: {
  pluginSettings: Readonly<Record<string, unknown>>
  canonicalTemplatePath: string
}): PeriodSettings[] => {
  const { pluginSettings, canonicalTemplatePath } = params

  return NOTE_PERIODS.flatMap((period) => {
    const settings = findPeriodSettings({ pluginSettings, period })
    return settings?.templatePath === canonicalTemplatePath ? [settings] : []
  })
}

/** A period that holds the client's date, under one of the possible week rules.
 *  choosePeriodCandidate picks the one the client means. */
type PeriodCandidate = Readonly<{ settings: PeriodSettings; datedPeriod: DatedPeriod }>

/** One candidate for each period and each week rule possible for it. The order
 *  matters, because the first one is used when the note's path matches none: weeks
 *  before longer periods, and US weeks before ISO weeks. */
const listPeriodCandidates = (params: {
  periodsUsingTemplate: readonly PeriodSettings[]
  calendarSettings: CalendarWeekSettings
  date: DateTime
}): PeriodCandidate[] => {
  const { periodsUsingTemplate, calendarSettings, date } = params

  return periodsUsingTemplate.flatMap((settings) => {
    const weekRules = findPossibleWeekRules({ format: settings.format, calendarSettings })
    return weekRules.map((weekRule) => {
      return { settings, datedPeriod: findDatedPeriod({ settings, date, weekRule }) }
    })
  })
}

/** The candidates' first days, such as "2027-03-07 (weekly) or 2027-03-08 (weekly)". */
const describeFirstDays = (candidates: readonly PeriodCandidate[]): string => {
  const firstDays = candidates.map(({ settings, datedPeriod }) => {
    return `${toPeriodDates(datedPeriod).period_start} (${settings.period})`
  })
  return [...new Set(firstDays)].join(" or ")
}

/** The candidate that starts on the client's day, or undefined when none does. */
const choosePeriodCandidate = (params: {
  candidates: readonly PeriodCandidate[]
  startDay: DateTime
  canonicalNotePath: string
}): PeriodCandidate | undefined => {
  const { candidates, startDay, canonicalNotePath } = params
  const candidatesFromDay = candidates.filter(({ datedPeriod }) => {
    return datedPeriod.start.hasSame(startDay, "day")
  })
  // Several periods can start on the client's day: periods that share the template,
  // or the same week numbered by two rules. The note's path tells them apart. A
  // note with a name of the user's own matches none and gets the first.
  const candidateWithPath = candidatesFromDay.find((candidate) => {
    return listNotePaths(candidate).includes(canonicalNotePath)
  })
  return candidateWithPath ?? candidatesFromDay[0]
}

/** The title the plugin gives a period's note: the note's path below the period's
 *  folder, so a format with folders keeps them. A note the client puts outside that
 *  folder gets its file name. */
const buildPeriodNoteTitle = (params: { canonicalNotePath: string; folder: string }): string => {
  const { canonicalNotePath, folder } = params
  const folderPrefix = toFolderPrefix(folder)
  const titlePath = canonicalNotePath.startsWith(folderPrefix)
    ? canonicalNotePath.slice(folderPrefix.length)
    : posix.basename(canonicalNotePath)
  return titlePath.slice(0, -".md".length)
}

/** What the placeholders stand for in a note made from a period's template. The
 *  client names the period by its first day and the note's path, which also settle
 *  the week rule where the vault does not. Throws when:
 *  - the plugin's settings are missing or cannot be read, unlike
 *    findPeriodUsingTemplate
 *  - the template starts no period's notes
 *  - the date is not the first day of a period that uses the template */
export const findPeriodTemplateValues = async (
  params: {
    vaultPath: string
    canonicalNotePath: string
    canonicalTemplatePath: string
    /** The period's first day, in YYYY-MM-DD form. */
    periodStart: string
  },
  logger: Logger,
): Promise<PeriodTemplateValues> => {
  const { vaultPath, canonicalNotePath, canonicalTemplatePath, periodStart } = params
  const startDay = parseNoteDate(periodStart)
  const pluginSettings = await readPeriodicNotesFile(vaultPath)

  if (!pluginSettings) throw new Error(`periodic notes settings not found: ${PERIODIC_NOTES_FILE}`)

  const periodsUsingTemplate = listPeriodsUsingTemplate({ pluginSettings, canonicalTemplatePath })

  if (periodsUsingTemplate.length === 0) {
    throw new Error(
      `"${canonicalTemplatePath}" is not the template of a period that is turned on in the Periodic Notes plugin`,
    )
  }

  const calendarSettings = await readCalendarWeekSettings({ vaultPath }, logger)
  const candidates = listPeriodCandidates({
    periodsUsingTemplate,
    calendarSettings,
    date: startDay,
  })
  const chosenCandidate = choosePeriodCandidate({ candidates, startDay, canonicalNotePath })

  if (!chosenCandidate) {
    throw new Error(
      `${periodStart} is not the first day of a period that uses "${canonicalTemplatePath}"; the first day is ${describeFirstDays(candidates)}`,
    )
  }

  const { settings, datedPeriod } = chosenCandidate
  const now = DateTime.now()
  return {
    title: buildPeriodNoteTitle({ canonicalNotePath, folder: settings.folder }),
    start: startDay.set({ hour: now.hour, minute: now.minute, second: now.second }),
    dateFormat: settings.format,
    weekRule: datedPeriod.weekRule,
    isWeek: settings.period === "weekly",
  }
}

/** The first period whose template this is, or null. Unlike in
 *  findPeriodTemplateValues, settings that cannot be read count as none, with a
 *  `warn`: every note from a template asks this, and an error would also refuse the
 *  templates no period uses. */
export const findPeriodUsingTemplate = async (
  params: { vaultPath: string; canonicalTemplatePath: string },
  logger: Logger,
): Promise<NotePeriod | null> => {
  const { vaultPath, canonicalTemplatePath } = params

  try {
    const pluginSettings = await readPeriodicNotesFile(vaultPath)

    if (!pluginSettings) return null

    const [firstPeriod] = listPeriodsUsingTemplate({ pluginSettings, canonicalTemplatePath })
    return firstPeriod?.period ?? null
  } catch (error) {
    logger.warn("cannot tell whether the template belongs to a period", describeErrorForLog(error))
    return null
  }
}
